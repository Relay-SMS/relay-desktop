// Voice-message recording — native mic capture (round 70).
//
// Why this exists: the webview's `getUserMedia` (WebKitGTK) cannot
// start the audio device on Kristin's machine — "Failed to start
// the audio device" — while the mic works in other apps and in
// Relay for calls. The webview path is the only thing failing, so
// voice recording captures the mic natively here, in Rust, on the
// same audio stack calls already use — and never touches
// `getUserMedia` at all.
//
// TWO capture backends, mirroring `mic_test.rs` (which proves both
// on this stack): on Linux the pick is a PipeWire node name (see
// `devices.rs`), and cpal cannot open a PipeWire node — so Linux
// captures through `pw-record` (raw s16le mono 8 kHz on stdout,
// `--target` set to the picked node), read by a small reader thread
// that accumulates the samples. macOS/Windows keep the plain cpal
// input stream (the pick there is a cpal device name). The capture
// thread, the session shape, and the `PwRecordChild` kill-on-drop
// are the same as the mic test — only the payload differs: the mic
// test computes an RMS per chunk and throws the samples away, this
// module keeps every sample and returns them on stop.
//
// The sample rate is AMR-NB's native 8 kHz on Linux (`pw-record
// --rate=8000` — PipeWire resamples from the device's native rate,
// so the return is small: 16 KB/s, ~2.4 MB for the longest clip
// the frontend's cap allows). On macOS/Windows cpal captures at the
// device's default rate and the returned `sample_rate` says what it
// is — the frontend's AMR worker resamples to 8 kHz (it takes any
// rate >= 8000). The frontend converts the s16le bytes to f32 and
// encodes them with the existing AMR worker (`encodeAMRAsync`),
// then wraps the raw AMR in 3GP exactly as the getUserMedia path
// did — so the clip the phone receives is byte-identical in shape.
//
// Thread ownership: the capture lives on ONE dedicated thread
// ("relay-voice-capture"), like the mic test's. No cpal type ever
// crosses a thread boundary. The frontend drives it through two
// commands: `start_voice_capture` (one capture at a time — a
// restart replaces the running one) and `stop_voice_capture`
// (returns the clip). `cancel_voice_capture` drops a running
// capture without returning it (unmount / Cancel button).
//
// Privacy: the captured samples are returned to the frontend only
// to be encoded into the voice clip the user stages — the same
// bytes the webview path used to capture. Nothing is recorded,
// stored, or sent anywhere by this module.
//
// No network, no telemetry — local capture only.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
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

#[cfg(not(target_os = "linux"))]
use crate::devices::find_input_device_by_name;

/// How long `start` waits for the capture thread to open the
/// device. Inside the frontend's patience for a button press — a
/// stuck thread errors out instead of hanging the panel.
const START_TIMEOUT: Duration = Duration::from_secs(5);

/// How long `stop` waits for the capture thread to hand back the
/// clip after the device is closed. The samples are already
/// accumulated in memory — this only covers the thread waking up
/// and draining the last chunk.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// The capture rate on Linux (`pw-record --rate`). AMR-NB's native
/// rate — PipeWire resamples from the device's native rate, so the
/// returned PCM is small and needs no resampling downstream.
#[cfg(target_os = "linux")]
const CAPTURE_SAMPLE_RATE: u32 = 8000;

/// The finished clip: raw s16le mono PCM (base64), the rate it was
/// captured at, and its duration. The frontend decodes the base64,
/// converts s16 to f32, and encodes it to AMR-NB with the existing
/// worker (`encodeAMRAsync`), which resamples any rate >= 8000 Hz
/// down to AMR's 8 kHz.
#[derive(Clone, Serialize)]
pub struct CapturedClip {
    /// s16le mono PCM bytes, base64-encoded.
    pub pcm_b64: String,
    /// The capture sample rate (8000 on Linux; the device's default
    /// rate on macOS/Windows).
    pub sample_rate: u32,
    /// The clip length in milliseconds, from the sample count.
    pub duration_ms: u64,
}

/// A request for the voice-capture thread. Plain data only — no
/// cpal type crosses the channel, which is what keeps
/// `VoiceCaptureManager` `Send + Sync`.
enum VoiceCaptureCommand {
    Start {
        mic_id: Option<String>,
        reply: Sender<Result<(), String>>,
    },
    Stop {
        reply: Sender<Result<CapturedClip, String>>,
    },
    Cancel,
}

/// The one voice-capture session for the whole app (managed state).
///
/// Holds ONLY `Send + Sync` types by construction: the command
/// channel sender behind a mutex (`Mutex<Sender<T>>` is `Send +
/// Sync` whenever `T: Send`). The capture lives on the dedicated
/// voice-capture thread spawned in `new()` and never leaves it.
pub struct VoiceCaptureManager {
    tx: Arc<Mutex<Sender<VoiceCaptureCommand>>>,
}

impl VoiceCaptureManager {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<VoiceCaptureCommand>();
        let _ = std::thread::Builder::new()
            .name("relay-voice-capture".to_string())
            .spawn(move || voice_capture_thread(rx));
        VoiceCaptureManager {
            tx: Arc::new(Mutex::new(tx)),
        }
    }

    /// Send a command to the voice-capture thread, recovering from
    /// a poisoned lock. `Err(())` when the thread is gone.
    fn send(&self, cmd: VoiceCaptureCommand) -> Result<(), ()> {
        let tx = self
            .tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        tx.send(cmd).map_err(|_| ())
    }

    /// Start capturing on the selected mic (`None` = the system
    /// default). A running capture restarts on the newly picked
    /// device. Errors when the device is gone or can't be opened.
    pub(crate) fn start(&self, mic_id: Option<String>) -> Result<(), String> {
        let (reply_tx, reply_rx) = mpsc::channel::<Result<(), String>>();
        self.send(VoiceCaptureCommand::Start {
            mic_id,
            reply: reply_tx,
        })
        .map_err(|_| "the voice recorder stopped".to_string())?;
        match reply_rx.recv_timeout(START_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err("the voice recorder did not answer".to_string())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("the voice recorder stopped".to_string())
            }
        }
    }

    /// Stop capturing and return the clip. Errors when no capture
    /// is running.
    pub(crate) fn stop(&self) -> Result<CapturedClip, String> {
        let (reply_tx, reply_rx) = mpsc::channel::<Result<CapturedClip, String>>();
        self.send(VoiceCaptureCommand::Stop { reply: reply_tx })
            .map_err(|_| "the voice recorder stopped".to_string())?;
        match reply_rx.recv_timeout(STOP_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err("the voice recorder did not answer".to_string())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("the voice recorder stopped".to_string())
            }
        }
    }

    /// Drop a running capture without returning it. Idempotent —
    /// safe on unmount even when nothing is recording.
    pub(crate) fn cancel(&self) {
        let _ = self.send(VoiceCaptureCommand::Cancel);
    }
}

/// The live capture: the device plus the samples accumulated so
/// far. Dropping it stops capture (the stream stops when dropped;
/// the `pw-record` child is killed — see `PwRecordChild`).
struct VoiceCaptureSession {
    /// The accumulated s16 samples (mono, at `sample_rate`).
    samples: Vec<i16>,
    /// The capture sample rate.
    sample_rate: u32,
    /// The capture backend, kept alive for the session's duration.
    #[cfg(not(target_os = "linux"))]
    _stream: Stream,
    #[cfg(target_os = "linux")]
    _child: PwRecordChild,
    /// PCM chunks from the reader thread / capture callback, one
    /// per chunk. Drained into `samples` while the session runs.
    chunk_rx: Receiver<Vec<i16>>,
    /// Fired once by the error callback when the stream fails
    /// (non-Linux only — the `pw-record` reader ends silently and
    /// a dead child just yields a shorter clip).
    #[cfg(not(target_os = "linux"))]
    error_rx: Receiver<()>,
}

/// A `pw-record` child that is killed when its session ends — a
/// dropped `Child` does NOT stop the process on its own, so
/// without this a stopped capture would leave `pw-record`
/// capturing forever (and holding the mic open).
#[cfg(target_os = "linux")]
struct PwRecordChild(Child);

#[cfg(target_os = "linux")]
impl Drop for PwRecordChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The voice-capture thread's main loop: the ONLY place cpal types
/// exist. It blocks on the command channel while idle and drains
/// PCM chunks into the session's sample buffer while a capture
/// runs. On Stop it closes the device, drains the last chunks, and
/// hands the clip back on the reply channel. When the managed
/// state is dropped (app shutdown) the command channel
/// disconnects and the loop exits cleanly — no panic.
fn voice_capture_thread(rx: Receiver<VoiceCaptureCommand>) {
    let mut session: Option<VoiceCaptureSession> = None;
    loop {
        // Block while idle; tick while a capture runs so PCM chunks
        // are drained into the sample buffer.
        let cmd = if session.is_some() {
            match rx.recv_timeout(Duration::from_millis(100)) {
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
                VoiceCaptureCommand::Start { mic_id, reply } => {
                    let _ = reply.send(start_session(&mut session, mic_id));
                }
                VoiceCaptureCommand::Stop { reply } => {
                    let _ = reply.send(stop_session(&mut session));
                }
                VoiceCaptureCommand::Cancel => {
                    session = None;
                }
            }
        }
        // Drain PCM chunks into the session's sample buffer.
        if let Some(active) = session.as_mut() {
            while let Ok(chunk) = active.chunk_rx.try_recv() {
                active.samples.extend_from_slice(&chunk);
            }
        }
    }
}

/// Open capture on `mic_id` (`None` = the system default) and
/// store it as the live session. A restart replaces the old
/// capture first.
#[cfg(not(target_os = "linux"))]
fn start_session(
    session: &mut Option<VoiceCaptureSession>,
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
    let sample_rate = config.sample_rate().0;
    let (chunk_tx, chunk_rx) = mpsc::channel::<Vec<i16>>();
    let (error_tx, error_rx) = mpsc::channel::<()>();
    let stream = build_input_stream(&device, &config, chunk_tx, error_tx)?;
    stream
        .play()
        .map_err(|e| format!("cannot start the microphone: {e}"))?;
    *session = Some(VoiceCaptureSession {
        samples: Vec::new(),
        sample_rate,
        _stream: stream,
        chunk_rx,
        error_rx,
    });
    Ok(())
}

/// Open capture on `mic_id` via `pw-record` (Linux) and store it
/// as the live session. The pick is a PipeWire node name (see
/// `devices.rs`) — cpal cannot open a PipeWire node, so the
/// capture is `pw-record --raw --format=s16 --rate=8000
/// --channels=1 --target=<node> -`, raw s16le mono on stdout,
/// read by a small reader thread that sends PCM chunks to the
/// capture thread. `None` (the system default) omits `--target`
/// and records the default source. A restart replaces the old
/// capture first.
#[cfg(target_os = "linux")]
fn start_session(
    session: &mut Option<VoiceCaptureSession>,
    mic_id: Option<String>,
) -> Result<(), String> {
    *session = None;
    let mut cmd = Command::new("pw-record");
    cmd.args([
        "--raw",
        "--format=s16",
        "--rate=8000",
        "--channels=1",
    ]);
    if let Some(node) = mic_id.as_deref().filter(|name| !name.is_empty()) {
        cmd.arg(format!("--target={node}"));
    }
    cmd.arg("-").stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|_| {
        "the voice recorder needs PipeWire (pw-record was not found)".to_string()
    })?;
    std::thread::sleep(Duration::from_millis(300));
    if let Ok(Some(_)) = child.try_wait() {
        return Err("that microphone isn't connected anymore".to_string());
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "cannot read the microphone".to_string())?;
    let (chunk_tx, chunk_rx) = mpsc::channel::<Vec<i16>>();
    std::thread::Builder::new()
        .name("relay-voice-capture-reader".to_string())
        .spawn(move || pw_record_reader(stdout, chunk_tx))
        .map_err(|_| "cannot start the voice recorder".to_string())?;
    *session = Some(VoiceCaptureSession {
        samples: Vec::new(),
        sample_rate: CAPTURE_SAMPLE_RATE,
        _child: PwRecordChild(child),
        chunk_rx,
    });
    Ok(())
}

/// Close the live capture and return the clip. No capture running
/// is an error (the frontend never asks for that, but a double
/// Stop must not hand back an empty clip as if it were real).
fn stop_session(session: &mut Option<VoiceCaptureSession>) -> Result<CapturedClip, String> {
    let mut active = match session.take() {
        Some(active) => active,
        None => return Err("no recording is in progress".to_string()),
    };
    // Stop the backend first so no more chunks arrive after the
    // user hit Stop.
    #[cfg(target_os = "linux")]
    drop(active._child);
    #[cfg(not(target_os = "linux"))]
    drop(active._stream);
    // A stream error mid-capture (non-Linux) ends the clip as an
    // error rather than a silently short recording.
    #[cfg(not(target_os = "linux"))]
    if active.error_rx.try_recv().is_ok() {
        return Err("the microphone stopped responding".to_string());
    }
    // Drain the last chunks the reader / callback sent before the
    // device closed. A short grace period lets the reader flush;
    // after that the samples on hand are the clip.
    let deadline = std::time::Instant::now() + Duration::from_millis(200);
    loop {
        match active.chunk_rx.recv_timeout(Duration::from_millis(20)) {
            Ok(chunk) => active.samples.extend_from_slice(&chunk),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if std::time::Instant::now() >= deadline {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    if active.samples.is_empty() {
        return Err("nothing was recorded".to_string());
    }
    let duration_ms = clip_duration_ms(active.samples.len(), active.sample_rate);
    let mut bytes = Vec::with_capacity(active.samples.len() * 2);
    for sample in &active.samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    Ok(CapturedClip {
        pcm_b64: STANDARD.encode(&bytes),
        sample_rate: active.sample_rate,
        duration_ms,
    })
}

/// The clip length in milliseconds, from the sample count and the
/// capture rate. Integer milliseconds — the frontend's timer shows
/// whole seconds anyway, and the cap math works in whole frames.
fn clip_duration_ms(sample_count: usize, sample_rate: u32) -> u64 {
    sample_count as u64 * 1000 / sample_rate as u64
}

/// Read raw s16le mono 8 kHz samples from `pw-record`'s stdout
/// and send PCM chunks to the capture thread. A read can split a
/// sample across chunks, so a trailing odd byte carries over. EOF
/// (the child was killed on stop, or died mid-capture) and read
/// errors end the reader silently — the stop path already has the
/// samples, and a mid-capture death just yields a shorter clip
/// (the frontend's empty check catches a wholly silent one).
#[cfg(target_os = "linux")]
fn pw_record_reader(mut stdout: ChildStdout, chunk_tx: Sender<Vec<i16>>) {
    let mut buf = [0u8; 4096];
    let mut carry: Option<u8> = None;
    let mut samples: Vec<i16> = Vec::with_capacity(2048);
    loop {
        match stdout.read(&mut buf) {
            Ok(0) => break,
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
                if chunk_tx.send(std::mem::take(&mut samples)).is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

/// Build the input stream for the device's default config, in
/// whichever sample format the device reports. Each branch
/// converts its samples to s16 and sends one PCM chunk per buffer;
/// the error callback reports a failure once (a failed send is
/// ignored — the thread dropped the session already).
#[cfg(not(target_os = "linux"))]
fn build_input_stream(
    device: &rodio::cpal::Device,
    config: &rodio::cpal::SupportedStreamConfig,
    chunk_tx: Sender<Vec<i16>>,
    error_tx: Sender<()>,
) -> Result<Stream, String> {
    let stream_config = config.config();
    match config.sample_format() {
        SampleFormat::F32 => device
            .build_input_stream(
                &stream_config,
                move |data: &[f32], _: &InputCallbackInfo| {
                    let chunk: Vec<i16> = data
                        .iter()
                        .map(|&s| (s.clamp(-1.0, 1.0) * 32767.0) as i16)
                        .collect();
                    let _ = chunk_tx.send(chunk);
                },
                stream_error_callback(error_tx),
                None,
            )
            .map_err(|e| format!("cannot open the microphone: {e}")),
        SampleFormat::I16 => device
            .build_input_stream(
                &stream_config,
                move |data: &[i16], _: &InputCallbackInfo| {
                    let _ = chunk_tx.send(data.to_vec());
                },
                stream_error_callback(error_tx),
                None,
            )
            .map_err(|e| format!("cannot open the microphone: {e}")),
        SampleFormat::U16 => device
            .build_input_stream(
                &stream_config,
                move |data: &[u16], _: &InputCallbackInfo| {
                    let chunk: Vec<i16> = data
                        .iter()
                        .map(|&s| (s as i32 - 32768) as i16)
                        .collect();
                    let _ = chunk_tx.send(chunk);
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

/// The cpal error callback: report a stream failure once.
#[cfg(not(target_os = "linux"))]
fn stream_error_callback(error_tx: Sender<()>) -> impl FnMut(StreamError) {
    move |_| {
        let _ = error_tx.send(());
    }
}

/// Start capturing the microphone for a voice message on the
/// selected mic. `mic_id` is the stored pick (`None` = the system
/// default — the JS side sends `null` for it, camelCase `micId`).
/// A running capture restarts on the newly picked device.
#[tauri::command]
pub fn start_voice_capture(
    mic_id: Option<String>,
    manager: tauri::State<'_, VoiceCaptureManager>,
) -> Result<(), String> {
    manager.start(mic_id)
}

/// Stop capturing and return the clip (raw s16le PCM as base64,
/// the sample rate, and the duration). Errors when no capture is
/// running, or when nothing was captured.
#[tauri::command]
pub fn stop_voice_capture(
    manager: tauri::State<'_, VoiceCaptureManager>,
) -> Result<CapturedClip, String> {
    manager.stop()
}

/// Drop a running capture without returning it. Infallible — the
/// frontend fires it on Cancel and on unmount without awaiting.
#[tauri::command]
pub fn cancel_voice_capture(manager: tauri::State<'_, VoiceCaptureManager>) {
    manager.cancel();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_duration_comes_from_the_sample_count() {
        assert_eq!(clip_duration_ms(0, 8000), 0);
        assert_eq!(clip_duration_ms(8000, 8000), 1000);
        assert_eq!(clip_duration_ms(12000, 8000), 1500);
        assert_eq!(clip_duration_ms(48000, 48000), 1000);
    }

    #[test]
    fn s16_round_trips_through_base64() {
        let samples: Vec<i16> = vec![0, 16384, -16384, 32767, -32768];
        let mut bytes = Vec::with_capacity(samples.len() * 2);
        for sample in &samples {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        let encoded = STANDARD.encode(&bytes);
        let decoded = STANDARD.decode(&encoded).expect("base64 decodes");
        assert_eq!(decoded, bytes);
        let back: Vec<i16> = decoded
            .chunks_exact(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        assert_eq!(back, samples);
    }
}
