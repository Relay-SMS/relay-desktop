// Call ringtone — synthesized in Rust, no audio file.
//
// Why no file: the GitHub push path is UTF-8-only and cannot carry
// a binary asset, and a synthesized tone has no licensing question
// either. rodio's `SineWave` + `Zero` (silence) build the classic
// cadences, looped with `repeat_infinite`.
//
// The sound plays on the desktop's own speakers through the shared
// rodio output stream — the same "relay-audio" thread that plays
// voice messages (`audio.rs`), via a second sink owned by that
// thread (same thread-ownership rule: no rodio type crosses the
// channel, only the plain-data `StartRingtone` / `StopRingtone`
// commands). No Bluetooth needed: this is a local alert, not call
// audio, so the no-Bluetooth case rings too, and the ringtone needs
// nothing from the phone beyond the call state itself.
//
// Tones (volume 0.4 — audible across a room, not full blast):
// - incoming: dual-tone 440 Hz + 480 Hz (the classic North
//   American ring), double-ring cadence — 400 ms on, 200 ms off,
//   400 ms on, 2 s off — repeated.
// - outgoing (ringback): a single 440 Hz tone, 2 s on, 4 s off,
//   repeated.
//
// The frontend drives this from the call state machine
// (`src/lib/calls.ts`): `start_ringtone` on entering `incoming` /
// `outgoing`, `stop_ringtone` on every exit. A repeat start just
// restarts the tone (the old sink drops); stop is a no-op when
// nothing is ringing. A device-open failure is silent — no ring,
// no error to the frontend — a failed ringtone must never break
// the call UI.

use std::time::Duration;

use rodio::source::{SineWave, Source, Zero};
use serde::Deserialize;

use crate::audio::AudioPlayer;

/// Which ring to play. The frontend sends the lowercase string
/// (`"incoming"` / `"outgoing"`).
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RingtoneKind {
    Incoming,
    Outgoing,
}

/// Ringtone volume, 0.0–1.0. Moderate — audible across a room
/// without startling.
const RINGTONE_VOLUME: f32 = 0.4;

/// The sample rate `SineWave` uses (rodio 0.21: 48 kHz mono) — the
/// silence segments must match it for the chain.
const SAMPLE_RATE: u32 = 48_000;

/// Build the looping tone for `kind`: tone segments chained with
/// silence into one cadence cycle, repeated forever. Boxed: the
/// two kinds build different concrete source types, so the shared
/// return type is the trait object.
pub(crate) fn ringtone_source(kind: RingtoneKind) -> Box<dyn Source<Item = f32> + Send> {
    match kind {
        RingtoneKind::Incoming => {
            // Two tones mixed sum to 2× amplitude — halve back
            // before the master volume so the ring peaks at the
            // same level as the single-tone ringback.
            let ring = || {
                SineWave::new(440.0)
                    .mix(SineWave::new(480.0))
                    .amplify(0.5)
                    .take_duration(Duration::from_millis(400))
            };
            let gap = Zero::new(1, SAMPLE_RATE).take_duration(Duration::from_millis(200));
            let pause = Zero::new(1, SAMPLE_RATE).take_duration(Duration::from_millis(2000));
            Box::new(
                ring()
                    .chain(gap)
                    .chain(ring())
                    .chain(pause)
                    .repeat_infinite()
                    .amplify(RINGTONE_VOLUME),
            )
        }
        RingtoneKind::Outgoing => {
            let ring = SineWave::new(440.0).take_duration(Duration::from_secs(2));
            let pause = Zero::new(1, SAMPLE_RATE).take_duration(Duration::from_secs(4));
            Box::new(
                ring.chain(pause)
                    .repeat_infinite()
                    .amplify(RINGTONE_VOLUME),
            )
        }
    }
}

/// Start the ringtone for `kind` — `incoming` while the
/// incoming-call popup is up, `outgoing` (ringback) while a dialed
/// call is ringing. Replaces any ring already playing. Infallible:
/// the frontend fires it on a state transition without awaiting.
#[tauri::command]
pub fn start_ringtone(kind: RingtoneKind, player: tauri::State<'_, AudioPlayer>) {
    player.start_ringtone(kind);
}

/// Stop the ringtone, if any. Infallible — the frontend fires it
/// on every call exit without awaiting.
#[tauri::command]
pub fn stop_ringtone(player: tauri::State<'_, AudioPlayer>) {
    player.stop_ringtone();
}
