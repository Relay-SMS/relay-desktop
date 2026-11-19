// Microphone test — a live level meter for the selected mic
// (Settings → Advanced, "Test call audio").
//
// The frontend's "Test microphone" button starts capture on the
// stored mic pick (`start_mic_test`); a background thread computes
// the RMS of each captured buffer and emits a `mic-test-level`
// event (20 Hz, `level` 0.0–1.0) the frontend renders as a moving
// bar. "Stop" (`stop_mic_test`) drops the capture. A capture error
// (the device failed or was unplugged mid-test) ends the test on
// its own with a `mic-test-ended` event carrying the reason, so
// the section can say so instead of leaving a frozen meter.
//
// TWO capture backends, one meter: on Linux the pick is a PipeWire
// node name (see `devices.rs`), and cpal cannot open a PipeWire
// node — so Linux captures through `pw-record` (raw s16le mono
// 48 kHz on stdout, `--target` set to the picked node), read by a
// small reader thread that sends RMS values to the meter thread.
// macOS/Windows keep the plain cpal input stream (the pick there
// is a cpal device name). The meter thread, the smoothing, and the
// events are identical on both — only the capture differs.
//
// Thread ownership: the capture lives on ONE dedicated thread
// ("relay-mic-test"), like the rodio stream on the audio thread in
// `audio.rs` — no cpal type ever crosses a thread boundary. The
// cpal callbacks (macOS/Windows) run on cpal's own thread and only
// send plain f32 RMS values over an mpsc channel; the Linux reader
// thread does the same from `pw-record`'s stdout. The meter thread
// smooths them and emits the events (the `AppHandle` it holds is
// `Send + Sync`, so emitting from any thread is fine).
//
// Cross-platform where cpal allows: the input stream is plain
// cpal, no host-specific code (on macOS/Windows cpal talks to the
// OS audio stack through the same abstraction). The stream is
// built from the device's default input config, in whichever
// sample format the device reports (f32 / i16 / u16 — each branch
// converts its samples to an RMS in -1.0..=1.0 before sending).
//
// macOS needs `NSMicrophoneUsageDescription` in the bundle's
// Info.plist (see `src-tauri/Info.plist`): without it macOS ends
// the process the first time the mic is opened. The first test
// run shows the system prompt; a denial surfaces here as a stream
// open failure, a plain `Err` to the frontend.
//
// Privacy: the captured samples never leave this module — only
// the RMS level (one float per buffer) is computed, and nothing
// is recorded, stored, or sent anywhere.
//
// No network, no telemetry — local capture only.

use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(target_os = "linux")]
use std::io::Read;
#[cfg(target_os = "linux")]
use std::process::{Child, ChildStdout, Command, Stdio};

#[cfg(not(target_os = "linux"))]
use rodio::cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
#[cfg(not(target_os = "linux"))]
use rodio::cpal::{InputCallbackInfo, SampleFormat, Stream, StreamError};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

#[cfg(not(target_os = "linux"))]
use crate::devices::find_input_device_by_name;

/// How often the mic-test thread emits a level while a test runs.
/// 20 Hz — fast enough for a smooth meter, slow enough that the
/// frontend isn't re-rendering constantly.
const LEVEL_TICK: Duration = Duration::from_millis(50);

/// How long `start_mic_test` waits for the mic-test thread to open
/// the device. Inside the frontend's patience for a button press —
/// a stuck thread errors out instead of hanging the section.
const START_TIMEOUT: Duration = Duration::from_secs(5);

/// The meter falls by this factor per tick when the input goes
/// quiet (0.82^20 ≈ 0.02 — about a second from full to empty).
/// The rise is instant (the max of the new level and the decayed
/// one), so the meter jumps with the voice and falls smoothly.
const LEVEL_DECAY: f32 = 0.82;

/// Input gain for the RMS → meter mapping (see `level_from_rms`).
const LEVEL_GAIN: f32 = 8.0;

/// Levels below this read as silence — the meter settles at zero
/// instead of hovering on background noise.
const LEVEL_FLOOR: f32 = 0.005;

/// The `mic-test-level` event payload: 0.0 (silence) to 1.0 (loud).
#[derive(Clone, Copy, Serialize)]
pub struct MicTestLevelEvent {
    level: f32,
}

/// The `mic-test-ended` event payload: the test stopped by itself
/// (the device failed or was unplugged). `reason` is a short
/// user-facing sentence.
#[derive(Clone, Serialize)]
pub struct MicTestEndedEvent {
    reason: String,
}

/// A request for the mic-test thread. Plain data only — no cpal
/// type crosses the channel, which is what keeps `MicTestManager`
/// `Send + Sync`.
enum MicTestCommand {
    Start {
        mic_id: Option<String>,
        reply: Sender<Result<(), String>>,
    },
    Stop,
}

/// The one mic-test session for the whole app (managed state).
///
/// Holds ONLY `Send + Sync` types by construction: the command
/// channel sender behind a mutex (`Mutex<Sender<T>>` is `Send +
/// Sync` whenever `T: Send`). The cpal stream lives on the
/// dedicated mic-test thread spawned in `new()` and never leaves
/// it. A spawn failure is not fatal — the receiver drops with the
/// closure, so a later start degrades to the "microphone test
/// stopped" error instead of panicking.
pub struct MicTestManager {
    tx: Arc<Mutex<Sender<MicTestCommand>>>,
}

impl MicTestManager {
    pub fn new(app: AppHandle) -> Self {
        let (tx, rx) = mpsc::channel::<MicTestCommand>();
        let _ = std::thread::Builder::new()
            .name("relay-mic-test".to_string())
            .spawn(move || mic_test_thread(app, rx));
        MicTestManager {
            tx: Arc::new(Mutex::new(tx)),
        }
    }

    /// Send a command to the mic-test thread, recovering from a
    /// poisoned lock (a command that panicked mid-send must not
    /// wedge every later call). `Err(())` when the thread is gone
    /// (its receiver dropped).
    fn send(&self, cmd: MicTestCommand) -> Result<(), ()> {
        let tx = self
            .tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        tx.send(cmd).map_err(|_| ())
    }

    /// Start the level meter on the selected mic (`None` = the
    /// system default). A running test restarts on the newly
    /// picked device. Errors when the device is gone or can't be
    /// opened — the section shows the reason.
    pub(crate) fn start(&self, mic_id: Option<String>) -> Result<(), String> {
        let (reply_tx, reply_rx) = mpsc::channel::<Result<(), String>>();
        self.send(MicTestCommand::Start {
            mic_id,
            reply: reply_tx,
        })
        .map_err(|_| "the microphone test stopped".to_string())?;
        match reply_rx.recv_timeout(START_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err("the microphone test did not answer".to_string())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("the microphone test stopped".to_string())
            }
        }
    }

    /// Stop the level meter, if one is running. Idempotent — a
    /// stop with no test running is a no-op.
    pub(crate) fn stop(&self) {
        let _ = self.send(MicTestCommand::Stop);
    }
}

/// The live test: the capture plus the channels it feeds. Dropping
/// it stops capture (the stream stops when dropped; the `pw-record`
/// child is killed — see `PwRecordChild`).
#[cfg(not(target_os = "linux"))]
struct MicTestSession {
    _stream: Stream,
    /// RMS values from the capture callback, one per buffer.
    level_rx: Receiver<f32>,
    /// Fired once by the error callback when the stream fails.
    error_rx: Receiver<()>,
}

#[cfg(target_os = "linux")]
struct MicTestSession {
    _child: PwRecordChild,
    /// RMS values from the `pw-record` reader thread, one per chunk.
    level_rx: Receiver<f32>,
    /// Fired once by the reader thread when capture ends early.
    error_rx: Receiver<()>,
}

/// A `pw-record` child that is killed when its session ends — a
/// dropped `Child` does NOT stop the process on its own, so
/// without this a stopped test would leave `pw-record` capturing
/// forever (and holding the mic open).
#[cfg(target_os = "linux")]
struct PwRecordChild(Child);

#[cfg(target_os = "linux")]
impl Drop for PwRecordChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The mic-test thread's main loop: the ONLY place cpal types
/// exist. It blocks on the command channel while idle and ticks
/// at 20 Hz while a test runs, draining the level channel to the
/// latest RMS, smoothing it, and emitting `mic-test-level`. When
/// the managed state is dropped (app shutdown) the command
/// channel disconnects and the loop exits cleanly — no panic.
fn mic_test_thread(app: AppHandle, rx: Receiver<MicTestCommand>) {
    let mut session: Option<MicTestSession> = None;
    let mut level: f32 = 0.0;
    loop {
        // Block while idle; tick at 20 Hz while a test runs.
        let cmd = if session.is_some() {
            match rx.recv_timeout(LEVEL_TICK) {
                Ok(cmd) => Some(cmd),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        } else {
            match rx.recv() {
                Ok(cmd) => Some(cmd),
                Err(_) => break,
            }
        };
        if let Some(cmd) = cmd {
            match cmd {
                MicTestCommand::Start { mic_id, reply } => {
                    let _ = reply.send(start_session(&mut session, mic_id));
                    level = 0.0;
                }
                MicTestCommand::Stop => {
                    session = None;
                    level = 0.0;
                }
            }
        }
        // Emit the current level while a test runs. A stream error
        // ends the test: drop the session and tell the frontend
        // (the device failed or vanished mid-test).
        let mut ended_reason: Option<String> = None;
        if let Some(active) = session.as_mut() {
            if active.error_rx.try_recv().is_ok() {
                ended_reason = Some(
                    "the microphone stopped responding".to_string(),
                );
            } else {
                // Drain to the latest RMS — the callback sends one
                // value per buffer, several per tick.
                let mut latest: Option<f32> = None;
                while let Ok(rms) = active.level_rx.try_recv() {
                    latest = Some(rms);
                }
                match latest {
                    Some(rms) => {
                        level = level_from_rms(rms).max(level * LEVEL_DECAY);
                    }
                    None => {
                        level *= LEVEL_DECAY;
                    }
                }
                if level < LEVEL_FLOOR {
                    level = 0.0;
                }
                let _ = app.emit("mic-test-level", MicTestLevelEvent { level });
            }
        }
        if let Some(reason) = ended_reason {
            session = None;
            level = 0.0;
            let _ = app.emit("mic-test-ended", MicTestEndedEvent { reason });
        }
    }
}

/// Open the input stream for `mic_id` (`None` = the system
/// default) and store it as the live session. A restart replaces
/// the old test first — a repeat start just restarts the meter on
/// the newly picked device.
#[cfg(not(target_os = "linux"))]
fn start_session(
    session: &mut Option<MicTestSession>,
    mic_id: Option<String>,
) -> Result<(), String> {
    *session = None;
    let device = match mic_id.as_deref() {
        Some(name) => find_input_device_by_name(name)
            .ok_or_else(|| "that microphone isn't connected anymore".to_string())?,
        None => rodio::cpal::default_host()
            .default_input_device()
            .ok_or_else(|| "no microphone was found".to_string())?,
    };
    let config = device
        .default_input_config()
        .map_err(|e| format!("cannot open the microphone: {e}"))?;
    let (level_tx, level_rx) = mpsc::channel::<f32>();
    let (error_tx, error_rx) = mpsc::channel::<()>();
    let stream = build_input_stream(&device, &config, level_tx, error_tx)?;
    stream
        .play()
        .map_err(|e| format!("cannot start the microphone: {e}"))?;
    *session = Some(MicTestSession {
        _stream: stream,
        level_rx,
        error_rx,
    });
    Ok(())
}

/// How long `start_session` (Linux) waits after spawning
/// `pw-record` before trusting it: a bad target (or no PipeWire
/// server) kills `pw-record` at once, and catching it here fails
/// the start with the friendly message instead of starting a meter
/// that ends a tick later. Inside the 5 s start timeout.
#[cfg(target_os = "linux")]
const PW_RECORD_START_CHECK: Duration = Duration::from_millis(300);

/// Open the meter on `mic_id` via `pw-record` (Linux) and store it
/// as the live session. The pick is a PipeWire node name (see
/// `devices.rs`) — cpal cannot open a PipeWire node, so the
/// capture is `pw-record --raw --format=s16 --rate=48000
/// --channels=1 --target=<node> -`, raw s16le mono on stdout,
/// read by a small reader thread that sends RMS values to the
/// meter thread. `None` (the system default) omits `--target` and
/// records the default source. A restart replaces the old test
/// first.
#[cfg(target_os = "linux")]
fn start_session(
    session: &mut Option<MicTestSession>,
    mic_id: Option<String>,
) -> Result<(), String> {
    *session = None;
    let mut cmd = Command::new("pw-record");
    cmd.args(["--raw", "--format=s16", "--rate=48000", "--channels=1"]);
    if let Some(node) = mic_id.as_deref().filter(|name| !name.is_empty()) {
        cmd.arg(format!("--target={node}"));
    }
    cmd.arg("-").stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|_| {
        "the microphone test needs PipeWire (pw-record was not found)".to_string()
    })?;
    std::thread::sleep(PW_RECORD_START_CHECK);
    if let Ok(Some(_)) = child.try_wait() {
        return Err("that microphone isn't connected anymore".to_string());
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "cannot read the microphone".to_string())?;
    let (level_tx, level_rx) = mpsc::channel::<f32>();
    let (error_tx, error_rx) = mpsc::channel::<()>();
    std::thread::Builder::new()
        .name("relay-mic-test-reader".to_string())
        .spawn(move || pw_record_reader(stdout, level_tx, error_tx))
        .map_err(|_| "cannot start the microphone test".to_string())?;
    *session = Some(MicTestSession {
        _child: PwRecordChild(child),
        level_rx,
        error_rx,
    });
    Ok(())
}

/// Read raw s16le mono 48 kHz samples from `pw-record`'s stdout
/// and send one RMS per chunk. A read can split a sample across
/// chunks, so a trailing odd byte carries over. EOF (the child was
/// killed on stop, or died mid-test) and read errors poke
/// `error_tx` once — the stop path drops the session (and the
/// receivers) before the kill lands, so a stop never surfaces as
/// an error, while a mid-test death ends the test with the
/// "stopped responding" message.
#[cfg(target_os = "linux")]
fn pw_record_reader(
    mut stdout: ChildStdout,
    level_tx: Sender<f32>,
    error_tx: Sender<()>,
) {
    let mut buf = [0u8; 4096];
    let mut carry: Option<u8> = None;
    let mut samples: Vec<i16> = Vec::with_capacity(2048);
    loop {
        match stdout.read(&mut buf) {
            Ok(0) => {
                let _ = error_tx.send(());
                break;
            }
            Ok(n) => {
                samples.clear();
                let mut bytes = &buf[..n];
                if let Some(first) = carry.take() {
                    match bytes.split_first() {
                        Some((&second, rest)) => {
                            samples.push(i16::from_le_bytes([first, second]));
                            bytes = rest;
                        }
                        None => carry = Some(first),
                    }
                }
                let mut chunks = bytes.chunks_exact(2);
                for pair in &mut chunks {
                    samples.push(i16::from_le_bytes([pair[0], pair[1]]));
                }
                if let Some(&odd) = chunks.remainder().first() {
                    carry = Some(odd);
                }
                if level_tx.send(rms_i16(&samples)).is_err() {
                    break;
                }
            }
            Err(_) => {
                let _ = error_tx.send(());
                break;
            }
        }
    }
}

/// Build the input stream for the device's default config, in
/// whichever sample format the device reports. Each branch
/// converts its samples to an RMS in 0.0–1.0 and sends one float
/// per buffer; the error callback reports a failure once (the
/// thread ends the test from it). A failed send is ignored — the
/// thread dropped the session already.
#[cfg(not(target_os = "linux"))]
fn build_input_stream(
    device: &rodio::cpal::Device,
    config: &rodio::cpal::SupportedStreamConfig,
    level_tx: Sender<f32>,
    error_tx: Sender<()>,
) -> Result<Stream, String> {
    let stream_config = config.config();
    match config.sample_format() {
        SampleFormat::F32 => device
            .build_input_stream(
                &stream_config,
                move |data: &[f32], _: &InputCallbackInfo| {
                    let _ = level_tx.send(rms_f32(data));
                },
                stream_error_callback(error_tx),
                None,
            )
            .map_err(|e| format!("cannot open the microphone: {e}")),
        SampleFormat::I16 => device
            .build_input_stream(
                &stream_config,
                move |data: &[i16], _: &InputCallbackInfo| {
                    let _ = level_tx.send(rms_i16(data));
                },
                stream_error_callback(error_tx),
                None,
            )
            .map_err(|e| format!("cannot open the microphone: {e}")),
        SampleFormat::U16 => device
            .build_input_stream(
                &stream_config,
                move |data: &[u16], _: &InputCallbackInfo| {
                    let _ = level_tx.send(rms_u16(data));
                },
                stream_error_callback(error_tx),
                None,
            )
            .map_err(|e| format!("cannot open the microphone: {e}")),
        format => Err(format!(
            "this microphone uses an unsupported sample format ({format:?})"
        )),
    }
}

/// The stream error callback: log the failure and poke the thread
/// once — the thread ends the test and tells the frontend.
#[cfg(not(target_os = "linux"))]
fn stream_error_callback(
    error_tx: Sender<()>,
) -> impl FnMut(StreamError) + Send + 'static {
    move |err| {
        eprintln!("microphone test stream error: {err}");
        let _ = error_tx.send(());
    }
}

/// RMS of f32 samples in -1.0..=1.0. Empty input is silence (0.0).
#[cfg(not(target_os = "linux"))]
fn rms_f32(data: &[f32]) -> f32 {
    if data.is_empty() {
        return 0.0;
    }
    let sum: f32 = data.iter().map(|sample| sample * sample).sum();
    (sum / data.len() as f32).sqrt()
}

/// RMS of i16 samples, scaled to -1.0..=1.0 first.
fn rms_i16(data: &[i16]) -> f32 {
    if data.is_empty() {
        return 0.0;
    }
    let sum: f32 = data
        .iter()
        .map(|sample| {
            let value = *sample as f32 / i16::MAX as f32;
            value * value
        })
        .sum();
    (sum / data.len() as f32).sqrt()
}

/// RMS of u16 samples, centered and scaled to -1.0..=1.0 first.
#[cfg(not(target_os = "linux"))]
fn rms_u16(data: &[u16]) -> f32 {
    if data.is_empty() {
        return 0.0;
    }
    let sum: f32 = data
        .iter()
        .map(|sample| {
            let value = (*sample as f32 - 32768.0) / 32768.0;
            value * value
        })
        .sum();
    (sum / data.len() as f32).sqrt()
}

/// Map an RMS value to a 0.0–1.0 meter level. Speech RMS is
/// typically 0.01–0.1, so a gain of 8 with a square-root curve
/// puts normal speech mid-meter (0.05 → ~0.63) and loud speech at
/// the top, while silence stays at zero.
fn level_from_rms(rms: f32) -> f32 {
    (rms * LEVEL_GAIN).sqrt().clamp(0.0, 1.0)
}

/// Start the microphone level meter (Settings → Advanced, "Test
/// call audio") on the selected mic. `mic_id` is the stored pick
/// (`None` = the system default — the JS side sends `null` for
/// it, camelCase `micId`). A running test restarts on the newly
/// picked device. Levels arrive as `mic-test-level` events; a
/// device failure mid-test arrives as `mic-test-ended`.
#[tauri::command]
pub fn start_mic_test(
    mic_id: Option<String>,
    manager: tauri::State<'_, MicTestManager>,
) -> Result<(), String> {
    manager.start(mic_id)
}

/// Stop the microphone level meter, if one is running.
/// Infallible — the frontend fires it on Stop and on unmount
/// without awaiting.
#[tauri::command]
pub fn stop_mic_test(manager: tauri::State<'_, MicTestManager>) {
    manager.stop();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silence_has_zero_rms_in_every_format() {
        #[cfg(not(target_os = "linux"))]
        {
            assert_eq!(rms_f32(&[]), 0.0);
            assert_eq!(rms_f32(&[0.0, 0.0, 0.0]), 0.0);
        }
        assert_eq!(rms_i16(&[]), 0.0);
        assert_eq!(rms_i16(&[0, 0]), 0.0);
        #[cfg(not(target_os = "linux"))]
        {
            assert_eq!(rms_u16(&[]), 0.0);
            assert_eq!(rms_u16(&[32768, 32768]), 0.0);
        }
    }

    #[test]
    fn constant_samples_have_their_magnitude_as_rms() {
        #[cfg(not(target_os = "linux"))]
        assert!((rms_f32(&[0.5, 0.5, -0.5, -0.5]) - 0.5).abs() < 0.0001);
        assert!((rms_i16(&[16384, -16384]) - 0.5).abs() < 0.001);
        #[cfg(not(target_os = "linux"))]
        assert!((rms_u16(&[49152, 16384]) - 0.5).abs() < 0.001);
    }

    #[test]
    fn level_mapping_puts_speech_mid_meter() {
        assert_eq!(level_from_rms(0.0), 0.0);
        // Quiet speech reads, normal speech sits mid-meter, loud
        // speech tops out.
        assert!(level_from_rms(0.01) > 0.2);
        assert!((level_from_rms(0.05) - 0.63).abs() < 0.01);
        assert_eq!(level_from_rms(0.125), 1.0);
        assert_eq!(level_from_rms(0.5), 1.0);
    }
}
