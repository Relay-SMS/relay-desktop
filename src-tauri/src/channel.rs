//! The encrypted channel to the hub phone: TLS (TOFU-pinned) + WebSocket +
//! Ed25519 challenge/response auth, with heartbeat and reconnect.
//!
//! Wire contract: ARCHITECTURE.md ("Transport and encryption (Slice 1)").
//! The phone is the server (`wss://<host>:47831/sync`); this app is the
//! client. The TLS certificate is transport-only — device authentication
//! is the Ed25519 challenge/response below, a separate key system.
//!
//! Self-contained Relay code: the only thing shared with the hub phone is
//! the wire protocol spec.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::{SinkExt, StreamExt};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error as RustlsError, SignatureScheme};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::time::{interval, timeout};
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream, connect_async_tls_with_config, tungstenite::Message,
};

use crate::discovery;
use crate::keys::{self, DeviceIdentity};
use crate::known_hubs::{self, AddressKind};
use crate::sync::DeviceKind;

/// WebSocket path on the hub.
const SYNC_PATH: &str = "/sync";
/// How often the client sends `ping`.
const PING_INTERVAL: Duration = Duration::from_secs(30);
/// A `pong` not seen within this long after its `ping` means a dead channel.
const PONG_TIMEOUT: Duration = Duration::from_secs(10);
/// The hub closes sockets that have not completed auth within 10s; the
/// client gives up on the same budget.
const AUTH_TIMEOUT: Duration = Duration::from_secs(10);
/// Reconnect backoff steps (seconds), capped at the last value.
const BACKOFF_SECS: &[u64] = &[1, 2, 5, 10, 30];
/// A connect to a dead host must fail fast: without a timeout the TCP
/// SYN retransmits for ~2 minutes, and the loop would sit inside one
/// attempt while the phone is already back on the network at a new
/// address. 8s is far more than a LAN or home-tunnel connect needs —
/// and it is sized against FIRST_ATTEMPT_WAIT below: two candidates
/// failing back to back take at most ~16s, inside the 20s window
/// `connect()` waits for the first attempt to resolve, so a
/// two-candidate fallback still returns a real outcome (connected, or
/// failed with the addresses named) instead of "connecting". At 10s
/// the two attempts would exactly fill the window and race the wait.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// Consecutive failed rounds before the loop re-runs mDNS discovery
/// to find the hub at a new address (its IP can change while it is
/// away, and retrying the remembered address then fails forever) or
/// with a changed tunnel state. Two rounds: the first round already
/// tried every known address, so a second all-failed round means the
/// addresses themselves are stale, not one flaky attempt.
const REDISCOVERY_AFTER_FAILURES: usize = 2;
/// Failed attempts between re-discovery scans after the first one —
/// the scan itself browses for seconds, so it must not run on every
/// failure.
const REDISCOVERY_EVERY_FAILURES: usize = 3;
/// How long a re-discovery scan browses.
const REDISCOVERY_SCAN_SECS: u64 = 5;
/// How long `connect_to_phone` waits for the first attempt to resolve
/// before returning the current status.
const FIRST_ATTEMPT_WAIT: Duration = Duration::from_secs(20);
/// How often the session loop checks for a missed pong.
const PONG_CHECK_INTERVAL: Duration = Duration::from_secs(1);
/// Outbound queue depth for frontend→hub frames (sync requests, sends,
/// actions). The frontend issues them rarely and one at a time; 64 is
/// far more than any burst needs.
const OUTBOUND_CAPACITY: usize = 64;

/// Message types the sync engine speaks (Slices 2–5). Rust does no sync
/// parsing — these are forwarded verbatim to the frontend as one
/// `sync-message` Tauri event, and the TypeScript engine in
/// `src/lib/sync.ts` owns the state machine.
const SYNC_MESSAGE_TYPES: &[&str] = &[
    "sync_started",
    "sync_complete",
    "sync_error",
    "conversations",
    "messages_batch",
    "message_new",
    "message_updated",
    // E2E edit/delete: a message deleted on the hub (for me or for
    // everyone) — without this the forwarder silently drops the
    // frame and the deleted message lingers on this desktop.
    "message_deleted",
    "conversation_updated",
    "conversation_deleted",
    "hub_status",
    // Slice 3: send acks + action acks (same verbatim forwarding).
    "message_sent",
    "message_failed",
    "action_result",
    // Phase 2: the schedule ack + the cancel ack (failures reuse
    // `message_failed`).
    "message_scheduled",
    "schedule_cancelled",
    // Round 71, item 19 — phone-originated scheduled messages: the
    // phone's full pending set, sent on (re)connect so a linked
    // device learns the schedules the phone itself created. Without
    // this the forwarder silently drops the frame and the desktop's
    // Scheduled view never shows phone schedules. The frontend
    // engine already handles the frame.
    "scheduled_messages",
    // Round 72, item 1 — the live scheduled updates: the phone
    // pushes one new schedule (`scheduled_message_new`) or one
    // live cancel (`scheduled_message_cancelled`) while the desktop
    // is already connected, so the Scheduled view updates at once
    // instead of waiting for the next snapshot. Same allowlist rule
    // as the snapshot above — without these the forwarder drops
    // them and the live merge never runs.
    "scheduled_message_new",
    "scheduled_message_cancelled",
    // Round 72 — background sync: the hub's `set_chat_background`
    // frame (a background set on another linked device, or the
    // hub's own current backgrounds on (re)connect). Without this
    // the forwarder silently drops the frame and the desktop never
    // learns a phone-side background. The frontend engine already
    // handles the frame.
    "set_chat_background",
    // Slice 4: attachment download + upload acks. These five are every
    // server→client type §4 defines — the other three §4 types
    // (`attachment_request`, `attachment_upload_start`,
    // `attachment_upload_chunk`) travel client→server, and the extended
    // send reuses the Slice 3 `message_sent` / `message_failed` acks
    // (`message_failed` gains the `upload_expired` code).
    "attachment_chunk",
    "attachment_error",
    "attachment_upload_ready",
    "attachment_upload_done",
    "attachment_upload_error",
    // Slice 5: the contact snapshot, live deltas, and the
    // contacts-unavailable signal (message sync proceeds regardless).
    "contacts",
    "contact_updated",
    "contact_deleted",
    "contacts_error",
    // New group: the phone's answer to `create_conversation` — the
    // created (or existing) conversation. Without this the frame is
    // silently dropped and the dialog hangs forever (the frontend
    // has the case; Rust never forwarded it).
    "conversation_created",
    // Live audio calling: the phone's call frames — `incoming_call`
    // (a call arrived, with the number), `call_state` (active /
    // ended), `dial_result` (the phone's answer to `dial_request`).
    // Without these the frames are silently dropped and the call UI
    // never moves (the frontend has the cases; Rust never forwarded
    // them).
    "incoming_call",
    "call_state",
    "dial_result",
    // Category mutes (phone is the source of truth): `category_mutes`
    // is the phone's full muted set, sent on connect and on every
    // change — without it the desktop never learns a phone-side mute.
    // `set_category_muted` travels desktop→phone (the Settings
    // toggle's write-through, sent by the `set_category_muted`
    // command in lib.rs, not through this list) and is listed here
    // only so the pair stays together; the forwarder only ever sees
    // server→client frames, so it is inert here.
    "category_mutes",
    "set_category_muted",
    // Round 57 — maps provider sync (last-write-wins, first sync
    // phone-wins): `maps_provider` is the phone's choice + write
    // marker, sent on connect and on every change — without it the
    // desktop never learns a phone-side pick. `set_maps_provider`
    // travels desktop→phone (the Settings pick's write-through,
    // sent by the `set_maps_provider` command in lib.rs, not
    // through this list) and stays out of it, like the other
    // client→server frames: the forwarder only ever sees
    // server→client frames.
    "maps_provider",
    // Round 36, notes phase 2: every server→client note type. A
    // missing type is SILENTLY DROPPED (no log, no error) — the
    // single most likely phase-2 integration bug, so the list is
    // the contract: snapshot (`notes`, `note_messages_batch`),
    // live pushes (`note_new`, `note_updated`, `note_deleted`,
    // `note_message_new`, `note_message_deleted`,
    // `note_message_updated`), and the request answers
    // (`note_created`, `note_message_saved`, `note_message_failed`).
    // The client→server frames (`create_note`,
    // `save_note_message`, `edit_note_message`, `rename_note`,
    // `delete_note`, `delete_note_message`, `set_note_pin`,
    // `set_note_archived`, `note_messages_request`) travel
    // desktop→phone through the lib.rs commands, not this list.
    "notes",
    "note_messages_batch",
    "note_new",
    "note_updated",
    "note_deleted",
    "note_message_new",
    "note_message_deleted",
    "note_message_updated",
    "note_created",
    "note_message_saved",
    "note_message_failed",
    // Round 42: E2E safety numbers + in-thread notices — the
    // phone's full sets, sent after `sync_complete` and on every
    // change. A missing type is SILENTLY DROPPED: the frontend has
    // the cases, but Rust never forwards the frames. The
    // client→server commands (`set_e2e_verified`,
    // `retry_e2e_probe`) travel desktop→phone through the lib.rs
    // commands, not this list, and are listed here only so the pair
    // stays together (inert, like `set_category_muted` above).
    "e2e_safety_numbers",
    "e2e_notices",
    "set_e2e_verified",
    "retry_e2e_probe",
    // Round 66 — typing indicators: the peer-typing frame, hub
    // → desktop only. Without this the desktop never learns a
    // peer is typing — the forwarder silently drops the frame
    // (no log, no error) and the list dots / thread bubble never
    // render. The frontend engine already handles the frame.
    "typing",
    // Round 69, item 3(b) — contact presence: the peer-viewing
    // frame, hub → desktop only, mirroring `typing` exactly
    // (same fields, same `t` semantics). Without this the
    // desktop never learns a peer is viewing the thread — the
    // forwarder silently drops the frame and the header keeps the
    // phone number. THE PHONE DOES NOT SEND THIS FRAME YET: the
    // hub needs a `PresenceSyncForwarder` (a copy of
    // `TypingSyncForwarder`, fed by the presence receive path)
    // before any `presence` frame exists to forward. The frontend
    // engine already handles the frame.
    "presence",
    // Round 71, item 7 — presence backfill: the phone's full
    // per-conversation last-seen set, sent on (re)connect so a
    // linked device that missed live `presence` frames learns the
    // current values. Without this the forwarder silently drops
    // the frame and the desktop keeps its stale in-memory map.
    // The frontend engine already handles the frame.
    "presence_snapshot",
    // Round 67 item 14 — custom category sync: the phone's full
    // custom-category state, hub → desktop only. Without this
    // the desktop never learns the phone's custom tabs — the
    // forwarder silently drops the frame (no log, no error) and
    // the tabs never render. The frontend engine already handles
    // the frame.
    "custom_categories",
    // GAP 12-desktop — the phone's Encryption-settings snapshot,
    // sent after every sync and on any toggle change. This entry
    // was MISSING from the round-73 parity work even though the
    // frontend engine already handled the frame: the forwarder
    // silently dropped it, so in production the desktop most
    // likely NEVER received the phone's encryption toggles on
    // (re)connect. Same one-line class of bug as the display
    // settings below — a type the engine handles must be listed
    // here or Rust never forwards it.
    "encryption_settings",
    // Round 73 follow-up — the phone's Display-settings snapshot
    // (`display_settings`, sent after every sync and on any
    // display change) — the hub → desktop half of display-settings
    // sync. Without this the forwarder silently drops the frame
    // and the desktop never learns a phone-side display change.
    // The frontend engine already handles the frame.
    "display_settings",
    // Round 74 — the phone's own profile (`own_profile`, sent
    // after every sync and on any profile change) and every peer
    // profile it holds (`peer_profiles`, same cadence) — the
    // hub → desktop half of profile sync. Without these the
    // forwarder silently drops the frames and the desktop never
    // learns the phone's profile or a peer's pushed profile.
    // The frontend engine already handles both frames.
    "own_profile",
    "peer_profiles",
    // Round B — sticker pack sync: the phone's pack snapshot plus
    // the pack-file chunk/error answers. Without these the
    // forwarder silently drops the frames and synced packs never
    // reach the picker. The client→server
    // `sticker_pack_file_request` travels through the lib.rs
    // command, not this list.
    "sticker_packs",
    "sticker_pack_file_chunk",
    "sticker_pack_file_error",
];

/// The live WebSocket to the hub (TLS stream over TCP).
type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Connection state, serialized exactly as the frontend expects
/// ("disconnected" | "connecting" | "connected" | "failed").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionState {
    Disconnected,
    Connecting,
    Connected,
    Failed,
}

/// The status object returned by the commands and emitted as the
/// `connection-state` event payload on every change.
///
/// `via` records which address won the connect ("lan" | "tunnel") —
/// INTERNAL ONLY, for logs and diagnostics. The UI never renders it:
/// the status just says Connected.
#[derive(Debug, Clone, Serialize)]
pub struct ConnectionStatus {
    pub state: ConnectionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<AddressKind>,
}

impl ConnectionStatus {
    fn disconnected() -> Self {
        Self {
            state: ConnectionState::Disconnected,
            hub_name: None,
            hub_id: None,
            error: None,
            via: None,
        }
    }

    fn connecting() -> Self {
        Self {
            state: ConnectionState::Connecting,
            hub_name: None,
            hub_id: None,
            error: None,
            via: None,
        }
    }

    fn connected(hub_id: String, hub_name: String, via: Option<AddressKind>) -> Self {
        Self {
            state: ConnectionState::Connected,
            hub_name: Some(hub_name),
            hub_id: Some(hub_id),
            error: None,
            via,
        }
    }

    fn failed(error: String) -> Self {
        Self {
            state: ConnectionState::Failed,
            hub_name: None,
            hub_id: None,
            error: Some(error),
            via: None,
        }
    }
}

/// Install the process-default rustls crypto provider (ring), once.
/// `ClientConfig::builder()` needs one; calling this again later is a
/// harmless no-op. Runs at startup and again before the first connect.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// rustls verifier implementing trust-on-first-use fingerprint pinning.
///
/// The hub uses a self-signed certificate; there is no CA to check
/// against. Instead the SHA-256 fingerprint of the certificate is pinned
/// on first connect and stored next to the device key. A later mismatch
/// is a hard refusal. Hostname checking is deliberately skipped: the
/// fingerprint IS the identity check. There is no unencrypted fallback.
///
/// The pin is per hub, keyed by the expected hub id (from the mDNS TXT
/// record / the stored link): with two hubs on one network a single pin
/// would deadlock pairing — the first hub's handshake pins its cert and
/// the second hub then hard-fails TLS. A mismatch fails only that hub.
#[derive(Debug)]
struct TofuVerifier {
    /// Fingerprint pinned on an earlier connect to this hub, if any.
    pinned: Option<[u8; 32]>,
    /// Where a newly pinned fingerprint is stored.
    data_dir: PathBuf,
    /// The hub this verifier is for (its pin file's key).
    hub_id: String,
    /// Crypto provider used for handshake signature verification.
    provider: Arc<CryptoProvider>,
}

impl TofuVerifier {
    fn new(data_dir: PathBuf, hub_id: String, provider: Arc<CryptoProvider>) -> Self {
        let pinned = keys::load_pinned_fingerprint(&data_dir, &hub_id);
        Self {
            pinned,
            data_dir,
            hub_id,
            provider,
        }
    }
}

impl ServerCertVerifier for TofuVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let fingerprint: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        match self.pinned {
            None => {
                // First connect to this hub: pin and persist (per-hub —
                // another hub's pin never applies here). A persistence
                // failure must not silently leave us unpinned, so fail
                // the handshake rather than continuing without a pin.
                keys::store_pinned_fingerprint(&self.data_dir, &self.hub_id, &fingerprint)
                    .map_err(RustlsError::General)?;
                Ok(ServerCertVerified::assertion())
            }
            Some(pinned) if pinned == fingerprint => Ok(ServerCertVerified::assertion()),
            Some(_) => Err(RustlsError::General(
                "hub TLS certificate fingerprint does not match the pinned fingerprint".to_string(),
            )),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// TLS client config for one connect attempt: TOFU verifier (pinned to
/// the expected hub), TLS 1.2 minimum (rustls default versions are 1.3
/// + 1.2), no client cert.
fn tls_config(data_dir: &Path, hub_id: &str) -> Result<ClientConfig, String> {
    install_crypto_provider();
    let provider = CryptoProvider::get_default()
        .cloned()
        .ok_or_else(|| "no TLS crypto provider available".to_string())?;
    let verifier = TofuVerifier::new(data_dir.to_path_buf(), hub_id.to_string(), provider);
    Ok(ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth())
}

/// `wss://host:port/sync`, bracketing IPv6 literals.
fn ws_url(host: &str, port: u16) -> String {
    if host.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("wss://[{host}]:{port}{SYNC_PATH}")
    } else {
        format!("wss://{host}:{port}{SYNC_PATH}")
    }
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Auth-failure error strings lead with the protocol reason code verbatim
/// so the frontend can match `unknown_device` (and friends) and show
/// friendly guidance without a second round-trip.
fn auth_failed_message(reason: &str) -> String {
    match reason {
        "unknown_device" => "unknown_device: this device isn't paired on the hub phone yet — scan the pairing QR first"
            .to_string(),
        "bad_signature" => {
            "bad_signature: the hub rejected this device's signature — re-pair from the hub phone"
                .to_string()
        }
        "revoked" => {
            "revoked: this device was removed from the hub phone — re-pair to link it again"
                .to_string()
        }
        "protocol" => "protocol: the hub rejected the connection for a protocol error".to_string(),
        other => format!("{other}: the hub refused authentication"),
    }
}

/// Human-readable form of a WebSocket/TLS connect failure, calling out a
/// fingerprint mismatch (the phone's certificate changed) distinctly.
fn describe_ws_error(error: &tokio_tungstenite::tungstenite::Error) -> String {
    use tokio_tungstenite::tungstenite::Error;
    match error {
        Error::Io(e) => {
            let text = e.to_string();
            if text.contains("fingerprint does not match") {
                "hub TLS certificate changed: its fingerprint does not match the pinned one — re-pair from the hub phone to trust the new certificate"
                    .to_string()
            } else {
                format!("cannot reach the hub: {text}")
            }
        }
        Error::Tls(e) => format!("TLS error: {e}"),
        Error::Http(response) => {
            format!("hub rejected the connection (HTTP {})", response.status())
        }
        other => format!("connection failed: {other}"),
    }
}

fn message_type(value: &serde_json::Value) -> Option<&str> {
    value.get("type").and_then(serde_json::Value::as_str)
}

async fn send_json(ws: &mut WsStream, value: &serde_json::Value) -> Result<(), String> {
    let text = serde_json::to_string(value).map_err(|e| format!("cannot encode message: {e}"))?;
    ws.send(Message::text(text))
        .await
        .map_err(|e| format!("cannot send to hub: {e}"))?;
    Ok(())
}

async fn answer_ping(ws: &mut WsStream, ping: &serde_json::Value) -> Result<(), String> {
    let t = ping
        .get("t")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let pong = serde_json::json!({ "type": "pong", "t": t });
    send_json(ws, &pong).await
}

/// Read the next JSON text message. WS-level pings are answered here;
/// anything else that is not a JSON text message ends the read with an
/// error (a close or a dropped socket is a dead channel).
async fn next_json(ws: &mut WsStream) -> Result<serde_json::Value, String> {
    loop {
        match ws.next().await {
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str(text.as_str())
                    .map_err(|e| format!("protocol: hub sent invalid JSON: {e}"));
            }
            Some(Ok(Message::Binary(_))) => {
                return Err("protocol: hub sent a binary message".to_string());
            }
            Some(Ok(Message::Ping(payload))) => {
                ws.send(Message::Pong(payload))
                    .await
                    .map_err(|e| format!("connection to hub lost: {e}"))?;
            }
            Some(Ok(Message::Close(_))) => {
                return Err("hub closed the connection".to_string());
            }
            Some(Ok(_)) => {}
            Some(Err(e)) => return Err(format!("connection to hub lost: {e}")),
            None => return Err("connection to hub lost".to_string()),
        }
    }
}

/// Run hello -> challenge -> auth -> auth_ok over an open socket.
/// Returns (hub_id, hub_name) on success.
async fn authenticate(
    ws: &mut WsStream,
    identity: &DeviceIdentity,
) -> Result<(String, String), String> {
    let hello = serde_json::json!({
        "type": "hello",
        "protocol": 1,
        "device_id": identity.device_id,
        "kind": DeviceKind::Desktop.as_str(),
        "name": identity.display_name,
    });
    send_json(ws, &hello).await?;

    // Expect `challenge` next (a stray `ping` is answered, not fatal).
    let challenge_b64 = loop {
        let value = next_json(ws).await?;
        match message_type(&value) {
            Some("challenge") => {
                break value
                    .get("challenge")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| "protocol: challenge message has no challenge".to_string())?
                    .to_string();
            }
            Some("ping") => {
                answer_ping(ws, &value).await?;
            }
            Some("error") => {
                return Err(format!(
                    "hub error during auth: {}",
                    value
                        .get("message")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("unknown error")
                ));
            }
            other => {
                return Err(format!(
                    "protocol: expected a challenge, got {}",
                    other.unwrap_or("a message with no type")
                ));
            }
        }
    };

    let challenge = URL_SAFE_NO_PAD
        .decode(challenge_b64.as_bytes())
        .map_err(|_| "protocol: challenge is not valid base64url".to_string())?;
    if challenge.len() != 32 {
        return Err("protocol: challenge is not 32 bytes".to_string());
    }
    // The signature covers the RAW challenge bytes, not the base64 text.
    let signature = URL_SAFE_NO_PAD.encode(identity.sign(&challenge));
    let auth = serde_json::json!({
        "type": "auth",
        "device_id": identity.device_id,
        "signature": signature,
    });
    send_json(ws, &auth).await?;

    loop {
        let value = next_json(ws).await?;
        match message_type(&value) {
            Some("auth_ok") => {
                let hub_id = value
                    .get("hub_id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let hub_name = value
                    .get("hub_name")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("SMS Relay")
                    .to_string();
                return Ok((hub_id, hub_name));
            }
            Some("auth_failed") => {
                let reason = value
                    .get("reason")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("protocol");
                return Err(auth_failed_message(reason));
            }
            Some("ping") => {
                answer_ping(ws, &value).await?;
            }
            Some("error") => {
                return Err(format!(
                    "hub error during auth: {}",
                    value
                        .get("message")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("unknown error")
                ));
            }
            other => {
                return Err(format!(
                    "protocol: expected auth_ok, got {}",
                    other.unwrap_or("a message with no type")
                ));
            }
        }
    }
}

/// One connect + auth attempt. On success returns the live stream and the
/// hub's identity; on failure returns a human-readable error string.
/// `hub_id` is the expected hub (from discovery / the stored link) —
/// the TLS pin is keyed by it, so a mismatch fails only this hub.
async fn attempt_connect(
    host: &str,
    port: u16,
    identity: &DeviceIdentity,
    data_dir: &Path,
    hub_id: &str,
) -> Result<(WsStream, String, String), String> {
    let url = ws_url(host, port);
    let config = tls_config(data_dir, hub_id)?;
    // Bounded: a dead host must fail here in seconds, not after the
    // OS TCP timeout (~2 min) — the retry loop needs the failure
    // promptly so it can reach re-discovery.
    let connect = connect_async_tls_with_config(
        url.as_str(),
        None,
        false,
        Some(Connector::Rustls(Arc::new(config))),
    );
    let (mut ws, _response) = match timeout(CONNECT_TIMEOUT, connect).await {
        Ok(result) => result.map_err(|e| describe_ws_error(&e))?,
        Err(_) => {
            return Err(format!(
                "cannot reach the hub at {host}:{port}: connection timed out after {}s",
                CONNECT_TIMEOUT.as_secs()
            ));
        }
    };

    // Auth phase inside the 10s budget (the hub closes unauthenticated
    // sockets after 10s).
    match timeout(AUTH_TIMEOUT, authenticate(&mut ws, identity)).await {
        Ok(result) => result.map(|(hub_id, hub_name)| (ws, hub_id, hub_name)),
        Err(_) => {
            let _ = ws.close(None).await;
            Err("auth timed out: the hub did not answer within 10s".to_string())
        }
    }
}

/// Walk a target's candidates in order, one at a time (never a race —
/// see `HubTarget`). The first candidate that completes TCP+TLS+auth
/// wins; its kind and address come back with the stream so the caller
/// can record the win. A terminal refusal (auth/protocol/TLS-pin)
/// stops the walk at once — another address for the same phone would
/// refuse identically. Otherwise every candidate is tried, and a
/// total failure builds the error naming each address + kind +
/// outcome. The status stays `connecting` for the whole walk: the
/// caller reports the round's outcome only once it resolves.
async fn try_candidates(
    target: &HubTarget,
    identity: &DeviceIdentity,
    data_dir: &Path,
) -> Result<(WsStream, String, String, AddressKind, String), String> {
    let mut failures: Vec<FailedAttempt> = Vec::new();
    for (address, kind) in &target.candidates {
        eprintln!("dialing {address} ({})", kind.label());
        match attempt_connect(address, target.port, identity, data_dir, &target.hub_id).await {
            Ok((ws, hub_id, hub_name)) => {
                eprintln!("connected via {} to {address}", kind.label());
                return Ok((ws, hub_id, hub_name, *kind, address.clone()));
            }
            Err(error) => {
                if is_terminal_refusal(&error) {
                    return Err(error);
                }
                failures.push(FailedAttempt {
                    address: address.clone(),
                    kind: *kind,
                    error,
                });
            }
        }
    }
    if failures.is_empty() {
        // No candidates at all — `connect` refuses this before
        // starting a task, so this is unreachable in practice.
        return Err("no address to connect to".to_string());
    }
    Err(all_candidates_failed_error(&failures))
}

/// Why an authenticated session ended.
enum SessionEnd {
    /// Socket dropped or pong missed: reconnect with backoff.
    Dropped(String),
    /// Hub sent `revoked`: stop reconnecting entirely.
    Revoked,
}

/// Run an authenticated session: heartbeat + inbound messages until the
/// socket drops, the pong times out, or the hub revokes us.
///
/// `outbound_rx` carries JSON the frontend asked to send (sync requests,
/// sends, actions); whatever arrives is written to the socket. `app`
/// emits the `sync-message` event for every inbound sync type — Rust
/// forwards the raw JSON verbatim and never parses sync payloads.
async fn run_session(
    ws: &mut WsStream,
    mut outbound_rx: mpsc::Receiver<String>,
    app: AppHandle,
) -> SessionEnd {
    let mut ping_timer = interval(PING_INTERVAL);
    // The first tick fires immediately; skip it so the first ping goes
    // out after a full interval.
    ping_timer.tick().await;
    let mut pong_check = interval(PONG_CHECK_INTERVAL);
    let mut pending_ping: Option<(u64, Instant)> = None;

    loop {
        tokio::select! {
            _ = ping_timer.tick() => {
                let t = unix_millis();
                let ping = serde_json::json!({ "type": "ping", "t": t });
                if send_json(ws, &ping).await.is_err() {
                    return SessionEnd::Dropped("connection to hub lost".to_string());
                }
                pending_ping = Some((t, Instant::now()));
            }
            _ = pong_check.tick() => {
                if let Some((_, sent)) = pending_ping {
                    if sent.elapsed() > PONG_TIMEOUT {
                        return SessionEnd::Dropped(
                            "hub stopped answering pings".to_string(),
                        );
                    }
                }
            }
            // Outbound sync traffic: whatever the frontend enqueued goes
            // straight to the socket. If the send fails the channel is
            // dead, same as any other write failure.
            Some(json) = outbound_rx.recv() => {
                if ws.send(Message::text(json)).await.is_err() {
                    return SessionEnd::Dropped("connection to hub lost".to_string());
                }
            }
            msg = ws.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(value) =
                            serde_json::from_str::<serde_json::Value>(text.as_str())
                        {
                            match message_type(&value) {
                                Some("pong") => {
                                    pending_ping = None;
                                }
                                Some("ping") => {
                                    if answer_ping(ws, &value).await.is_err() {
                                        return SessionEnd::Dropped(
                                            "connection to hub lost".to_string(),
                                        );
                                    }
                                }
                                Some("revoked") => return SessionEnd::Revoked,
                                Some("error") => {
                                    // A hub-side error note; the channel stays up.
                                    eprintln!(
                                        "hub error: {}",
                                        value
                                            .get("message")
                                            .and_then(serde_json::Value::as_str)
                                            .unwrap_or("unknown error")
                                    );
                                    // Forwarded too: the frontend fails an
                                    // in-flight create on it (an older phone
                                    // answers `create_conversation` with
                                    // "unknown message type" — without this
                                    // the dialog hangs in silence).
                                    let _ = app.emit("sync-message", &value);
                                }
                                // Sync traffic (Slice 2): forward the raw
                                // JSON to the frontend engine verbatim.
                                // `sync_error` is a sync type, not the
                                // generic `error` above — the engine
                                // shows it in the sync dialog.
                                Some(t) if SYNC_MESSAGE_TYPES.contains(&t) => {
                                    let _ = app.emit("sync-message", &value);
                                }
                                // Unknown future message type: ignore.
                                _ => {}
                            }
                        }
                        // Invalid JSON mid-session: ignore, channel stays up.
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws.send(Message::Pong(payload)).await.is_err() {
                            return SessionEnd::Dropped("connection to hub lost".to_string());
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        return SessionEnd::Dropped("hub closed the connection".to_string());
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        return SessionEnd::Dropped(format!("connection to hub lost: {e}"));
                    }
                }
            }
        }
    }
}

/// Target hub for (re)connects: an ORDERED list of dial candidates
/// (address + kind), tried one at a time, in order. The hub id rides
/// along: the TLS pin is keyed by it, and two hubs sharing one address
/// (a DHCP reassignment) are different targets, never the same.
///
/// Candidates are walked SEQUENTIALLY, never raced: racing two
/// addresses would open two sockets from one device id, and the phone
/// would run two sessions (and two sync engines) for the same desktop.
/// One device, one session — the whole stack assumes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HubTarget {
    port: u16,
    hub_id: String,
    candidates: Vec<(String, AddressKind)>,
}

impl HubTarget {
    /// Ordered candidates from fresh discovery info: the TXT record
    /// is the CURRENT truth. If a tunnel address is advertised, it
    /// goes first (the LAN path is broken while the tunnel is up) with
    /// the LAN host as fallback; if none is advertised, LAN only — a
    /// stored tunnel address is never tried when the phone says its
    /// tunnel is down (it would just burn the timeout budget on every
    /// connect). An empty `host` means "no LAN address known" (a
    /// remote dial from the last-known store, or a manual address):
    /// the tunnel candidate stands alone. A tunnel address equal to
    /// the LAN host is dialed once, as a tunnel candidate.
    pub fn from_discovery(
        host: String,
        port: u16,
        hub_id: String,
        tunnel_ip: Option<String>,
    ) -> Self {
        let mut candidates: Vec<(String, AddressKind)> = Vec::new();
        if let Some(tip) = tunnel_ip.filter(|tip| !tip.is_empty()) {
            candidates.push((tip, AddressKind::Tunnel));
        }
        if !host.is_empty() && !candidates.iter().any(|(addr, _)| addr == &host) {
            candidates.push((host, AddressKind::Lan));
        }
        Self {
            port,
            hub_id,
            candidates,
        }
    }

    /// True when there is nothing to dial (no LAN host and no tunnel
    /// address) — the caller refuses before starting a task.
    pub fn is_empty(&self) -> bool {
        self.candidates.is_empty()
    }
}

/// One failed candidate attempt, for the all-candidates-failed error.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FailedAttempt {
    address: String,
    kind: AddressKind,
    error: String,
}

/// Short outcome for one failed attempt ("timed out", "connection
/// refused", …) — the combined error names the address, the kind,
/// and the outcome, without repeating the full per-attempt text.
fn attempt_outcome(error: &str) -> String {
    if error.contains("timed out") {
        "timed out".to_string()
    } else if error.contains("Connection refused") {
        "connection refused".to_string()
    } else if let Some(rest) = error.strip_prefix("cannot reach the hub: ") {
        rest.to_string()
    } else {
        error.to_string()
    }
}

/// Auth/protocol refusals prove the phone ANSWERED and the problem is
/// pairing or protocol, not the address — another candidate for the
/// same phone would fail identically, so the walk stops here and the
/// refusal surfaces verbatim (the frontend classifies
/// `unknown_device` for the pairing guidance; wrapping it in the
/// combined error would hide it). A TLS fingerprint mismatch is the
/// same shape: the phone presents the same certificate on every
/// interface, so every candidate would refuse identically.
fn is_terminal_refusal(error: &str) -> bool {
    [
        "unknown_device:",
        "bad_signature:",
        "revoked:",
        "protocol:",
        "hub error during auth:",
        "hub TLS certificate changed:",
    ]
    .iter()
    .any(|prefix| error.starts_with(*prefix))
}

/// The error when EVERY candidate failed: each attempted address, its
/// kind, and its outcome — replacing the generic "can't reach hub".
/// When a tunnel candidate failed, the router check and the per-app
/// exclusion workaround ride along (failure-only, never standing UI).
fn all_candidates_failed_error(attempts: &[FailedAttempt]) -> String {
    let parts: Vec<String> = attempts
        .iter()
        .map(|attempt| {
            format!(
                "{} ({}, {})",
                attempt.address,
                attempt.kind.label(),
                attempt_outcome(&attempt.error)
            )
        })
        .collect();
    let mut message = format!("couldn't reach the phone at {}", parts.join(" or "));
    if let Some(tunnel) = attempts
        .iter()
        .find(|attempt| attempt.kind == AddressKind::Tunnel)
    {
        message.push_str(&format!(
            ". If the phone's VPN is on, check the router forwards between the LAN and the tunnel (from this computer: ping {}) — or exclude Relay from the tunnel in the VPN app as a workaround",
            tunnel.address
        ));
    }
    message
}

struct Inner {
    status: ConnectionStatus,
    /// Known hub: auto-reconnect only runs while this is set.
    hub: Option<HubTarget>,
    /// The hub id from the last successful auth on this target (the
    /// stable id in the mDNS TXT record — the address is not stable).
    /// Re-discovery matches a phone found at a new address against
    /// it. Cleared when the hub id changes, on disconnect, and on
    /// revocation, so a stale id can never steer a different hub's
    /// reconnect.
    hub_id: Option<String>,
    /// The running connect/session task, if any.
    task: Option<tokio::task::JoinHandle<()>>,
    /// Outbound queue for the live session, if any. Set when a session
    /// starts, cleared when it ends — `None` means "not connected".
    outbound: Option<mpsc::Sender<String>>,
}

/// Owns the channel to the hub phone: connection state, the background
/// connect/session task, and the `connection-state` event.
///
/// Kept in Tauri managed state as `Arc<ChannelManager>` (see `lib.rs`
/// `setup`); the background task holds a clone so it can publish status
/// changes.
pub struct ChannelManager {
    app: AppHandle,
    inner: Mutex<Inner>,
    /// Broadcasts every status change; `connect` waits on it for the
    /// first attempt to resolve.
    status_tx: watch::Sender<ConnectionStatus>,
}

impl ChannelManager {
    pub fn new(app: AppHandle) -> Self {
        let initial = ConnectionStatus::disconnected();
        let (status_tx, _rx) = watch::channel(initial.clone());
        Self {
            app,
            inner: Mutex::new(Inner {
                status: initial,
                hub: None,
                hub_id: None,
                task: None,
                outbound: None,
            }),
            status_tx,
        }
    }

    /// Current status (what `get_connection_status` returns).
    pub fn status(&self) -> ConnectionStatus {
        self.lock_inner().status.clone()
    }

    /// Connect to a hub: TLS + auth, then keep the session alive with
    /// reconnects until `disconnect` or revocation.
    ///
    /// The target carries the ordered candidate list (built by the
    /// caller from fresh discovery info or the last-known store) and
    /// the expected hub id — the TLS pin is keyed by it, so a mismatch
    /// fails only this hub and the caller can try another. An empty id
    /// (an old phone whose mDNS record carries none, or a manual
    /// address typed with no hub known yet) falls back to the legacy
    /// single pin file.
    ///
    /// Returns the status the first attempt resolves to (connected, or
    /// failed with the reason). The background task keeps retrying after
    /// that; later outcomes arrive via the `connection-state` event.
    pub async fn connect(self: &Arc<Self>, target: HubTarget) -> ConnectionStatus {
        // Nothing to dial (no LAN host and no tunnel address): refuse
        // before starting a task — a task with no candidates could
        // never connect, and would only spin the retry loop.
        if target.is_empty() {
            let status = ConnectionStatus::failed(
                "no address to connect to — find your phone first, or enter an address".to_string(),
            );
            self.set_status(status.clone());
            return status;
        }

        // Already on this hub? Report the live status. The comparison
        // is on the hub id — the addresses change (DHCP, tunnel up /
        // down), the id does not. An empty id never matches: a manual
        // address with no hub known yet is not "already" anything.
        {
            let inner = self.lock_inner();
            if !target.hub_id.is_empty()
                && inner.hub.as_ref().map(|hub| hub.hub_id.as_str()) == Some(target.hub_id.as_str())
                && matches!(
                    inner.status.state,
                    ConnectionState::Connected | ConnectionState::Connecting
                )
            {
                return inner.status.clone();
            }
        }

        // Switching hubs (or reconnecting after a failure): stop the old
        // task first.
        self.stop_task();

        let data_dir = match self.app_data_dir() {
            Ok(dir) => dir,
            Err(error) => {
                let status = ConnectionStatus::failed(error);
                self.set_status(status.clone());
                return status;
            }
        };
        let identity = match keys::load_or_create_identity(&data_dir) {
            Ok(identity) => identity,
            Err(error) => {
                let status = ConnectionStatus::failed(error);
                self.set_status(status.clone());
                return status;
            }
        };

        {
            let mut inner = self.lock_inner();
            // A new hub is a new hub until auth says otherwise — the
            // old hub's id must never steer re-discovery for this
            // target. Reconnecting to the SAME hub id keeps it, even
            // when the candidate list changed (the tunnel came up, or
            // the phone moved): the phone may have moved since the
            // last session, and re-discovery is exactly how the loop
            // finds it again.
            let same_hub = !target.hub_id.is_empty()
                && inner.hub.as_ref().map(|hub| hub.hub_id.as_str())
                    == Some(target.hub_id.as_str());
            if !same_hub {
                inner.hub_id = None;
            }
            inner.hub = Some(target.clone());
        }
        self.set_status(ConnectionStatus::connecting());

        let mut status_rx = self.status_tx.subscribe();
        let manager = Arc::clone(self);
        let task = tokio::spawn(async move {
            manager.run_loop(target, identity, data_dir).await;
        });
        self.lock_inner().task = Some(task);

        // Wait for the first attempt to resolve (connected / failed) so
        // the command returns the real outcome instead of "connecting".
        let _ = timeout(
            FIRST_ATTEMPT_WAIT,
            status_rx.wait_for(|s| s.state != ConnectionState::Connecting),
        )
        .await;
        self.status()
    }

    /// Close the channel and stop reconnecting.
    pub fn disconnect(&self) {
        self.stop_task();
        {
            let mut inner = self.lock_inner();
            inner.hub = None;
            inner.hub_id = None;
        }
        self.set_status(ConnectionStatus::disconnected());
    }

    /// Forget a hub: close the channel and stop reconnecting (like
    /// `disconnect`), and delete that hub's pinned TLS fingerprint, so
    /// a later pairing re-trusts it from scratch. Only that hub's pin
    /// goes — other hubs' pins survive. The frontend wipes the cached
    /// messages itself after this returns.
    pub fn forget(&self, hub_id: &str) -> Result<(), String> {
        self.disconnect();
        let data_dir = self.app_data_dir()?;
        keys::delete_pinned_fingerprint(&data_dir, hub_id)
    }

    /// Enqueue one JSON message (a sync request) for the live session.
    /// Errors with "not connected" when no session is live — the
    /// frontend turns that into a retry once reconnected. The sender is
    /// cloned out of the lock before awaiting, so no lock is held across
    /// the send.
    pub async fn send_sync_message(&self, json: String) -> Result<(), String> {
        let sender = self.lock_inner().outbound.clone();
        match sender {
            Some(sender) => sender
                .send(json)
                .await
                .map_err(|_| "not connected".to_string()),
            None => Err("not connected".to_string()),
        }
    }

    fn app_data_dir(&self) -> Result<PathBuf, String> {
        self.app
            .path()
            .app_data_dir()
            .map_err(|e| format!("cannot find app data dir: {e}"))
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Record a new status, notify waiters, and emit `connection-state`.
    /// Called on EVERY state change.
    fn set_status(&self, status: ConnectionStatus) {
        self.lock_inner().status = status.clone();
        let _ = self.status_tx.send(status.clone());
        let _ = self.app.emit("connection-state", status);
    }

    /// Abort the background task, if any, without touching status/hub.
    fn stop_task(&self) {
        if let Some(task) = self.lock_inner().task.take() {
            task.abort();
        }
    }

    /// Background task: connect, run the session, reconnect with backoff.
    /// Runs until the hub is forgotten (disconnect), the device is
    /// revoked, or the task is aborted.
    ///
    /// The hub's address can change while it is away (a new IP from
    /// the router), so retrying the remembered address alone would
    /// fail forever: once failures pile up, the loop re-runs mDNS
    /// discovery and switches to the same hub — matched by its stable
    /// id — at its new address (see `rediscover`).
    async fn run_loop(
        self: Arc<Self>,
        mut target: HubTarget,
        identity: DeviceIdentity,
        data_dir: PathBuf,
    ) {
        let mut backoff_idx = 0usize;
        let mut consecutive_failures = 0usize;
        let mut next_rediscovery_at = REDISCOVERY_AFTER_FAILURES;
        loop {
            // Stop if the hub was forgotten while we were working.
            if self.lock_inner().hub.as_ref() != Some(&target) {
                return;
            }
            if self.status().state != ConnectionState::Connecting {
                self.set_status(ConnectionStatus::connecting());
            }

            match try_candidates(&target, &identity, &data_dir).await {
                Ok((mut ws, hub_id, hub_name, kind, address)) => {
                    backoff_idx = 0;
                    consecutive_failures = 0;
                    next_rediscovery_at = REDISCOVERY_AFTER_FAILURES;
                    // Remember the hub id: re-discovery matches a
                    // phone found at a new address against it (the id
                    // is stable — the address is not).
                    self.lock_inner().hub_id = Some(hub_id.clone());
                    // Record the win in the last-known store (which
                    // address won, and the address itself) — a
                    // persistence failure must never break a live
                    // connect, so it is logged, never fatal.
                    if let Err(error) =
                        known_hubs::note_connected(&data_dir, &hub_id, &hub_name, kind, &address)
                    {
                        eprintln!("cannot record the connected hub: {error}");
                    }
                    // Open the outbound queue BEFORE announcing
                    // "connected": a sync request issued on the
                    // connection event must find a live session.
                    let (outbound_tx, outbound_rx) = mpsc::channel(OUTBOUND_CAPACITY);
                    self.lock_inner().outbound = Some(outbound_tx);
                    self.set_status(ConnectionStatus::connected(hub_id, hub_name, Some(kind)));
                    let end = run_session(&mut ws, outbound_rx, self.app.clone()).await;
                    // Session over: no more outbound traffic until the
                    // next connect.
                    self.lock_inner().outbound = None;
                    match end {
                        SessionEnd::Revoked => {
                            // Revoked: drop to disconnected and STOP
                            // reconnecting. The hub deleted our key; only
                            // a fresh pairing can link us again.
                            {
                                let mut inner = self.lock_inner();
                                inner.hub = None;
                                inner.hub_id = None;
                                inner.task = None;
                            }
                            let mut status = ConnectionStatus::disconnected();
                            status.error = Some(auth_failed_message("revoked"));
                            self.set_status(status);
                            return;
                        }
                        SessionEnd::Dropped(error) => {
                            self.set_status(ConnectionStatus::failed(error));
                            consecutive_failures =
                                consecutive_failures.saturating_add(1);
                        }
                    }
                }
                Err(error) => {
                    self.set_status(ConnectionStatus::failed(error));
                    consecutive_failures = consecutive_failures.saturating_add(1);
                }
            }

            // Reconnect with backoff (1s, 2s, 5s, 10s, 30s cap) — but
            // only while a hub is still known.
            if self.lock_inner().hub.as_ref() != Some(&target) {
                return;
            }

            // The hub may have moved (or its tunnel state may have
            // changed): once failures pile up, re-run discovery and
            // switch to the same hub at its new address. A switch
            // connects at once (no backoff sleep on a fresh target);
            // a scan that finds nothing just falls through to the
            // backoff below, and the next scan waits for more
            // failures — the loop never spins.
            if consecutive_failures >= next_rediscovery_at {
                next_rediscovery_at =
                    consecutive_failures.saturating_add(REDISCOVERY_EVERY_FAILURES);
                if let Some(found) = self.rediscover(&target, &data_dir).await {
                    target = found;
                    self.lock_inner().hub = Some(target.clone());
                    backoff_idx = 0;
                    consecutive_failures = 0;
                    next_rediscovery_at = REDISCOVERY_AFTER_FAILURES;
                    continue;
                }
            }

            let delay = BACKOFF_SECS[backoff_idx.min(BACKOFF_SECS.len() - 1)];
            backoff_idx = backoff_idx.saturating_add(1);
            tokio::time::sleep(Duration::from_secs(delay)).await;
        }
    }

    /// Re-run mDNS discovery looking for the known hub at a new
    /// address (or with a changed tunnel state). Returns the fresh
    /// target when the SAME hub id answers and the fresh candidate
    /// list differs from the current one; `None` when the hub is not
    /// found, nothing changed, it has never authenticated in this
    /// run, or the scan itself fails — the retry loop then just
    /// continues on the remembered target until the next scan. The
    /// scan runs WITHOUT the manager lock (it browses for seconds;
    /// only the hub id is cloned out first — the same discipline as
    /// `send_sync_message`). A failed scan is logged, never fatal.
    /// Any sighting of the hub also refreshes the last-known store.
    async fn rediscover(&self, target: &HubTarget, data_dir: &Path) -> Option<HubTarget> {
        let hub_id = self.lock_inner().hub_id.clone()?;
        let phones =
            match discovery::scan_for_phones(Duration::from_secs(REDISCOVERY_SCAN_SECS)).await {
                Ok(phones) => phones,
                Err(error) => {
                    eprintln!("re-discovery scan failed: {error}");
                    return None;
                }
            };
        let found = phones
            .into_iter()
            .find(|phone| !hub_id.is_empty() && phone.hub_id == hub_id)?;
        // Fresh TXT truth refreshes the store (a sighting with no
        // `tip` keeps the stored tunnel address — see `note_sighting`).
        if let Err(error) = known_hubs::note_sighting(
            data_dir,
            &hub_id,
            &found.name,
            &found.host,
            found.tunnel_ip.as_deref(),
        ) {
            eprintln!("cannot record the rediscovered hub: {error}");
        }
        let fresh = HubTarget::from_discovery(
            found.host.clone(),
            found.port,
            hub_id,
            found.tunnel_ip.clone(),
        );
        if fresh == *target {
            return None;
        }
        eprintln!(
            "hub rediscovered: candidates {:?} -> {:?}",
            target.candidates, fresh.candidates
        );
        // Visible on the frontend too: the diagnostics log records
        // every `failed` status, so the move shows there before the
        // next attempt replaces it with `connecting`.
        let moved = !target
            .candidates
            .iter()
            .any(|(address, _)| address == &found.host);
        let message = if moved {
            format!(
                "found your phone at a new address ({}:{}) — reconnecting",
                found.host, found.port
            )
        } else {
            "found your phone again — reconnecting".to_string()
        };
        self.set_status(ConnectionStatus::failed(message));
        Some(fresh)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_errors_lead_with_reason_code() {
        assert!(auth_failed_message("unknown_device").starts_with("unknown_device:"));
        assert!(auth_failed_message("bad_signature").starts_with("bad_signature:"));
        assert!(auth_failed_message("revoked").starts_with("revoked:"));
        assert!(auth_failed_message("protocol").starts_with("protocol:"));
    }

    #[test]
    fn ws_url_brackets_ipv6() {
        assert_eq!(ws_url("192.168.1.5", 47831), "wss://192.168.1.5:47831/sync");
        assert_eq!(ws_url("phone.local", 47831), "wss://phone.local:47831/sync");
        assert_eq!(ws_url("::1", 47831), "wss://[::1]:47831/sync");
    }

    #[test]
    fn sync_types_cover_the_server_to_client_wire_types() {
        // Every server→client sync type in ARCHITECTURE.md must be
        // forwarded to the frontend; a missing one would be silently
        // ignored by the session loop.
        for t in [
            "sync_started",
            "sync_complete",
            "sync_error",
            "conversations",
            "messages_batch",
            "message_new",
            "message_updated",
            "message_deleted",
            "conversation_updated",
            "conversation_deleted",
            "hub_status",
            // Slice 3: send acks + action acks.
            "message_sent",
            "message_failed",
            "action_result",
            // Phase 2: the schedule ack + the cancel ack.
            "message_scheduled",
            "schedule_cancelled",
            // Slice 4: attachment download + upload acks.
            "attachment_chunk",
            "attachment_error",
            "attachment_upload_ready",
            "attachment_upload_done",
            "attachment_upload_error",
            // Slice 5: contact snapshot + live deltas + error signal.
            "contacts",
            "contact_updated",
            "contact_deleted",
            "contacts_error",
            // Live audio calling: the phone's call frames.
            "incoming_call",
            "call_state",
            "dial_result",
            // Category mutes: the phone's full muted set
            // (`set_category_muted` is client→server, so it stays
            // out of this server→client list).
            "category_mutes",
            // Round 67 item 14 — custom category sync: the phone's
            // full custom-category state.
            "custom_categories",
            // GAP 12-desktop — the phone's Encryption-settings
            // snapshot (`set_encryption_setting` is client→server,
            // so it stays out of this server→client list).
            "encryption_settings",
            // Round 73 follow-up — the phone's Display-settings
            // snapshot (`set_display_setting` is client→server, so
            // it stays out of this server→client list).
            "display_settings",
            // Round 74 — the phone's own profile + peer profiles
            // (`set_profile` is client→server, so it stays out of
            // this server→client list).
            "own_profile",
            "peer_profiles",
            // Round 72 — background sync: the hub's
            // `set_chat_background` frame.
            "set_chat_background",
            // Round 57 — maps provider sync: the phone's choice +
            // write marker (`set_maps_provider` is client→server,
            // so it stays out of this server→client list).
            "maps_provider",
            // Round 42: the E2E full sets (`set_e2e_verified` /
            // `retry_e2e_probe` are client→server, so they stay out
            // of this server→client list).
            "e2e_safety_numbers",
            "e2e_notices",
            "sticker_packs",
            "sticker_pack_file_chunk",
            "sticker_pack_file_error",
        ] {
            assert!(SYNC_MESSAGE_TYPES.contains(&t), "{t} is not forwarded");
        }
        // The generic `error` type is NOT a sync type — it keeps its own
        // arm (logged, channel stays up).
        assert!(!SYNC_MESSAGE_TYPES.contains(&"error"));
    }

    #[test]
    fn candidate_order_follows_fresh_txt_truth() {
        // A tunnel address in the TXT record goes first, LAN second.
        let target = HubTarget::from_discovery(
            "192.168.1.5".to_string(),
            47831,
            "hub-1".to_string(),
            Some("10.6.0.2".to_string()),
        );
        assert_eq!(
            target.candidates,
            vec![
                ("10.6.0.2".to_string(), AddressKind::Tunnel),
                ("192.168.1.5".to_string(), AddressKind::Lan),
            ]
        );
        // No `tip` in the TXT record: LAN only — a stored tunnel
        // address is never tried when the phone says its tunnel is
        // down.
        let target = HubTarget::from_discovery(
            "192.168.1.5".to_string(),
            47831,
            "hub-1".to_string(),
            None,
        );
        assert_eq!(
            target.candidates,
            vec![("192.168.1.5".to_string(), AddressKind::Lan)]
        );
        // No LAN host (a remote dial from the store): the tunnel
        // candidate stands alone.
        let target = HubTarget::from_discovery(
            String::new(),
            47831,
            "hub-1".to_string(),
            Some("10.6.0.2".to_string()),
        );
        assert_eq!(
            target.candidates,
            vec![("10.6.0.2".to_string(), AddressKind::Tunnel)]
        );
        // A tunnel address equal to the LAN host is dialed once.
        let target = HubTarget::from_discovery(
            "10.6.0.2".to_string(),
            47831,
            "hub-1".to_string(),
            Some("10.6.0.2".to_string()),
        );
        assert_eq!(
            target.candidates,
            vec![("10.6.0.2".to_string(), AddressKind::Tunnel)]
        );
        // Neither address: nothing to dial.
        let target =
            HubTarget::from_discovery(String::new(), 47831, "hub-1".to_string(), None);
        assert!(target.is_empty());
    }

    #[test]
    fn rediscovery_refreshes_only_on_a_changed_candidate_list() {
        // The re-discovery comparison is a plain target equality: the
        // same hub at the same address with the same tunnel state
        // refreshes nothing.
        let target = HubTarget::from_discovery(
            "192.168.1.5".to_string(),
            47831,
            "hub-1".to_string(),
            None,
        );
        let same = HubTarget::from_discovery(
            "192.168.1.5".to_string(),
            47831,
            "hub-1".to_string(),
            None,
        );
        assert_eq!(target, same);
        // A moved phone (new LAN host) refreshes.
        let moved = HubTarget::from_discovery(
            "192.168.1.9".to_string(),
            47831,
            "hub-1".to_string(),
            None,
        );
        assert_ne!(target, moved);
        // A newly appeared tunnel address refreshes too, even at the
        // same LAN host.
        let tunnel_up = HubTarget::from_discovery(
            "192.168.1.5".to_string(),
            47831,
            "hub-1".to_string(),
            Some("10.6.0.2".to_string()),
        );
        assert_ne!(target, tunnel_up);
    }

    #[test]
    fn all_failed_error_names_every_address_and_hints_on_tunnel() {
        let error = all_candidates_failed_error(&[
            FailedAttempt {
                address: "10.6.0.2".to_string(),
                kind: AddressKind::Tunnel,
                error: "cannot reach the hub at 10.6.0.2:47831: connection timed out after 8s"
                    .to_string(),
            },
            FailedAttempt {
                address: "192.168.1.212".to_string(),
                kind: AddressKind::Lan,
                error: "cannot reach the hub: Connection refused (os error 111)".to_string(),
            },
        ]);
        assert_eq!(
            error,
            "couldn't reach the phone at 10.6.0.2 (tunnel, timed out) or 192.168.1.212 (LAN, connection refused). \
             If the phone's VPN is on, check the router forwards between the LAN and the tunnel (from this computer: ping 10.6.0.2) — or exclude Relay from the tunnel in the VPN app as a workaround"
        );
        // LAN-only failure: no tunnel hint (there was no tunnel
        // candidate to check).
        let error = all_candidates_failed_error(&[FailedAttempt {
            address: "192.168.1.212".to_string(),
            kind: AddressKind::Lan,
            error: "cannot reach the hub at 192.168.1.212:47831: connection timed out after 8s"
                .to_string(),
        }]);
        assert_eq!(
            error,
            "couldn't reach the phone at 192.168.1.212 (LAN, timed out)"
        );
    }

    #[test]
    fn terminal_refusals_stop_the_walk() {
        assert!(is_terminal_refusal(
            "unknown_device: this device isn't paired on the hub phone yet"
        ));
        assert!(is_terminal_refusal("bad_signature: the hub rejected this device's signature"));
        assert!(is_terminal_refusal("revoked: this device was removed"));
        assert!(is_terminal_refusal("protocol: hub sent invalid JSON"));
        assert!(is_terminal_refusal("hub error during auth: unknown error"));
        assert!(is_terminal_refusal(
            "hub TLS certificate changed: its fingerprint does not match the pinned one"
        ));
        // Reachability failures are NOT terminal — the next candidate
        // still gets its turn.
        assert!(!is_terminal_refusal(
            "cannot reach the hub at 10.6.0.2:47831: connection timed out after 8s"
        ));
        assert!(!is_terminal_refusal(
            "cannot reach the hub: Connection refused (os error 111)"
        ));
        assert!(!is_terminal_refusal(
            "auth timed out: the hub did not answer within 10s"
        ));
    }

    #[test]
    fn status_serializes_like_frontend_expects() {
        let status = ConnectionStatus::connected(
            "hub-1".into(),
            "SMS Relay".into(),
            Some(AddressKind::Tunnel),
        );
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["state"], "connected");
        assert_eq!(json["hub_id"], "hub-1");
        assert_eq!(json["hub_name"], "SMS Relay");
        // `via` is internal-only (logs/diagnostics) but it rides the
        // same status object — lowercase, like the frontend type.
        assert_eq!(json["via"], "tunnel");
        assert!(json.get("error").is_none());

        let status = ConnectionStatus::connected("hub-1".into(), "SMS Relay".into(), None);
        let json = serde_json::to_value(&status).unwrap();
        assert!(json.get("via").is_none());

        let status = ConnectionStatus::failed("unknown_device: nope".into());
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["state"], "failed");
        assert_eq!(json["error"], "unknown_device: nope");
        assert!(json.get("hub_id").is_none());
        assert!(json.get("via").is_none());
    }
}
