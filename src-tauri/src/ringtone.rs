// Call ringtone — synthesized in Rust, no audio file.
//
// Why no file: the GitHub push path is UTF-8-only and cannot carry
// a binary asset, and a synthesized tone has no licensing question
// either. One cadence cycle is pre-rendered into a `SamplesBuffer`
// and looped with `repeat_infinite`.
//
// Why pre-rendered, not chained: rodio 0.21 has no `Source` impl
// for `std::iter::Chain`, so tone/silence segments built from
// `SineWave` / `Zero` cannot be `.chain()`ed and repeated — the
// chained type is not a `Source` and `repeat_infinite` refuses it
// (E0599, proven by the CI failure on 3fd4a755). Rendering the
// cycle into one buffer sidesteps the combinators entirely. Every
// tone segment is an exact whole number of cycles at its
// frequency, so each segment starts and ends at a zero crossing
// and the loop is click-free.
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
// Tone (volume 0.4 — audible across a room, not full blast):
// incoming: dual-tone 440 Hz + 480 Hz (the classic North
// American ring), double-ring cadence — 400 ms on, 200 ms off,
// 400 ms on, 2 s off — repeated.
//
// Incoming calls only: an outgoing dial plays NO desktop
// ringback — the phone's own dialing tone comes through over
// Bluetooth, and the desktop's synthesized one didn't match it
// (the switch from ours to the phone's sounded wrong).
//
// The frontend drives this from the call state machine
// (`src/lib/calls.ts`): `start_ringtone` on entering `incoming`,
// `stop_ringtone` on every exit. A repeat start just restarts
// the tone (the old sink drops); stop is a no-op when nothing
// is ringing. A device-open failure is silent — no ring, no
// error to the frontend — a failed ringtone must never break
// the call UI.

use std::f32::consts::TAU;

use rodio::buffer::SamplesBuffer;
use rodio::source::Source;

use crate::audio::AudioPlayer;

/// Ringtone volume, 0.0–1.0. Moderate — audible across a room
/// without startling.
const RINGTONE_VOLUME: f32 = 0.4;

/// The sample rate the cycle is rendered at (48 kHz mono).
const SAMPLE_RATE: u32 = 48_000;

/// The tone set: two tones mixed sum to 2× amplitude, so the
/// render divides by the tone count.
const DUAL_TONE: &[f32] = &[440.0, 480.0];
const SILENCE: &[f32] = &[];

/// Render one cadence cycle into mono f32 samples at
/// `SAMPLE_RATE`. Each segment is (frequencies, duration_ms); an
/// empty frequency list is silence. The phase restarts per
/// segment, which is seamless because every tone segment below is
/// an exact whole number of cycles (400 ms at 440 Hz = 176 cycles,
/// at 480 Hz = 192).
fn render_cycle(segments: &[(&[f32], u32)]) -> Vec<f32> {
    let mut samples = Vec::new();
    for (freqs, millis) in segments {
        let n = (*millis as usize * SAMPLE_RATE as usize) / 1000;
        for i in 0..n {
            let t = i as f32 / SAMPLE_RATE as f32;
            let mut value = 0.0;
            for freq in freqs.iter() {
                value += (TAU * freq * t).sin();
            }
            if !freqs.is_empty() {
                value /= freqs.len() as f32;
            }
            samples.push(value * RINGTONE_VOLUME);
        }
    }
    samples
}

/// Build the looping incoming ring: one cadence cycle rendered
/// into a buffer, repeated forever.
pub(crate) fn ringtone_source() -> Box<dyn Source<Item = f32> + Send> {
    let samples = render_cycle(&[
        (DUAL_TONE, 400),
        (SILENCE, 200),
        (DUAL_TONE, 400),
        (SILENCE, 2000),
    ]);
    Box::new(SamplesBuffer::new(1, SAMPLE_RATE, samples).repeat_infinite())
}

/// Start the ringtone while the incoming-call popup is up.
/// Replaces any ring already playing. Infallible: the frontend
/// fires it on a state transition without awaiting.
#[tauri::command]
pub fn start_ringtone(player: tauri::State<'_, AudioPlayer>) {
    player.start_ringtone();
}

/// Stop the ringtone, if any. Infallible — the frontend fires it
/// on every call exit without awaiting.
#[tauri::command]
pub fn stop_ringtone(player: tauri::State<'_, AudioPlayer>) {
    player.stop_ringtone();
}
