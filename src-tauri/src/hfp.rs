// Bluetooth HFP hands-free calling — the desktop as a car kit.
//
// The phone is the Audio Gateway (AG): it owns the cellular radio and
// places every call. This module is the Hands-Free (HF) side: answer /
// hangup / dial over the HFP control channel, and the call audio over
// SCO. Incoming-call info, call state, and the primary dial path ride
// the Wi-Fi sync link instead (see `channel.rs` — `incoming_call`,
// `call_state`, `dial_result`, `dial_request`); HFP carries the audio
// plus answer/hangup, and dial only as a fallback.
//
// STACK DECISION (researched 2026-11-18 — see the report for the full
// reasoning; the short version is here so the choice survives):
//
// BlueZ implements the HFP *Audio Gateway* role (for headsets
// connecting to the PC). It does NOT implement the Hands-Free role, so
// a BlueZ binding alone (e.g. `bluer`) cannot give us HF at all.
//
// The stack is therefore PipeWire's native telephony D-Bus API
// (primary) with oFono (fallback), behind one client — PipeWire
// deliberately mirrors oFono's interfaces, so the two backends differ
// only in bus, service, root path, and the Dial arity:
//
// * PipeWire 1.4+ (primary): the `org.pipewire.Telephony` service on
//   the SESSION bus, owned by WirePlumber, enabled by default —
//   `bluez5.hfphsp-backend` defaults to `native` and the `hfp_hf` role
//   is in the default `bluez5.roles`. No user-installed packages, no
//   config. Manager object `/org/pipewire/Telephony` implements
//   `org.ofono.Manager` (GetModems) and ObjectManager; each gateway
//   `/org/pipewire/Telephony/agN` implements
//   `org.ofono.VoiceCallManager` (Dial(s), HangupAll, GetCalls,
//   CallAdded/CallRemoved) plus the native
//   `org.pipewire.Telephony.AudioGateway1` (same methods, Address,
//   SpeakerVolume/MicrophoneVolume 0-15 read/write) and
//   `AudioGatewayTransport1` (State, Codec, RejectSCO, Activate); each
//   call `.../agN/callM` implements `org.ofono.VoiceCall`
//   (Answer/Hangup) plus `Call1` (State, LineIdentification, ...).
//   Verified live on PipeWire 1.6.8 + an Android phone in Aug 2026
//   (omarchy-dialer): Dial, CallAdded, State -> active, transport
//   active with Codec 2 (mSBC), audio auto-routed to the default
//   devices, CallRemoved clean on teardown.
// * oFono (fallback, for PipeWire < 1.4 or `hfphsp-backend = ofono`
//   setups): the `org.ofono` service on the SYSTEM bus, root `/`.
//   HFP phones appear as modems with Type `hfp` supporting exactly
//   VoiceCallManager, NetworkRegistration, Handsfree, CallVolume.
//   Dial takes TWO args (number, hide_callerid). Needs `ofono`
//   installed + `ofonod` running + the PipeWire backend config —
//   user-installed system packages, which conflicts with the
//   out-of-the-box rule, so it is a fallback only, never the default.
//
// Rejected: raw HF (register the 0x111E profile with BlueZ and speak
// AT + SCO ourselves) — it re-implements the SLC state machine, the
// AT parser, and the SCO/codec layer, and it FIGHTS WirePlumber for
// the role (`org.bluez.Error.AlreadyExists` — whoever registers
// first wins; handsfree-linux users must disable WirePlumber's HFP
// node). PipeWire already does all of that, in the desktop's own
// audio stack.
//
// AUDIO: SCO never enters this process. PipeWire owns the SCO
// transport end to end: it negotiates the codec (CVSD 8 kHz mono
// mandatory, mSBC 16 kHz wideband when offered — `bluez5.enable-msbc`
// defaults to true; LC3-SWB exists in PipeWire 1.2+ but whether a
// phone negotiates it with a Linux peer is unverified), decodes to
// PCM, and routes onto the DEFAULT sink/source — the session
// manager's job, not ours. The telephony API has no per-call
// routing knob, and shelling out to `wpctl set-default` would
// re-route ALL desktop audio, not just the call — so the call's
// MIC is routed one level down instead: the AEC module masters
// from the mic the user picked (`source_master`, see `aec.rs`),
// which chooses which physical mic feeds the virtual source
// without touching the system defaults. The SPEAKER side still
// follows the default sink (no per-call speaker routing in v1).
// The negotiated codec is reported in `hfp_status` (PipeWire
// backend only) so a narrowband call can be diagnosed instead of
// guessed at.
//
// ECHO: acoustic echo cancellation is PipeWire's echo-cancel
// module, engaged per call (see `aec.rs`): at call start the
// module loads via `pactl load-module module-echo-cancel` and the
// defaults switch to its virtual sink/source, so the SCO stream
// runs through the WebRTC canceller before the mic reaches the
// phone; at call end the saved defaults come back and the module
// unloads. No config file, no daemon restart, no root. `hfp_status`
// reports `aec` — true while the session is up and the link check
// has not disproven it — and the UI shows the headset note only
// when a live call has no cancellation. A headset in HFP mode
// cancels echo in hardware, so the note matters for speakers.
//
// VOLUME: the phone's own call volume sets the Bluetooth audio
// level — a quiet phone means a quiet caller no matter how loud
// the PC is. While a call is live the monitor mirrors the PC's
// default sink volume onto the phone (HFP `SpeakerVolume`, the
// same property the speaker mute sets — 0-15 PipeWire, 0-100
// oFono), pushing only when it changes, so turning the PC up
// turns the phone up. A mute wins over the sync, and between
// calls the phone keeps whatever volume the last call left. No
// UI: it just happens. (The reverse — phone buttons driving the
// PC volume — would need a PropertiesChanged listener; the
// monitor is poll-only in v1, so that waits.)
//
// MONITORING: the background task polls GetModems + GetCalls once a
// second and emits `hfp-call-state` / `hfp-status-changed` on change.
// Polling (not CallAdded/CallRemoved/PropertiesChanged signal
// streams) is a deliberate v1 choice: it is backend-uniform, cannot
// miss an event if a signal subscription drops, and keeps the D-Bus
// surface to method calls only — the one-second latency is fine here
// because the Wi-Fi link delivers the instant incoming-call signal
// and answer/hangup/dial are direct calls, never polled. Signal
// streams are the follow-up if the latency ever matters.
//
// FAIL-SOFT EVERYWHERE: a Bluetooth failure must never crash the app
// or break messaging. Every D-Bus error becomes a plain `Err(String)`
// (commands) or an `available: false` / `connected: false` reading
// (status/monitor). The sync channel does not depend on this module
// at all.
//
// Linux-only v1: the D-Bus code is `#[cfg(target_os = "linux")]` and
// `zbus` is a Linux-only dependency (pure Rust — no system libraries,
// so no CI workflow change is needed). On macOS/Windows the commands
// exist with the same names and args, `hfp_status` reports
// unavailable, and the rest error plainly.
//
// Sources:
// * PipeWire telephony API (the author): https://gkiagia.gr/2025-02-20-pipewire-telephony/
// * PipeWire telephony, verified live on Android (2026-08-30):
//   https://github.com/karem505/omarchy-dialer/blob/HEAD/docs/superpowers/specs/2026-08-30-omarchy-dialer-design.md
// * WirePlumber Bluetooth config (roles/backend/auto-connect
//   defaults): https://pipewire.pages.freedesktop.org/wireplumber/daemon/configuration/bluetooth.html
// * oFono VoiceCallManager / VoiceCall / Modem / CallVolume API docs:
//   https://github.com/rilmodem/ofono/blob/master/doc/voicecallmanager-api.txt
//   https://github.com/rilmodem/ofono/blob/master/doc/voicecall-api.txt
//   https://github.com/rilmodem/ofono/blob/master/doc/modem-api.txt
//   https://github.com/rilmodem/ofono/blob/master/doc/call-volume-api.txt
// * tincan (the oFono+HFP reference stack):
//   https://github.com/quad341/tincan/blob/HEAD/docs/PROTOCOLS.md
// * handsfree-linux (raw-HF reference — studied, not copied; the
//   WirePlumber conflict that rules raw HF out):
//   https://github.com/paveltarlev1/handsfree-linux
// * PipeWire echo-cancel module: https://docs.pipewire.org/page_module_echo_cancel.html
// * zbus 5 API (Proxy::new/call/call_method/get_property/
//   set_property/receive_signal — verified against the 5.5.0 source
//   on docs.rs): https://docs.rs/zbus/5.5.0/zbus/proxy/struct.Proxy.html

use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::AppHandle;

#[cfg(target_os = "linux")]
use tauri::Emitter;

#[cfg(target_os = "linux")]
use crate::aec::{self, AecSession};
#[cfg(target_os = "linux")]
use std::collections::HashMap;
#[cfg(target_os = "linux")]
use std::process::Command;
#[cfg(target_os = "linux")]
use std::time::Duration;
#[cfg(target_os = "linux")]
use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

/// How often the monitor re-probes the backends (see the header note
/// on polling vs signals).
#[cfg(target_os = "linux")]
const PROBE_INTERVAL: Duration = Duration::from_secs(1);
/// A D-Bus round trip that takes longer than this is treated as a
/// failure — a wedged telephony service must never hang a command
/// (or stall the monitor) for zbus's ~25 s default.
#[cfg(target_os = "linux")]
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long an AEC step (engage / disengage / verify — all CLI
/// calls via `pactl` / `pw-dump`) may take before the monitor
/// gives up on it: a wedged audio server must fail the step, not
/// stall the monitor. Engage polls for the nodes for up to 2 s
/// inside this budget.
#[cfg(target_os = "linux")]
const AEC_TIMEOUT: Duration = Duration::from_secs(10);
/// PipeWire HFP volume scale is 0-15. When a mute has no saved volume
/// to restore (the volume was already 0 when muted, or the app
/// restarted mid-call), restore to this mid-high value instead of
/// leaving the mic/speaker silent. The phone also drives these
/// volumes (AT+VGS/VGM), so a wrong guess self-corrects when the
/// user touches the phone's volume keys.
#[cfg(target_os = "linux")]
const DEFAULT_PIPEWIRE_VOLUME: u8 = 10;
/// oFono CallVolume speaker scale is 0-100 (percent). Same fallback
/// role as above.
#[cfg(target_os = "linux")]
const DEFAULT_OFONO_SPEAKER_VOLUME: u8 = 80;

/// The HFP-side call state, as the monitor derives it from the live
/// calls. There is no `Ended` variant: "ended" is the TRANSITION
/// event when the last call disappears, not a state that persists
/// (the cache holds `None` then).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // Non-Linux never constructs a variant (no monitor).
enum CallState {
    Ringing,
    Dialing,
    Active,
}

/// The `hfp_status` response.
///
/// `available` = the HFP stack is usable on this machine: a telephony
/// backend answered (PipeWire's `org.pipewire.Telephony` on the
/// session bus, or oFono's `org.ofono` on the system bus). It does NOT
/// mean a phone is linked — on a stock Arch PipeWire desktop this is
/// true whenever WirePlumber runs, with or without a phone.
/// `connected` = a phone is HFP-linked right now (a gateway/modem
/// exists on the chosen backend).
///
/// `backend` / `codec` are additive diagnostics the TS side ignores
/// (it reads only `available` / `connected`): which backend answered
/// (`"pipewire"` | `"ofono"`), and the negotiated SCO codec
/// (`"cvsd"` | `"msbc"`, PipeWire backend only — `null` when no SCO
/// is up yet, or on the oFono backend, which exposes no codec).
///
/// `aec` = echo cancellation is engaged for the current call (see
/// `aec.rs`): the module is loaded, the defaults point at its
/// virtual nodes, and the link check has not found the SCO stream
/// bypassing them. False between calls, and false when the setup
/// failed — the UI shows the headset note for a live call with
/// `aec: false`.
#[derive(Debug, Clone, Serialize)]
pub struct HfpStatus {
    pub available: bool,
    pub connected: bool,
    pub backend: Option<String>,
    pub codec: Option<String>,
    pub aec: bool,
}

impl HfpStatus {
    fn unavailable() -> Self {
        Self {
            available: false,
            connected: false,
            backend: None,
            codec: None,
            aec: false,
        }
    }
}

/// The `hfp-call-state` event payload: `"ringing"` | `"dialing"` |
/// `"active"` | `"ended"`. `ringing` carries no number — the Wi-Fi
/// `incoming_call` frame is what shows the popup. `dialing` is an
/// outgoing call still ringing out — the TS side ignores it (the
/// popup already says "Calling") until `active` arrives.
#[derive(Debug, Clone, Serialize)]
#[allow(dead_code)] // Non-Linux has no monitor to emit it.
struct HfpCallStateEvent {
    state: &'static str,
}

/// The `hfp-status-changed` event payload. Same fields as
/// `HfpStatus` that the TS side reads (the TS handler types it as
/// `HfpStatus`).
#[derive(Debug, Clone, Serialize)]
#[allow(dead_code)] // Non-Linux has no monitor to emit it.
struct HfpStatusChanged {
    connected: bool,
    available: bool,
    aec: bool,
}

/// The cached HFP state, behind one mutex. Only plain data lives here
/// — no D-Bus connection, no proxy — so the monitor and the commands
/// can share it freely; every D-Bus call opens its own short-lived
/// connection instead (a local bus connect costs ~1 ms).
#[allow(dead_code)] // Non-Linux never touches the mute/device fields.
struct HfpInner {
    status: HfpStatus,
    /// The live call state, if any (`None` = no call).
    call: Option<CallState>,
    /// Whether the mic is muted (PipeWire: volume forced to 0;
    /// oFono: CallVolume `Muted`). A mute never survives its call —
    /// the monitor restores the volumes and clears this on the
    /// ended transition, matching the TS store (mutes reset on every
    /// new call). Without that, a call muted at hangup would start
    /// the NEXT call silent while the UI shows unmuted.
    mic_muted: bool,
    speaker_muted: bool,
    /// Volumes saved when muting, restored on unmute (PipeWire 0-15
    /// scale). `None` when the volume was already 0 at mute time —
    /// unmute then falls back to `DEFAULT_PIPEWIRE_VOLUME`.
    saved_mic_volume: Option<u8>,
    saved_speaker_volume: Option<u8>,
    /// Same, oFono 0-100 scale (speaker only — the oFono mic uses
    /// the `Muted` boolean, no volume save needed).
    saved_ofono_speaker_volume: Option<u8>,
    /// The user's device picks from `hfp_set_audio_devices`. The mic
    /// pick ROUTES: at call start the AEC module masters from it
    /// (`source_master` — see `aec.rs`), so the call captures from
    /// the picked mic instead of PipeWire's default source. The
    /// speaker pick is still stored-only: the call's speaker follows
    /// the default sink, and the volume sync mirrors it.
    mic_id: Option<String>,
    speaker_id: Option<String>,
    /// The echo-cancellation session for the current call, if
    /// engaged (see `aec.rs`). `None` between calls and when the
    /// setup failed.
    #[cfg(target_os = "linux")]
    aec: Option<AecSession>,
    /// The last probe failure logged (see `apply_probe`): the probe
    /// runs every second, so a failure is logged once, when it
    /// appears, and "probe ok" once, when it clears — never one
    /// line per tick.
    #[cfg(target_os = "linux")]
    last_probe_failure: Option<String>,
    /// The phone-scale speaker volume the volume sync last pushed
    /// this call (see `step_volume_sync`): `None` between calls
    /// and before the first push, so a new call always pushes
    /// fresh. PipeWire 0-15, oFono 0-100 — the scale the phone
    /// was last set to, not the PC percentage.
    #[cfg(target_os = "linux")]
    last_synced_speaker_volume: Option<u8>,
    /// Whether the "cannot read the PC volume" line already fired
    /// this call — the read runs every monitor tick, so the
    /// failure logs once per call, not once per second.
    #[cfg(target_os = "linux")]
    volume_read_failed_logged: bool,
}

impl HfpInner {
    fn new() -> Self {
        Self {
            status: HfpStatus::unavailable(),
            call: None,
            mic_muted: false,
            speaker_muted: false,
            saved_mic_volume: None,
            saved_speaker_volume: None,
            saved_ofono_speaker_volume: None,
            mic_id: None,
            speaker_id: None,
            #[cfg(target_os = "linux")]
            aec: None,
            #[cfg(target_os = "linux")]
            last_probe_failure: None,
            #[cfg(target_os = "linux")]
            last_synced_speaker_volume: None,
            #[cfg(target_os = "linux")]
            volume_read_failed_logged: false,
        }
    }
}

/// Owns the HFP session: the cached status/call state, the mute
/// bookkeeping, and the `hfp-call-state` / `hfp-status-changed`
/// events. Kept in Tauri managed state as `Arc<HfpManager>` (like
/// `ChannelManager`); the background monitor holds a clone.
pub struct HfpManager {
    app: AppHandle,
    inner: Mutex<HfpInner>,
}

impl HfpManager {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            inner: Mutex::new(HfpInner::new()),
        }
    }

    /// Current status (what `hfp_status` returns) — a cache read, so
    /// it is instant and never touches D-Bus. The monitor refreshes
    /// the cache every second from app start.
    pub fn status(&self) -> HfpStatus {
        self.lock_inner().status.clone()
    }

    /// Start the background monitor (Linux only; a no-op elsewhere).
    /// Called once from `setup`, after the manager is built.
    pub fn start(self: &Arc<Self>) {
        #[cfg(target_os = "linux")]
        {
            // A crash mid-call leaves the echo-cancel module loaded
            // and the defaults pointed at its nodes — unload any
            // stale module now, before the first call (see `aec.rs`).
            aec::cleanup_stale();
            // The monitor runs for the app's lifetime; its JoinHandle
            // is intentionally dropped (nothing ever stops it).
            let _ = tauri::async_runtime::spawn(monitor(Arc::clone(self)));
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = self;
        }
    }

    /// Remember the user's device picks. The mic pick routes at call
    /// start (the AEC module masters from it — see `step_aec`); the
    /// speaker pick is stored for now (the call's speaker follows the
    /// default sink). Empty ids mean "system default" and are stored
    /// as `None`, same as null.
    pub fn set_audio_devices(
        &self,
        mic_id: Option<String>,
        speaker_id: Option<String>,
    ) {
        let mut inner = self.lock_inner();
        inner.mic_id = mic_id.filter(|id| !id.is_empty());
        inner.speaker_id = speaker_id.filter(|id| !id.is_empty());
        // The pick the next call will route from (device model
        // names, not PII): without this line, an `aec mic: default
        // source` at call start can't say whether no pick arrived
        // or the pick didn't resolve.
        let mic = inner.mic_id.as_deref().unwrap_or("default");
        let speaker = inner.speaker_id.as_deref().unwrap_or("default");
        crate::diag::log_line(
            &self.app,
            "hfp",
            &format!("audio devices: mic={mic} speaker={speaker}"),
        );
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, HfpInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Answer the ringing call over HFP (ATA). Errors when there is
    /// no HFP session or no incoming call.
    #[cfg(target_os = "linux")]
    pub async fn answer(&self) -> Result<(), String> {
        let probe = probe_with_timeout().await?;
        let (backend, _) = require_gateway(&probe)?;
        let incoming = probe.calls.iter().find(|(_, state)| {
            state.as_str() == "incoming" || state.as_str() == "waiting"
        });
        let Some((call_path, _)) = incoming else {
            return Err("no incoming call to answer".to_string());
        };
        let call_path = call_path.clone();
        let conn = connect(backend)
            .await
            .map_err(|e| format!("cannot reach the Bluetooth service: {e}"))?;
        // Both backends expose the oFono VoiceCall interface on the
        // call object (PipeWire as a compatibility alias).
        let proxy = zbus::Proxy::new(
            &conn,
            backend.service(),
            call_path.as_str(),
            "org.ofono.VoiceCall",
        )
        .await
        .map_err(|e| format!("cannot reach the call: {e}"))?;
        proxy
            .call_method("Answer", &())
            .await
            .map_err(|e| format!("the phone refused to answer the call: {e}"))?;
        Ok(())
    }

    /// End the current call over HFP (AT+CHUP) — hangup and decline
    /// alike. An incoming/waiting call is hung up on its own call
    /// object (decline — `HangupAll` deliberately skips waiting
    /// calls); otherwise `HangupAll` ends the active/held calls.
    #[cfg(target_os = "linux")]
    pub async fn hangup(&self) -> Result<(), String> {
        let probe = probe_with_timeout().await?;
        let (backend, gateway) = require_gateway(&probe)?;
        let conn = connect(backend)
            .await
            .map_err(|e| format!("cannot reach the Bluetooth service: {e}"))?;
        let incoming = probe.calls.iter().find(|(_, state)| {
            state.as_str() == "incoming" || state.as_str() == "waiting"
        });
        if let Some((call_path, _)) = incoming {
            let call_path = call_path.clone();
            let proxy = zbus::Proxy::new(
                &conn,
                backend.service(),
                call_path.as_str(),
                "org.ofono.VoiceCall",
            )
            .await
            .map_err(|e| format!("cannot reach the call: {e}"))?;
            proxy
                .call_method("Hangup", &())
                .await
                .map_err(|e| format!("the phone refused to end the call: {e}"))?;
            return Ok(());
        }
        if probe.calls.is_empty() {
            return Err("no call to hang up".to_string());
        }
        let proxy = zbus::Proxy::new(
            &conn,
            backend.service(),
            gateway.as_str(),
            "org.ofono.VoiceCallManager",
        )
        .await
        .map_err(|e| format!("cannot reach the phone: {e}"))?;
        proxy
            .call_method("HangupAll", &())
            .await
            .map_err(|e| format!("the phone refused to end the call: {e}"))?;
        Ok(())
    }

    /// Dial a number over HFP (ATD) — the FALLBACK dial path, used
    /// only when the Wi-Fi `dial_request` failed. The number is
    /// validated against the oFono format (`[+]` + 1-80 of
    /// `0-9*#`, plus `,` pauses and `A-D` which PipeWire accepts);
    /// the backend does the final validation and its error surfaces
    /// as-is. The Dial reply (an object path on oFono, an object
    /// path or nothing across PipeWire versions) is deliberately
    /// not parsed — the call is discovered by the monitor's next
    /// GetCalls either way.
    #[cfg(target_os = "linux")]
    pub async fn dial(&self, number: &str) -> Result<(), String> {
        let number = validate_number(number)?;
        let probe = probe_with_timeout().await?;
        let (backend, gateway) = require_gateway(&probe)?;
        let conn = connect(backend)
            .await
            .map_err(|e| format!("cannot reach the Bluetooth service: {e}"))?;
        let proxy = zbus::Proxy::new(
            &conn,
            backend.service(),
            gateway.as_str(),
            "org.ofono.VoiceCallManager",
        )
        .await
        .map_err(|e| format!("cannot reach the phone: {e}"))?;
        // The one backend difference in the whole client: oFono's
        // Dial takes (number, hide_callerid), PipeWire's takes
        // (number) only. `""` is oFono's default CLIR mode.
        let result = match backend {
            Backend::PipeWire => {
                proxy
                    .call_method("Dial", &number)
                    .await
                    .map_err(|e| format!("the phone refused to dial: {e}"))
            }
            Backend::Ofono => {
                proxy
                    .call_method("Dial", &(number.as_str(), ""))
                    .await
                    .map_err(|e| format!("the phone refused to dial: {e}"))
            }
        };
        result.map(|_| ())
    }

    /// Mute / unmute the call microphone. Idempotent: repeating the
    /// current state is a no-op `Ok` (the TS side serializes taps,
    /// but a retry must never double-save the volume).
    ///
    /// PipeWire exposes no mute flag — only MicrophoneVolume (0-15)
    /// — so mute is gain-0: save the current volume, set 0; unmute
    /// restores it. That is NOT AT+CMUT: the far end hears
    /// (near-)silence because the mic gain is zero, not because the
    /// phone muted the channel. oFono has a real `Muted` boolean on
    /// CallVolume (AT+CMUT under the hood) and uses that instead.
    #[cfg(target_os = "linux")]
    pub async fn set_muted(&self, muted: bool) -> Result<(), String> {
        if self.lock_inner().mic_muted == muted {
            return Ok(());
        }
        let probe = probe_with_timeout().await?;
        let (backend, gateway) = require_gateway(&probe)?;
        let conn = connect(backend)
            .await
            .map_err(|e| format!("cannot reach the Bluetooth service: {e}"))?;
        match backend {
            Backend::PipeWire => {
                let proxy = zbus::Proxy::new(
                    &conn,
                    backend.service(),
                    gateway.as_str(),
                    "org.pipewire.Telephony.AudioGateway1",
                )
                .await
                .map_err(|e| format!("cannot reach the phone: {e}"))?;
                if muted {
                    let current: u8 = proxy
                        .get_property("MicrophoneVolume")
                        .await
                        .map_err(|e| format!("cannot read the microphone volume: {e}"))?;
                    // Only save a live volume: if the mic is already
                    // at 0 (muted on the phone), saving 0 would make
                    // unmute restore silence.
                    if current > 0 {
                        self.lock_inner().saved_mic_volume = Some(current);
                    }
                    proxy
                        .set_property("MicrophoneVolume", 0u8)
                        .await
                        .map_err(|e| format!("cannot mute the microphone: {e}"))?;
                } else {
                    let restore = self
                        .lock_inner()
                        .saved_mic_volume
                        .unwrap_or(DEFAULT_PIPEWIRE_VOLUME);
                    proxy
                        .set_property("MicrophoneVolume", restore)
                        .await
                        .map_err(|e| format!("cannot unmute the microphone: {e}"))?;
                    self.lock_inner().saved_mic_volume = None;
                }
            }
            Backend::Ofono => {
                let proxy = zbus::Proxy::new(
                    &conn,
                    backend.service(),
                    gateway.as_str(),
                    "org.ofono.CallVolume",
                )
                .await
                .map_err(|e| format!("cannot reach the phone: {e}"))?;
                let value = Value::from(muted);
                proxy
                    .call_method("SetProperty", &("Muted", value))
                    .await
                    .map_err(|e| {
                        format!(
                            "cannot {} the microphone: {e}",
                            if muted { "mute" } else { "unmute" }
                        )
                    })?;
            }
        }
        // Only flip the flag once the backend accepted the change —
        // the TS store flips only on success too, so the two stay in
        // sync (the icon never claims muted while the mic is live).
        self.lock_inner().mic_muted = muted;
        Ok(())
    }

    /// Mute / unmute the call speaker (gate local SCO playback).
    /// Same shape as `set_muted`, on the speaker volume: PipeWire
    /// SpeakerVolume 0-15, oFono CallVolume SpeakerVolume 0-100.
    /// oFono has no speaker-mute boolean, so both backends mute the
    /// speaker by forcing the volume to 0 and restoring it.
    #[cfg(target_os = "linux")]
    pub async fn set_speaker_muted(&self, muted: bool) -> Result<(), String> {
        if self.lock_inner().speaker_muted == muted {
            return Ok(());
        }
        let probe = probe_with_timeout().await?;
        let (backend, gateway) = require_gateway(&probe)?;
        let conn = connect(backend)
            .await
            .map_err(|e| format!("cannot reach the Bluetooth service: {e}"))?;
        match backend {
            Backend::PipeWire => {
                let proxy = zbus::Proxy::new(
                    &conn,
                    backend.service(),
                    gateway.as_str(),
                    "org.pipewire.Telephony.AudioGateway1",
                )
                .await
                .map_err(|e| format!("cannot reach the phone: {e}"))?;
                if muted {
                    let current: u8 = proxy
                        .get_property("SpeakerVolume")
                        .await
                        .map_err(|e| format!("cannot read the speaker volume: {e}"))?;
                    if current > 0 {
                        self.lock_inner().saved_speaker_volume = Some(current);
                    }
                    proxy
                        .set_property("SpeakerVolume", 0u8)
                        .await
                        .map_err(|e| format!("cannot mute the speaker: {e}"))?;
                } else {
                    let restore = self
                        .lock_inner()
                        .saved_speaker_volume
                        .unwrap_or(DEFAULT_PIPEWIRE_VOLUME);
                    proxy
                        .set_property("SpeakerVolume", restore)
                        .await
                        .map_err(|e| format!("cannot unmute the speaker: {e}"))?;
                    self.lock_inner().saved_speaker_volume = None;
                }
            }
            Backend::Ofono => {
                let proxy = zbus::Proxy::new(
                    &conn,
                    backend.service(),
                    gateway.as_str(),
                    "org.ofono.CallVolume",
                )
                .await
                .map_err(|e| format!("cannot reach the phone: {e}"))?;
                if muted {
                    let props: HashMap<String, OwnedValue> = proxy
                        .call("GetProperties", &())
                        .await
                        .map_err(|e| format!("cannot read the speaker volume: {e}"))?;
                    let current = props
                        .get("SpeakerVolume")
                        .and_then(|v| u8::try_from(v.clone()).ok());
                    if let Some(current) = current.filter(|c| *c > 0) {
                        self.lock_inner().saved_ofono_speaker_volume = Some(current);
                    }
                    let value = Value::from(0u8);
                    proxy
                        .call_method("SetProperty", &("SpeakerVolume", value))
                        .await
                        .map_err(|e| format!("cannot mute the speaker: {e}"))?;
                } else {
                    let restore = self
                        .lock_inner()
                        .saved_ofono_speaker_volume
                        .unwrap_or(DEFAULT_OFONO_SPEAKER_VOLUME);
                    let value = Value::from(restore);
                    proxy
                        .call_method("SetProperty", &("SpeakerVolume", value))
                        .await
                        .map_err(|e| format!("cannot unmute the speaker: {e}"))?;
                    self.lock_inner().saved_ofono_speaker_volume = None;
                }
            }
        }
        self.lock_inner().speaker_muted = muted;
        Ok(())
    }

    /// Non-Linux stubs: the commands exist with the same names and
    /// args, but HFP is Linux-only in v1.
    #[cfg(not(target_os = "linux"))]
    pub async fn answer(&self) -> Result<(), String> {
        Err("Bluetooth calling is only available on Linux".to_string())
    }

    #[cfg(not(target_os = "linux"))]
    pub async fn hangup(&self) -> Result<(), String> {
        Err("Bluetooth calling is only available on Linux".to_string())
    }

    #[cfg(not(target_os = "linux"))]
    pub async fn dial(&self, _number: &str) -> Result<(), String> {
        Err("Bluetooth calling is only available on Linux".to_string())
    }

    #[cfg(not(target_os = "linux"))]
    pub async fn set_muted(&self, _muted: bool) -> Result<(), String> {
        Err("Bluetooth calling is only available on Linux".to_string())
    }

    #[cfg(not(target_os = "linux"))]
    pub async fn set_speaker_muted(&self, _muted: bool) -> Result<(), String> {
        Err("Bluetooth calling is only available on Linux".to_string())
    }

    /// Apply one monitor probe: refresh the cached status, emit
    /// `hfp-status-changed` / `hfp-call-state` on change, and — on
    /// the ended transition — restore any muted volumes (a mute
    /// never survives its call; see `HfpInner`). Status transitions
    /// and probe failures are logged to the diagnostics log (`[hfp]`
    /// lines), on change only — the probe runs every second, so an
    /// unthrottled log would flood the file. Runs the AEC step
    /// last (engage / verify / disengage — see `step_aec`).
    #[cfg(target_os = "linux")]
    async fn apply_probe(&self, probe: Probe) {
        let mut new_status = HfpStatus {
            available: probe.available,
            connected: probe.gateway.is_some(),
            backend: probe.backend.map(|b| b.name().to_string()),
            codec: probe.codec.clone(),
            aec: false,
        };
        let new_call = derive_call_state(&probe.calls);
        // One lock hold for the whole transition: the status, the
        // call state, and the mute-restore snapshot move together,
        // so a mute tap racing the ended transition cannot lose a
        // saved volume.
        let (status_changed, call_event, restore, old_call, new_call, failure_note) = {
            let mut inner = self.lock_inner();
            new_status.aec = inner
                .aec
                .as_ref()
                .map(AecSession::active)
                .unwrap_or(false);
            let status_changed = inner.status.available != new_status.available
                || inner.status.connected != new_status.connected
                || inner.status.aec != new_status.aec;
            // The probe failure, logged on change only: a dead
            // telephony service is one line, not one per second —
            // and the recovery line proves the probe runs at all.
            let failure_note = if inner.last_probe_failure != probe.failure {
                inner.last_probe_failure = probe.failure.clone();
                Some(match &probe.failure {
                    Some(f) => format!("probe failed: {f}"),
                    None => "probe ok".to_string(),
                })
            } else {
                None
            };
            inner.status = new_status;
            let old_call = inner.call;
            inner.call = new_call;
            let call_event = match (old_call, new_call) {
                (None, None)
                | (Some(CallState::Ringing), Some(CallState::Ringing))
                | (Some(CallState::Dialing), Some(CallState::Dialing))
                | (Some(CallState::Active), Some(CallState::Active)) => None,
                (_, Some(CallState::Ringing)) => Some("ringing"),
                (_, Some(CallState::Dialing)) => Some("dialing"),
                (_, Some(CallState::Active)) => Some("active"),
                (Some(_), None) => Some("ended"),
            };
            let restore = if matches!((old_call, new_call), (Some(_), None))
                && (inner.mic_muted || inner.speaker_muted)
            {
                let restore = RestoreVolumes {
                    mic: inner.saved_mic_volume.take(),
                    speaker: inner.saved_speaker_volume.take(),
                    ofono_speaker: inner.saved_ofono_speaker_volume.take(),
                    mic_muted: inner.mic_muted,
                    speaker_muted: inner.speaker_muted,
                };
                inner.mic_muted = false;
                inner.speaker_muted = false;
                Some(restore)
            } else {
                None
            };
            (status_changed, call_event, restore, old_call, new_call, failure_note)
        };
        if let Some(note) = failure_note {
            crate::diag::log_line(&self.app, "hfp", &note);
        }
        if status_changed {
            let status = self.status();
            let _ = self.app.emit(
                "hfp-status-changed",
                HfpStatusChanged {
                    connected: status.connected,
                    available: status.available,
                    aec: status.aec,
                },
            );
            crate::diag::log_line(
                &self.app,
                "hfp",
                &format!(
                    "status: available={} connected={} backend={}",
                    status.available,
                    status.connected,
                    status.backend.as_deref().unwrap_or("none")
                ),
            );
        }
        if let Some(state) = call_event {
            let _ = self
                .app
                .emit("hfp-call-state", HfpCallStateEvent { state });
        }
        // Best-effort restore after the events: if the gateway is
        // already gone the volumes are moot anyway. The restore
        // moves the probe's gateway, so the volume sync below
        // takes a clone saved here.
        let sync_backend = probe.backend;
        let sync_gateway = probe.gateway.clone();
        if let Some(restore) = restore {
            if let (Some(backend), Some(gateway)) = (probe.backend, probe.gateway) {
                self.restore_volumes(backend, &gateway, restore).await;
            }
        }
        // Echo cancellation, scoped to the call (see `aec.rs`):
        // engage when a call starts (before SCO activates, so
        // WirePlumber links the SCO stream to the virtual nodes),
        // verify once the call is active, disengage when it ends.
        // Runs after the events — the AEC step is slow CLI work
        // and must never delay the call-state event; if it flips
        // the `aec` flag, `sync_aec_status` emits its own
        // `hfp-status-changed`.
        self.step_aec(old_call, new_call).await;
        // Volume sync, same shape (see `step_volume_sync`): the
        // probe's gateway moved into the restore above, so the
        // sync takes the clone saved before it.
        self.step_volume_sync(old_call, new_call, sync_backend, sync_gateway.as_ref())
            .await;
    }

    /// Restore muted volumes after a call ends. Every step may fail
    /// (the gateway may be gone already) — failures are swallowed,
    /// never surfaced: the call is over, and there is no UI left to
    /// tell.
    #[cfg(target_os = "linux")]
    async fn restore_volumes(
        &self,
        backend: Backend,
        gateway: &OwnedObjectPath,
        restore: RestoreVolumes,
    ) {
        let Ok(conn) = connect(backend).await else {
            return;
        };
        match backend {
            Backend::PipeWire => {
                let Ok(proxy) = zbus::Proxy::new(
                    &conn,
                    backend.service(),
                    gateway.as_str(),
                    "org.pipewire.Telephony.AudioGateway1",
                )
                .await
                else {
                    return;
                };
                if restore.mic_muted {
                    let _ = proxy
                        .set_property(
                            "MicrophoneVolume",
                            restore.mic.unwrap_or(DEFAULT_PIPEWIRE_VOLUME),
                        )
                        .await;
                }
                if restore.speaker_muted {
                    let _ = proxy
                        .set_property(
                            "SpeakerVolume",
                            restore.speaker.unwrap_or(DEFAULT_PIPEWIRE_VOLUME),
                        )
                        .await;
                }
            }
            Backend::Ofono => {
                let Ok(proxy) = zbus::Proxy::new(
                    &conn,
                    backend.service(),
                    gateway.as_str(),
                    "org.ofono.CallVolume",
                )
                .await
                else {
                    return;
                };
                if restore.mic_muted {
                    let value = Value::from(false);
                    let _ = proxy
                        .call_method("SetProperty", &("Muted", value))
                        .await;
                }
                if restore.speaker_muted {
                    let value = Value::from(
                        restore
                            .ofono_speaker
                            .unwrap_or(DEFAULT_OFONO_SPEAKER_VOLUME),
                    );
                    let _ = proxy
                        .call_method("SetProperty", &("SpeakerVolume", value))
                        .await;
                }
            }
        }
    }

    /// One AEC step for this probe's call transition (see `aec.rs`).
    /// Engage on call start, verify while active, disengage on
    /// end. Every step is best-effort: a failure just leaves
    /// `aec: false`, and the call goes on without cancellation.
    #[cfg(target_os = "linux")]
    async fn step_aec(&self, old_call: Option<CallState>, new_call: Option<CallState>) {
        match (old_call, new_call) {
            (None, Some(_)) => {
                // A call started — engage, unless a session is
                // already running (defensive: the ended transition
                // always disengages first). TEMP-DIAG: engage is
                // otherwise silent, and a failed engage is the
                // first suspect when a call has no audio — log the
                // outcome either way.
                if self.lock_inner().aec.is_some() {
                    return;
                }
                // The call's mic is the one the user picked (stored
                // by `hfp_set_audio_devices`), not PipeWire's
                // default source: the default may be a different
                // device entirely (an empty USB adapter input while
                // the picked mic sits idle), and the AEC module
                // masters from the default unless told otherwise.
                // `None` (never picked, or "system default") keeps
                // the old behaviour.
                let mic_id = self.lock_inner().mic_id.clone();
                let mic_pick = mic_id.clone();
                match run_aec_blocking(move || aec::engage(mic_id.as_deref())).await {
                    Some(Ok(session)) => {
                        let mic_line = match (mic_pick.as_deref(), session.mic_source()) {
                            (_, Some(node)) => format!("aec mic: {node}"),
                            (None, None) => {
                                "aec mic: default source (no pick stored)".to_string()
                            }
                            (Some(pick), None) => format!(
                                "aec mic: default source (pick {pick:?} not found)"
                            ),
                        };
                        self.lock_inner().aec = Some(session);
                        crate::diag::log_line(&self.app, "hfp", "aec engage ok");
                        crate::diag::log_line(&self.app, "hfp", &mic_line);
                    }
                    Some(Err(e)) => {
                        crate::diag::log_line(
                            &self.app,
                            "hfp",
                            &format!("aec engage failed: {e}"),
                        );
                    }
                    None => {
                        crate::diag::log_line(&self.app, "hfp", "aec engage timed out");
                    }
                }
                self.sync_aec_status();
            }
            (Some(_), None) => {
                // The call ended — disengage. The session leaves
                // the cache first, so a wedged unload cannot leave
                // the status claiming cancellation for a dead call.
                let session = self.lock_inner().aec.take();
                if let Some(session) = session {
                    let _ = run_aec_blocking(move || aec::disengage(session)).await;
                }
                self.sync_aec_status();
            }
            (Some(_), Some(CallState::Active)) => {
                // On a live call — verify the routing, while the
                // session still wants a check.
                if !self
                    .lock_inner()
                    .aec
                    .as_ref()
                    .map(AecSession::needs_verify)
                    .unwrap_or(false)
                {
                    return;
                }
                // A timeout consumes no attempt — the check never
                // ran, so the next tick retries it. TEMP-DIAG: the
                // verify outcome is otherwise silent, and it is
                // what separates "the Bluetooth audio link never
                // came up" (no SCO nodes) from "the audio is
                // routed past the echo-cancel nodes" (bypassed).
                if let Some(result) = run_aec_blocking(aec::verify_links).await {
                    let mut inner = self.lock_inner();
                    if let Some(session) = inner.aec.as_mut() {
                        session.note_verify_attempt(result);
                    }
                    drop(inner);
                    let note = match result {
                        Some(true) => {
                            "aec verify: SCO routed through echo-cancel".to_string()
                        }
                        Some(false) => {
                            "aec verify: SCO bypassing echo-cancel".to_string()
                        }
                        None => "aec verify: no SCO nodes yet".to_string(),
                    };
                    crate::diag::log_line(&self.app, "hfp", &note);
                }
                self.sync_aec_status();
            }
            _ => {}
        }
    }

    /// Mirror the PC's speaker volume onto the phone while a call
    /// is live (Kristin's ask, 2026-11-18): the phone's own call
    /// volume sets the Bluetooth audio level, so a quiet phone
    /// means a barely audible caller no matter how loud the PC is.
    /// Each monitor tick reads the PC's default sink volume and
    /// pushes it to the phone (HFP `SpeakerVolume`, the same
    /// property the speaker mute sets) whenever it changes — so
    /// turning the PC up turns the phone up, with no control to
    /// touch. A mute wins over the sync (a muted speaker stays
    /// muted until unmuted); the first tick of a call always
    /// pushes (the last-push resets when the call ends); between
    /// calls the phone keeps whatever volume the last call left.
    /// Best-effort throughout: a missing pactl or a refused set
    /// just means no sync, never a broken call.
    #[cfg(target_os = "linux")]
    async fn step_volume_sync(
        &self,
        old_call: Option<CallState>,
        new_call: Option<CallState>,
        backend: Option<Backend>,
        gateway: Option<&OwnedObjectPath>,
    ) {
        // The call ended — forget the last push (and the failure
        // note) so the next call pushes fresh. The phone keeps
        // its volume.
        if matches!((old_call, new_call), (Some(_), None)) {
            let mut inner = self.lock_inner();
            inner.last_synced_speaker_volume = None;
            inner.volume_read_failed_logged = false;
            return;
        }
        if new_call.is_none() {
            return;
        }
        // A call just started — read the gateway's volumes once
        // (TEMP-DIAG, see `read_gateway_volumes`): a mic gain of
        // 0 with no mute active is a stuck mute from an earlier
        // session, and the caller would be silent with no visible
        // sign — restore it, and the log line proves whether this
        // fired. Runs before the mute check below: the read is
        // diagnostic, and the restore only fires when the app
        // thinks the mic is NOT muted.
        if matches!((old_call, new_call), (None, Some(_))) {
            if let (Some(backend), Some(gateway)) = (backend, gateway) {
                if let Some((mic, speaker)) =
                    read_gateway_volumes(backend, gateway).await
                {
                    crate::diag::log_line(
                        &self.app,
                        "hfp",
                        &format!("call volumes: mic={mic}/15 speaker={speaker}/15"),
                    );
                    if mic == 0 && !self.lock_inner().mic_muted {
                        if set_gateway_mic_volume(
                            backend,
                            gateway,
                            DEFAULT_PIPEWIRE_VOLUME,
                        )
                        .await
                        {
                            crate::diag::log_line(
                                &self.app,
                                "hfp",
                                "mic volume was 0 — restored to 10/15",
                            );
                        }
                    }
                }
            }
        }
        let (muted, last) = {
            let inner = self.lock_inner();
            (
                inner.speaker_muted,
                inner.last_synced_speaker_volume,
            )
        };
        if muted {
            return;
        }
        let (Some(backend), Some(gateway)) = (backend, gateway) else {
            return;
        };
        let Some(pct) = run_aec_blocking(read_pc_speaker_percent)
            .await
            .flatten()
        else {
            // The read failed (no pactl, no default sink) or timed
            // out — one line per call, not one per tick.
            let mut inner = self.lock_inner();
            if !inner.volume_read_failed_logged {
                inner.volume_read_failed_logged = true;
                crate::diag::log_line(
                    &self.app,
                    "hfp",
                    "volume sync: cannot read the PC volume",
                );
            }
            return;
        };
        let target = match backend {
            Backend::PipeWire => ((pct as u16 * 15 + 50) / 100) as u8,
            Backend::Ofono => pct,
        };
        if last == Some(target) {
            return;
        }
        if set_phone_speaker_volume(backend, gateway, target).await {
            self.lock_inner().last_synced_speaker_volume = Some(target);
            let scale = match backend {
                Backend::PipeWire => "15",
                Backend::Ofono => "100",
            };
            crate::diag::log_line(
                &self.app,
                "hfp",
                &format!("volume sync: phone speaker -> {target}/{scale} (PC {pct}%)"),
            );
        }
        // A refused set is silent — the last push only updates on
        // success, so the next tick retries it.
    }

    /// Recompute `status.aec` from the session and emit
    /// `hfp-status-changed` when it flips. The AEC step runs after
    /// the probe's own status event, so an engage / disengage /
    /// verify that flips the flag needs its own event or the UI
    /// would show the stale value until the next status change.
    #[cfg(target_os = "linux")]
    fn sync_aec_status(&self) {
        let changed = {
            let mut inner = self.lock_inner();
            let aec = inner
                .aec
                .as_ref()
                .map(AecSession::active)
                .unwrap_or(false);
            if inner.status.aec != aec {
                inner.status.aec = aec;
                true
            } else {
                false
            }
        };
        if changed {
            let status = self.status();
            let _ = self.app.emit(
                "hfp-status-changed",
                HfpStatusChanged {
                    connected: status.connected,
                    available: status.available,
                    aec: status.aec,
                },
            );
        }
    }
}

/// Volumes taken out of the cache on the ended transition, to restore
/// once the lock is released (see `apply_probe`).
#[cfg(target_os = "linux")]
struct RestoreVolumes {
    mic: Option<u8>,
    speaker: Option<u8>,
    ofono_speaker: Option<u8>,
    mic_muted: bool,
    speaker_muted: bool,
}

/// The two telephony backends. PipeWire is tried first (see the
/// header note); oFono is the fallback for older systems.
#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Backend {
    PipeWire,
    Ofono,
}

#[cfg(target_os = "linux")]
impl Backend {
    /// The well-known bus name.
    fn service(self) -> &'static str {
        match self {
            Backend::PipeWire => "org.pipewire.Telephony",
            Backend::Ofono => "org.ofono",
        }
    }

    /// The manager object path (`org.ofono.Manager` lives here on
    /// both backends — PipeWire exposes it as a compatibility
    /// interface on its telephony root).
    fn root_path(self) -> &'static str {
        match self {
            Backend::PipeWire => "/org/pipewire/Telephony",
            Backend::Ofono => "/",
        }
    }

    /// The name reported in `hfp_status`.
    fn name(self) -> &'static str {
        match self {
            Backend::PipeWire => "pipewire",
            Backend::Ofono => "ofono",
        }
    }
}

/// One D-Bus properties dict (`a{sv}`), as GetModems / GetCalls /
/// GetProperties return it.
#[cfg(target_os = "linux")]
type Props = HashMap<String, OwnedValue>;

/// One probe result: which backend (if any) answered, the linked
/// phone (if any), its live calls, and the negotiated codec.
#[cfg(target_os = "linux")]
struct Probe {
    available: bool,
    backend: Option<Backend>,
    gateway: Option<OwnedObjectPath>,
    calls: Vec<(OwnedObjectPath, String)>,
    codec: Option<String>,
    /// Why the PipeWire probe failed, if it did (`None` when it
    /// answered — a reachable backend has no failure). Only the
    /// PipeWire failure is surfaced: oFono is usually absent, and
    /// its absence is not news. Logged on change only (see
    /// `apply_probe`), so a dead telephony service is one line,
    /// not one per second.
    failure: Option<String>,
}

/// One backend's probe result, before the preference rule in
/// `probe()` picks between them.
#[cfg(target_os = "linux")]
struct BackendProbe {
    /// The service answered GetModems (the stack is present, with or
    /// without a phone).
    reachable: bool,
    gateway: Option<OwnedObjectPath>,
    calls: Vec<(OwnedObjectPath, String)>,
    codec: Option<String>,
    /// Why this backend's probe failed (`None` when GetModems
    /// answered).
    failure: Option<String>,
}

/// Open the backend's bus: PipeWire's telephony service lives on the
/// session bus (it is owned by the user's WirePlumber); oFono is a
/// system service on the system bus.
#[cfg(target_os = "linux")]
async fn connect(backend: Backend) -> Result<zbus::Connection, zbus::Error> {
    match backend {
        Backend::PipeWire => zbus::Connection::session().await,
        Backend::Ofono => zbus::Connection::system().await,
    }
}

/// Read one string property out of a `a{sv}` dict. A missing key or a
/// non-string value reads as `None`, never an error.
#[cfg(target_os = "linux")]
fn prop_str(props: &Props, key: &str) -> Option<String> {
    props
        .get(key)
        .and_then(|value| String::try_from(value.clone()).ok())
}

/// List the backend's phones: GetModems on the manager object. On
/// PipeWire every entry is a connected gateway; on oFono only
/// `Type == "hfp"` entries are phones (a real cellular modem would
/// be `Type == "hardware"` — never the HF case). Returns the first
/// match: v1 is single-phone (the sync link has one hub), so a
/// second linked phone is ignored, not an error.
#[cfg(target_os = "linux")]
fn pick_gateway(backend: Backend, modems: Vec<(OwnedObjectPath, Props)>) -> Option<OwnedObjectPath> {
    match backend {
        Backend::PipeWire => modems.into_iter().next().map(|(path, _)| path),
        Backend::Ofono => modems
            .into_iter()
            .find(|(_, props)| prop_str(props, "Type").as_deref() == Some("hfp"))
            .map(|(path, _)| path),
    }
}

/// A dict reply (`a{oa{sv}}`) as a sorted list — a `HashMap`
/// iterates in arbitrary order, and the gateway pick must not
/// flip between probes.
#[cfg(target_os = "linux")]
fn sorted_list(dict: HashMap<OwnedObjectPath, Props>) -> Vec<(OwnedObjectPath, Props)> {
    let mut list: Vec<(OwnedObjectPath, Props)> = dict.into_iter().collect();
    list.sort_by(|a, b| a.0.as_str().cmp(b.0.as_str()));
    list
}

/// Call a list method (`GetModems` / `GetCalls`) on `proxy`,
/// accepting both reply shapes. PipeWire's telephony service
/// returns a DICT keyed by object path (`a{oa{sv}}`); oFono
/// returns the spec's ARRAY of (path, properties) structs
/// (`a(oa{sv})`). The backend's own shape is tried first and the
/// other on failure, so a shape change in either backend costs
/// one extra bus call instead of a dead probe. (The dict shape is
/// proven on PipeWire 1.6.8: the probe failed every second with
/// "Signature mismatch: got `a{oa{sv}}`, expected `a(oa{sv})`"
/// until this landed — the whole reason the app never saw the
/// paired phone.)
#[cfg(target_os = "linux")]
async fn call_object_list(
    proxy: &zbus::Proxy<'_>,
    backend: Backend,
    method: &str,
) -> Result<Vec<(OwnedObjectPath, Props)>, String> {
    if backend == Backend::PipeWire {
        let dict: Result<HashMap<OwnedObjectPath, Props>, _> =
            proxy.call(method, &()).await;
        if let Ok(dict) = dict {
            return Ok(sorted_list(dict));
        }
        let array: Result<Vec<(OwnedObjectPath, Props)>, _> =
            proxy.call(method, &()).await;
        return array.map_err(|e| format!("{}: {method} failed: {e}", backend.name()));
    }
    let array: Result<Vec<(OwnedObjectPath, Props)>, _> = proxy.call(method, &()).await;
    if let Ok(array) = array {
        return Ok(array);
    }
    let dict: Result<HashMap<OwnedObjectPath, Props>, _> = proxy.call(method, &()).await;
    dict.map(sorted_list)
        .map_err(|e| format!("{}: {method} failed: {e}", backend.name()))
}

/// List one gateway's live calls with their oFono `State` strings
/// (`"incoming"` / `"waiting"` / `"dialing"` / `"alerting"` /
/// `"active"` / `"held"` / `"disconnected"`). A call with no `State`
/// property reads as `"active"` — a call object exists, so the call
/// exists; only `incoming`/`waiting` may claim ringing.
#[cfg(target_os = "linux")]
async fn get_calls(
    conn: &zbus::Connection,
    backend: Backend,
    gateway: &OwnedObjectPath,
) -> Result<Vec<(OwnedObjectPath, String)>, String> {
    let proxy = zbus::Proxy::new(
        conn,
        backend.service(),
        gateway.as_str(),
        "org.ofono.VoiceCallManager",
    )
    .await
    .map_err(|e| format!("cannot reach the phone: {e}"))?;
    let calls = call_object_list(&proxy, backend, "GetCalls").await?;
    Ok(calls
        .into_iter()
        .map(|(path, props)| {
            let state = prop_str(&props, "State").unwrap_or_else(|| "active".to_string());
            (path, state)
        })
        .collect())
}

/// The negotiated SCO codec, PipeWire backend only, from the
/// transport's `Codec` property (HFP codec IDs: 1 = CVSD narrowband,
/// 2 = mSBC wideband). 0 means no SCO is up yet. Any other id is
/// reported verbatim (`"codec-3"`) rather than dropped — a future
/// codec (LC3-SWB's id is unconfirmed) must show up in diagnostics,
/// not vanish. `None` when the property is unreadable (an older
/// PipeWire without the transport interface).
#[cfg(target_os = "linux")]
async fn get_codec(conn: &zbus::Connection, gateway: &OwnedObjectPath) -> Option<String> {
    let proxy = zbus::Proxy::new(
        conn,
        Backend::PipeWire.service(),
        gateway.as_str(),
        "org.pipewire.Telephony.AudioGatewayTransport1",
    )
    .await
    .ok()?;
    let codec: u8 = proxy.get_property("Codec").await.ok()?;
    match codec {
        0 => None,
        1 => Some("cvsd".to_string()),
        2 => Some("msbc".to_string()),
        other => Some(format!("codec-{other}")),
    }
}

/// A probe that failed before GetModems answered, with the reason
/// attached (logged on change in `apply_probe` — without the
/// reason, a silent probe failure and a missing phone are
/// indistinguishable from the log).
#[cfg(target_os = "linux")]
fn failed_probe(failure: String) -> BackendProbe {
    BackendProbe {
        reachable: false,
        gateway: None,
        calls: Vec::new(),
        codec: None,
        failure: Some(failure),
    }
}

/// Probe one backend: connect, GetModems, pick the gateway, GetCalls,
/// read the codec. Any failure yields an unreachable probe — never an
/// error — so a missing backend is just "not this one".
#[cfg(target_os = "linux")]
async fn probe_backend(backend: Backend) -> BackendProbe {
    let conn = match connect(backend).await {
        Ok(conn) => conn,
        Err(e) => {
            return failed_probe(format!(
                "{}: cannot reach the bus: {e}",
                backend.name()
            ))
        }
    };
    let proxy = match zbus::Proxy::new(
        &conn,
        backend.service(),
        backend.root_path(),
        "org.ofono.Manager",
    )
    .await
    {
        Ok(proxy) => proxy,
        Err(e) => {
            return failed_probe(format!(
                "{}: cannot open the telephony proxy: {e}",
                backend.name()
            ))
        }
    };
    let modems = match call_object_list(&proxy, backend, "GetModems").await {
        Ok(modems) => modems,
        Err(e) => return failed_probe(e),
    };
    let mut probe = BackendProbe {
        reachable: true,
        gateway: pick_gateway(backend, modems),
        calls: Vec::new(),
        codec: None,
        failure: None,
    };
    if let Some(gateway) = probe.gateway.clone() {
        probe.calls = get_calls(&conn, backend, &gateway).await.unwrap_or_default();
        if backend == Backend::PipeWire {
            probe.codec = get_codec(&conn, &gateway).await;
        }
    }
    probe
}

/// Probe both backends and pick: the backend WITH a linked phone
/// wins (a phone can only be HF-linked to one — whoever registered
/// the profile — so with `hfphsp-backend = ofono` the oFono backend
/// wins even though PipeWire's service still answers); with no phone
/// on either, the reachable backend wins, PipeWire first.
#[cfg(target_os = "linux")]
async fn probe() -> Probe {
    let pipewire = probe_backend(Backend::PipeWire).await;
    let ofono = probe_backend(Backend::Ofono).await;
    // The PipeWire failure rides every branch (see `Probe::failure`):
    // it is `None` whenever PipeWire answered, and the reason
    // whenever it did not — including when oFono won.
    let pipewire_failure = pipewire.failure.clone();
    if pipewire.gateway.is_some() {
        return Probe {
            available: true,
            backend: Some(Backend::PipeWire),
            gateway: pipewire.gateway,
            calls: pipewire.calls,
            codec: pipewire.codec,
            failure: pipewire_failure,
        };
    }
    if ofono.gateway.is_some() {
        return Probe {
            available: true,
            backend: Some(Backend::Ofono),
            gateway: ofono.gateway,
            calls: ofono.calls,
            codec: None,
            failure: pipewire_failure,
        };
    }
    if pipewire.reachable {
        return Probe {
            available: true,
            backend: Some(Backend::PipeWire),
            gateway: None,
            calls: Vec::new(),
            codec: None,
            failure: pipewire_failure,
        };
    }
    if ofono.reachable {
        return Probe {
            available: true,
            backend: Some(Backend::Ofono),
            gateway: None,
            calls: Vec::new(),
            codec: None,
            failure: pipewire_failure,
        };
    }
    Probe {
        available: false,
        backend: None,
        gateway: None,
        calls: Vec::new(),
        codec: None,
        failure: pipewire_failure,
    }
}

/// Probe with a timeout, for the user-facing commands (a wedged
/// telephony service must fail the tap, not hang it).
#[cfg(target_os = "linux")]
async fn probe_with_timeout() -> Result<Probe, String> {
    match tokio::time::timeout(PROBE_TIMEOUT, probe()).await {
        Ok(probe) => Ok(probe),
        Err(_) => Err("the Bluetooth telephony service did not answer in time".to_string()),
    }
}

/// The linked phone from a probe, or the "no session" error every
/// command reports when HFP is not connected.
#[cfg(target_os = "linux")]
fn require_gateway(probe: &Probe) -> Result<(Backend, OwnedObjectPath), String> {
    match (probe.backend, probe.gateway.clone()) {
        (Some(backend), Some(gateway)) => Ok((backend, gateway)),
        _ => Err("no phone is connected over Bluetooth".to_string()),
    }
}

/// Derive the contract call state from the live calls. `disconnected`
/// calls are ignored (the object is about to be destroyed — the call
/// is already over). Any incoming/waiting call means ringing, even
/// beside an active one (call waiting). An outgoing call being
/// dialed or ringing out (`dialing` / `alerting`) is dialing — NOT
/// active: the popup must say "Calling" until the person answers,
/// and only the true `active` state flips it to "Connected".
/// Anything else live means active — including `held` and unknown
/// states (a call object exists, so fail open to "active", never
/// to silence). An answered call wins over a dialing one.
#[cfg(target_os = "linux")]
fn derive_call_state(calls: &[(OwnedObjectPath, String)]) -> Option<CallState> {
    let live: Vec<&str> = calls
        .iter()
        .map(|(_, state)| state.as_str())
        .filter(|state| *state != "disconnected")
        .collect();
    if live.is_empty() {
        return None;
    }
    if live.contains(&"incoming") || live.contains(&"waiting") {
        return Some(CallState::Ringing);
    }
    if live
        .iter()
        .any(|state| !matches!(*state, "dialing" | "alerting"))
    {
        return Some(CallState::Active);
    }
    Some(CallState::Dialing)
}

/// Validate a dial number. The oFono format is `[+][0-9*#]{1,80}`;
/// PipeWire also accepts `,` pauses and `A-D`. The error never
/// echoes the number (no PII in errors or logs).
#[cfg(target_os = "linux")]
fn validate_number(number: &str) -> Result<String, String> {
    let number = number.trim();
    if number.is_empty() || number.len() > 80 {
        return Err("that number can't be dialed".to_string());
    }
    for (index, c) in number.chars().enumerate() {
        let ok = c.is_ascii_digit()
            || matches!(c, '*' | '#' | ',' | 'A'..='D')
            || (index == 0 && c == '+');
        if !ok {
            return Err("that number can't be dialed".to_string());
        }
    }
    Ok(number.to_string())
}

/// The gateway's current mic + speaker volumes (PipeWire 0-15):
/// the phone-side gains for this call. `None` when the gateway
/// can't be reached, or on oFono (its mic is a `Muted` boolean,
/// not a volume — see `set_speaker_muted`).
///
/// TEMP-DIAG: the mic read is the prime suspect for a one-way
/// call. The mute restores run on the monitor's ended transition
/// — an app restart (or crash) between mute and hangup skips the
/// restore, and the gateway keeps MicrophoneVolume 0 into the
/// next call while the fresh app thinks nothing is muted. The
/// caller is silent with no visible sign, and the mic works fine
/// everywhere else (another app's own audio path never touches
/// this gain).
#[cfg(target_os = "linux")]
async fn read_gateway_volumes(
    backend: Backend,
    gateway: &OwnedObjectPath,
) -> Option<(u8, u8)> {
    if !matches!(backend, Backend::PipeWire) {
        return None;
    }
    let conn = connect(backend).await.ok()?;
    let proxy = zbus::Proxy::new(
        &conn,
        backend.service(),
        gateway.as_str(),
        "org.pipewire.Telephony.AudioGateway1",
    )
    .await
    .ok()?;
    let mic: u8 = proxy.get_property("MicrophoneVolume").await.ok()?;
    let speaker: u8 = proxy.get_property("SpeakerVolume").await.ok()?;
    Some((mic, speaker))
}

/// Set the gateway's mic volume (PipeWire `MicrophoneVolume`
/// 0-15). False when the gateway can't be reached or refuses, or
/// on oFono (its mic is a boolean — see `read_gateway_volumes`).
#[cfg(target_os = "linux")]
async fn set_gateway_mic_volume(
    backend: Backend,
    gateway: &OwnedObjectPath,
    value: u8,
) -> bool {
    if !matches!(backend, Backend::PipeWire) {
        return false;
    }
    let Ok(conn) = connect(backend).await else {
        return false;
    };
    let Ok(proxy) = zbus::Proxy::new(
        &conn,
        backend.service(),
        gateway.as_str(),
        "org.pipewire.Telephony.AudioGateway1",
    )
    .await
    else {
        return false;
    };
    proxy
        .set_property("MicrophoneVolume", value)
        .await
        .is_ok()
}

/// The PC's default sink volume as a percentage (0-100), from
/// `pactl get-sink-volume @DEFAULT_SINK@`. Blocking (local IPC) —
/// callers run it on a blocking thread (see `run_aec_blocking`).
/// `None` when pactl is missing, the sink is missing, or the
/// output doesn't parse.
#[cfg(target_os = "linux")]
fn read_pc_speaker_percent() -> Option<u8> {
    let output = Command::new("pactl")
        .args(["get-sink-volume", "@DEFAULT_SINK@"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    // "Volume: front-left: 39321 /  60% / -13.28 dB, ..." — the
    // last token before the first % is the volume (channels agree
    // on a stereo sink; a split sink takes the left channel, close
    // enough for a 0-15 scale).
    let percent = text.split('%').next()?.split_whitespace().last()?;
    let value: u32 = percent.parse().ok()?;
    Some(value.min(100) as u8)
}

/// Set the phone's call speaker volume (HFP `SpeakerVolume`, the
/// same property the speaker mute sets): 0-15 on PipeWire, 0-100
/// on oFono. False when the gateway can't be reached or refuses.
#[cfg(target_os = "linux")]
async fn set_phone_speaker_volume(
    backend: Backend,
    gateway: &OwnedObjectPath,
    value: u8,
) -> bool {
    let Ok(conn) = connect(backend).await else {
        return false;
    };
    match backend {
        Backend::PipeWire => {
            let Ok(proxy) = zbus::Proxy::new(
                &conn,
                backend.service(),
                gateway.as_str(),
                "org.pipewire.Telephony.AudioGateway1",
            )
            .await
            else {
                return false;
            };
            proxy.set_property("SpeakerVolume", value).await.is_ok()
        }
        Backend::Ofono => {
            let Ok(proxy) = zbus::Proxy::new(
                &conn,
                backend.service(),
                gateway.as_str(),
                "org.ofono.CallVolume",
            )
            .await
            else {
                return false;
            };
            let v = Value::from(value);
            proxy
                .call_method("SetProperty", &("SpeakerVolume", v))
                .await
                .is_ok()
        }
    }
}

/// Run blocking AEC work (CLI calls) off the async runtime, with
/// a timeout. Returns `None` on timeout — the work is abandoned
/// (a wedged audio server must never stall the monitor) — and the
/// caller treats it as a failed step. (Named for the AEC steps it
/// was written for; the volume sync reuses it — the shape is the
/// same: a short CLI call that must never stall the monitor.)
#[cfg(target_os = "linux")]
async fn run_aec_blocking<F, T>(f: F) -> Option<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let join = tokio::task::spawn_blocking(f);
    tokio::time::timeout(AEC_TIMEOUT, join)
        .await
        .ok()
        .and_then(|result| result.ok())
}

/// The monitor task: probe once a second, apply the result (cache +
/// events). A timed-out probe is logged and skipped — the next tick
/// retries; the loop never exits on a D-Bus error, so a telephony
/// service that restarts mid-session is picked up within a second.
/// The timeout is logged once per stall, not once per tick.
#[cfg(target_os = "linux")]
async fn monitor(manager: Arc<HfpManager>) {
    let mut ticker = tokio::time::interval(PROBE_INTERVAL);
    let mut timed_out = false;
    loop {
        ticker.tick().await;
        match tokio::time::timeout(PROBE_TIMEOUT, probe()).await {
            Ok(probe) => {
                timed_out = false;
                manager.apply_probe(probe).await;
            }
            Err(_) => {
                if !timed_out {
                    eprintln!("hfp: probe timed out, retrying");
                    crate::diag::log_line(&manager.app, "hfp", "probe timed out, retrying");
                }
                timed_out = true;
            }
        }
    }
}

/// Current HFP session state (a cache read — see `HfpManager::status`).
/// Never errors: a missing or broken backend just reads as
/// disconnected, and the caller treats that as "no Bluetooth".
#[tauri::command]
pub fn hfp_status(manager: tauri::State<'_, Arc<HfpManager>>) -> HfpStatus {
    manager.status()
}

/// Answer the ringing call over HFP. Errors when there is no HFP
/// session or no incoming call — the caller leaves the popup up so
/// the user can retry or answer on the phone.
#[tauri::command]
pub async fn hfp_answer(manager: tauri::State<'_, Arc<HfpManager>>) -> Result<(), String> {
    let manager = manager.inner().clone();
    manager.answer().await
}

/// End the current call over HFP — hangup and decline alike. Errors
/// when there is no HFP session or no call — the caller leaves the
/// popup up (the call is still live on the phone).
#[tauri::command]
pub async fn hfp_hangup(manager: tauri::State<'_, Arc<HfpManager>>) -> Result<(), String> {
    let manager = manager.inner().clone();
    manager.hangup().await
}

/// Dial a number over HFP — the FALLBACK dial path, used only when
/// the Wi-Fi `dial_request` failed. Errors when there is no HFP
/// session or the phone refuses. The JS side sends `number` as-is.
#[tauri::command]
pub async fn hfp_dial(
    number: String,
    manager: tauri::State<'_, Arc<HfpManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    manager.dial(&number).await
}

/// Mute / unmute the call microphone. The caller flips its store
/// only on success, so an honest error here keeps the icon truthful.
/// The JS side sends `muted`.
#[tauri::command]
pub async fn hfp_set_muted(
    muted: bool,
    manager: tauri::State<'_, Arc<HfpManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    manager.set_muted(muted).await
}

/// Mute / unmute the call speaker (gate local SCO playback). Same
/// success-only store flip as the mic mute.
#[tauri::command]
pub async fn hfp_set_speaker_muted(
    muted: bool,
    manager: tauri::State<'_, Arc<HfpManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    manager.set_speaker_muted(muted).await
}

/// Route call audio to the chosen devices. Stored only in v1 —
/// PipeWire/WirePlumber routes SCO to the system defaults (see the
/// header note), so this always succeeds. The JS side sends
/// camelCase `micId` / `speakerId`, null for the system default.
#[tauri::command]
pub fn hfp_set_audio_devices(
    mic_id: Option<String>,
    speaker_id: Option<String>,
    manager: tauri::State<'_, Arc<HfpManager>>,
) -> Result<(), String> {
    manager.set_audio_devices(mic_id, speaker_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_serializes_like_frontend_expects() {
        let status = HfpStatus {
            available: true,
            connected: true,
            backend: Some("pipewire".to_string()),
            codec: Some("msbc".to_string()),
            aec: true,
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["available"], true);
        assert_eq!(json["connected"], true);
        assert_eq!(json["backend"], "pipewire");
        assert_eq!(json["codec"], "msbc");
        assert_eq!(json["aec"], true);

        let status = HfpStatus::unavailable();
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["available"], false);
        assert_eq!(json["connected"], false);
        assert!(json["backend"].is_null());
        assert!(json["codec"].is_null());
        assert_eq!(json["aec"], false);
    }

    #[test]
    fn call_state_event_serializes_like_frontend_expects() {
        let json = serde_json::to_value(HfpCallStateEvent { state: "ringing" }).unwrap();
        assert_eq!(json["state"], "ringing");
        let json = serde_json::to_value(HfpStatusChanged {
            connected: true,
            available: true,
            aec: true,
        })
        .unwrap();
        assert_eq!(json["connected"], true);
        assert_eq!(json["available"], true);
        assert_eq!(json["aec"], true);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn number_validation_accepts_the_dialable_set() {
        assert_eq!(validate_number("+15551234567").unwrap(), "+15551234567");
        assert_eq!(validate_number("5551234567").unwrap(), "5551234567");
        assert_eq!(validate_number("  5551234567  ").unwrap(), "5551234567");
        assert_eq!(validate_number("*67").unwrap(), "*67");
        assert_eq!(validate_number("5551234,1").unwrap(), "5551234,1");
        assert!(validate_number("").is_err());
        assert!(validate_number("   ").is_err());
        assert!(validate_number("555-1234").is_err());
        assert!(validate_number("(555) 1234").is_err());
        assert!(validate_number("555+1234").is_err());
        assert!(validate_number("x").is_err());
        assert!(validate_number(&"1".repeat(81)).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn call_state_derivation_prefers_ringing_and_ignores_disconnected() {
        use zbus::zvariant::OwnedObjectPath;
        let path = OwnedObjectPath::try_from("/org/pipewire/Telephony/ag1/call1").unwrap();
        let calls = |states: &[&str]| {
            states
                .iter()
                .map(|s| (path.clone(), s.to_string()))
                .collect::<Vec<_>>()
        };
        assert_eq!(derive_call_state(&calls(&[])), None);
        assert_eq!(
            derive_call_state(&calls(&["disconnected"])),
            None
        );
        assert_eq!(
            derive_call_state(&calls(&["incoming"])),
            Some(CallState::Ringing)
        );
        assert_eq!(
            derive_call_state(&calls(&["active", "waiting"])),
            Some(CallState::Ringing)
        );
        assert_eq!(
            derive_call_state(&calls(&["active"])),
            Some(CallState::Active)
        );
        assert_eq!(
            derive_call_state(&calls(&["dialing"])),
            Some(CallState::Dialing)
        );
        assert_eq!(
            derive_call_state(&calls(&["alerting"])),
            Some(CallState::Dialing)
        );
        assert_eq!(
            derive_call_state(&calls(&["dialing", "active"])),
            Some(CallState::Active)
        );
        assert_eq!(
            derive_call_state(&calls(&["dialing", "incoming"])),
            Some(CallState::Ringing)
        );
        assert_eq!(
            derive_call_state(&calls(&["held"])),
            Some(CallState::Active)
        );
        // An unknown future state fails open to active, never to
        // silence — a call object exists, so the call exists.
        assert_eq!(
            derive_call_state(&calls(&["mystery"])),
            Some(CallState::Active)
        );
    }
}
