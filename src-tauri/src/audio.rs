// Voice-message playback — a native rodio player, NOT the webview.
//
// Why: both webview audio paths failed on device. Web Audio could
// never start a device ("Failed to start the audio device" — the
// AudioContext stayed suspended), and the `<audio>` element then
// froze the whole app at `play()`: no error event, no rejection, the
// UI thread stuck inside the native media call until force-quit.
// rodio (cpal + symphonia) drives the OS audio device directly from
// Rust, bypassing the webview's media pipeline entirely.
//
// Thread ownership (why the player looks like this): rodio's
// `OutputStream` is NOT `Send` on macOS — cpal's CoreAudio backend
// wraps a `Box<dyn FnMut()>` property-listener callback that cannot
// cross threads — so managed state holding the stream fails Tauri's
// `Send + Sync` bound (E0277) and CI refuses to build. The stream
// and sink therefore live on ONE dedicated audio thread that owns
// them for the app's lifetime; no rodio type ever crosses a thread
// boundary. The Tauri-managed `AudioPlayer` holds only `Send +
// Sync` types by construction — a mutex-guarded command-channel
// sender and shared atomics for the playhead — and the commands
// talk to the thread with plain data (bytes, u64s) over std mpsc
// channels, with per-request oneshot replies where a result is
// needed.
//
// One clip at a time: a single `Sink` lives on the audio thread; a
// new play drops the old sink (dropping a sink stops its sounds).
// The output stream opens lazily on the first play and is kept for
// the session — opening the device is the fallible step, and a
// failure there is a plain `Err` to the frontend (which falls back
// to the system player), never a panic and never a hang. Tauri runs
// these sync commands on a thread pool, so even a slow device open
// cannot stall the webview.
//
// The frontend sends the clip's bytes as base64url (the same
// encoding as the attachment chunks): a decoded AMR clip arrives as
// a WAV encoding of its PCM (the WASM decode stays in JS), native
// formats arrive as the original file bytes, and rodio's symphonia
// decoder handles both. Seeking needs a seekable source with a known
// length, so the decoder is built with the byte length and
// `seekable` set (rodio 0.21: `Decoder::builder()`).
//
// The call ringtone (`ringtone.rs`) shares this thread and output
// stream through a second sink (`StartRingtone` / `StopRingtone`):
// the same thread-ownership rule applies, and the ringtone never
// touches the voice sink or the playhead atomics.
//
// The speaker test (Settings → Advanced, "Test call audio") also
// runs here (`TestSpeaker`): the test plays on the SELECTED
// speaker, which may not be the default device the voice stream is
// on. On macOS/Windows it opens its OWN rodio stream and sink from
// the chosen cpal device (`OutputStreamBuilder::from_device`) and
// keeps it for repeat tests on the same device; on Linux the pick
// is a PipeWire sink node name, which rodio cannot open, so the
// beep goes through `pw-play` instead (see
// `test_speaker_pw_play`). The beep is a 1 s 880 Hz sine,
// pre-rendered (into a `SamplesBuffer` like the ringtone on the
// rodio path — never a chained source, rodio 0.21 has no `Source`
// impl for `std::iter::Chain`; into raw s16 samples for `pw-play`).
// A repeat test restarts the beep; a device that can't be opened
// is a plain `Err` to the frontend, which shows it in the section.
//
// No network, no telemetry — local playback only.

use std::f32::consts::TAU;
use std::io::Cursor;
#[cfg(target_os = "linux")]
use std::io::Write;
#[cfg(target_os = "linux")]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
#[cfg(not(target_os = "linux"))]
use crate::devices::find_output_device_by_name;
use crate::ringtone::ringtone_source;
#[cfg(not(target_os = "linux"))]
use rodio::buffer::SamplesBuffer;
use rodio::source::Source;
use rodio::{Decoder, OutputStream, OutputStreamBuilder, Sink};
use serde::Serialize;

/// Largest clip accepted (decoded bytes). Voice messages are far
/// smaller; the cap keeps a corrupt or hostile invoke from
/// allocating unbounded memory. Shared with the runtime video
/// player (`media.rs`), which caps its decoded audio track at the
/// same size before handing it to `play_bytes`.
pub(crate) const MAX_CLIP_BYTES: usize = 64 * 1024 * 1024;

/// How long a command waits for the audio thread to answer a
/// request (play / seek). Inside the frontend's 10 s play timeout,
/// so a stuck thread errors out before the frontend gives up and
/// fires `audio_stop`.
const REPLY_TIMEOUT: Duration = Duration::from_secs(8);

/// How often the audio thread wakes to refresh the playhead
/// atomics when no command arrives. The frontend polls
/// `audio_position` every 250 ms, so a 50 ms tick keeps the
/// reported playhead fresh without spinning.
const TICK_INTERVAL: Duration = Duration::from_millis(50);

/// A request for the audio thread. Plain data only — no rodio type
/// crosses the channel, which is what keeps `AudioPlayer` Send +
/// Sync. Requests that need an answer carry a oneshot reply sender.
enum AudioCommand {
    Play {
        bytes: Vec<u8>,
        start_ms: u64,
        /// The decoded duration in ms, or an error string.
        reply: Sender<Result<u64, String>>,
    },
    Pause,
    Resume,
    Seek {
        position_ms: u64,
        reply: Sender<Result<(), String>>,
    },
    Stop,
    /// Start the call ringtone (a second sink on this thread — see
    /// `ringtone.rs`). Fire-and-forget: no reply, a device-open
    /// failure is silent (no ring, no error to the frontend).
    StartRingtone,
    StopRingtone,
    /// Play the speaker-test beep on the selected speaker: `None`
    /// is the system default, `Some(name)` a device from
    /// `list_audio_devices`. Answered (unlike the ringtone — the
    /// section shows the error when the device can't be opened).
    TestSpeaker {
        speaker_id: Option<String>,
        reply: Sender<Result<(), String>>,
    },
}

/// The one voice player for the whole app (managed state).
///
/// Holds ONLY `Send + Sync` types by construction: the command
/// channel sender behind a mutex (`Mutex<Sender<T>>` is Send +
/// Sync whenever `T: Send`, regardless of whether bare `Sender`
/// implements `Sync`), and shared atomics for the playhead. The
/// rodio stream and sink live on the dedicated audio thread
/// spawned in `new()` and never leave it.
///
/// Clone is cheap (everything is `Arc`) — the runtime video player
/// (`media.rs`) clones the player to hold it across an `.await` (a
/// Tauri async command cannot borrow `State` across an await).
#[derive(Clone)]
pub struct AudioPlayer {
    tx: Arc<Mutex<Sender<AudioCommand>>>,
    /// The live clip's playhead in ms, refreshed by the audio
    /// thread (0 when nothing is playing).
    position_ms: Arc<AtomicU64>,
    /// True when nothing is playing or the clip has finished.
    ended: Arc<AtomicBool>,
}

impl AudioPlayer {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<AudioCommand>();
        let position_ms = Arc::new(AtomicU64::new(0));
        let ended = Arc::new(AtomicBool::new(true));
        let thread_position = position_ms.clone();
        let thread_ended = ended.clone();
        // The one audio thread, spawned exactly once: it owns the
        // rodio stream and sink for the app's lifetime. A spawn
        // failure is not fatal — the receiver drops with the
        // closure, so every later command degrades to the
        // "audio thread stopped" error / no-op instead of panicking.
        let _ = std::thread::Builder::new()
            .name("relay-audio".to_string())
            .spawn(move || audio_thread(rx, thread_position, thread_ended));
        AudioPlayer {
            tx: Arc::new(Mutex::new(tx)),
            position_ms,
            ended,
        }
    }

    /// Send a command to the audio thread, recovering from a
    /// poisoned lock (a command that panicked mid-send must not
    /// wedge every later call). `Err(())` when the thread is gone
    /// (its receiver dropped).
    fn send(&self, cmd: AudioCommand) -> Result<(), ()> {
        let tx = self
            .tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        tx.send(cmd).map_err(|_| ())
    }

    /// Play raw bytes from Rust-internal code: the runtime video
    /// player hands ffmpeg-decoded WAV straight in — no JS round
    /// trip, no base64. Same empty / cap / reply-timeout behavior
    /// as `audio_play`, which is a thin wrapper over this. Returns
    /// the decoded duration in ms (0 when the decoder could not
    /// determine one).
    pub(crate) fn play_bytes(&self, bytes: Vec<u8>, start_ms: u64) -> Result<u64, String> {
        if bytes.is_empty() {
            return Err("audio clip is empty".to_string());
        }
        if bytes.len() > MAX_CLIP_BYTES {
            return Err("audio clip is too large".to_string());
        }
        let (reply_tx, reply_rx) = mpsc::channel::<Result<u64, String>>();
        self.send(AudioCommand::Play {
            bytes,
            start_ms,
            reply: reply_tx,
        })
        .map_err(|_| "the audio thread stopped".to_string())?;
        match reply_rx.recv_timeout(REPLY_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err("the audio thread did not answer".to_string())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("the audio thread stopped".to_string())
            }
        }
    }

    /// Stop the live clip from Rust-internal code (same as
    /// `audio_stop`).
    pub(crate) fn stop(&self) {
        let _ = self.send(AudioCommand::Stop);
    }

    /// Start the call ringtone from Rust-internal code (same as
    /// `start_ringtone` — see `ringtone.rs`).
    pub(crate) fn start_ringtone(&self) {
        let _ = self.send(AudioCommand::StartRingtone);
    }

    /// Stop the call ringtone from Rust-internal code (same as
    /// `stop_ringtone`).
    pub(crate) fn stop_ringtone(&self) {
        let _ = self.send(AudioCommand::StopRingtone);
    }

    /// Play the speaker-test beep on the selected speaker (`None`
    /// = the system default). Same reply-timeout behavior as
    /// `play_bytes`: the reply arrives once the beep is playing
    /// (not when it ends — the frontend re-enables the button on
    /// its own timer). Errors when the device is gone or can't be
    /// opened — the section shows the reason.
    pub(crate) fn test_speaker(&self, speaker_id: Option<String>) -> Result<(), String> {
        let (reply_tx, reply_rx) = mpsc::channel::<Result<(), String>>();
        self.send(AudioCommand::TestSpeaker {
            speaker_id,
            reply: reply_tx,
        })
        .map_err(|_| "the audio thread stopped".to_string())?;
        match reply_rx.recv_timeout(REPLY_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err("the audio thread did not answer".to_string())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("the audio thread stopped".to_string())
            }
        }
    }
}

/// The speaker-test beep: a 1 s 880 Hz sine at moderate volume,
/// pre-rendered into a buffer (see the header note — never a
/// chained source). 880 Hz × 1 s is exactly 880 cycles, so the
/// beep starts and ends at a zero crossing: no click at either end.
const TEST_BEEP_SAMPLE_RATE: u32 = 48_000;
const TEST_BEEP_HZ: f32 = 880.0;
const TEST_BEEP_MS: u32 = 1000;
const TEST_BEEP_VOLUME: f32 = 0.4;

#[cfg(not(target_os = "linux"))]
fn test_beep_source() -> SamplesBuffer {
    let n = (TEST_BEEP_MS as usize * TEST_BEEP_SAMPLE_RATE as usize) / 1000;
    let samples: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f32 / TEST_BEEP_SAMPLE_RATE as f32;
            (TAU * TEST_BEEP_HZ * t).sin() * TEST_BEEP_VOLUME
        })
        .collect();
    SamplesBuffer::new(1, TEST_BEEP_SAMPLE_RATE, samples)
}

/// The same beep as raw s16le mono samples (Linux): `pw-play`
/// reads raw audio from stdin, so the tone is rendered as integers
/// instead of rodio's f32 buffer. Same 1 s / 880 Hz / volume, same
/// zero crossings at both ends.
#[cfg(target_os = "linux")]
fn test_beep_samples() -> Vec<i16> {
    let n = (TEST_BEEP_MS as usize * TEST_BEEP_SAMPLE_RATE as usize) / 1000;
    (0..n)
        .map(|i| {
            let t = i as f32 / TEST_BEEP_SAMPLE_RATE as f32;
            ((TAU * TEST_BEEP_HZ * t).sin() * TEST_BEEP_VOLUME * i16::MAX as f32)
                as i16
        })
        .collect()
}

/// Play the speaker-test beep through `pw-play` (Linux): the pick
/// is a PipeWire sink node name (see `devices.rs`), and rodio
/// cannot open a PipeWire node — so the rendered tone is piped as
/// raw s16le mono to `pw-play --raw --format=s16 --rate=48000
/// --channels=1 --target=<sink> -` (`None` omits `--target` and
/// plays on the default sink). The write runs on a detached thread
/// so the audio thread never blocks on playback; the thread waits
/// for the child afterwards, so no zombie is left. `Ok` once the
/// child spawned — the beep plays from there.
#[cfg(target_os = "linux")]
fn test_speaker_pw_play(speaker_id: Option<String>) -> Result<(), String> {
    let mut cmd = Command::new("pw-play");
    cmd.args(["--raw", "--format=s16", "--rate=48000", "--channels=1"]);
    if let Some(node) = speaker_id.as_deref().filter(|name| !name.is_empty()) {
        cmd.arg(format!("--target={node}"));
    }
    cmd.arg("-").stdin(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|_| {
        "the speaker test needs PipeWire (pw-play was not found)".to_string()
    })?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "cannot play on that speaker".to_string())?;
    let samples = test_beep_samples();
    std::thread::Builder::new()
        .name("relay-speaker-test".to_string())
        .spawn(move || {
            let mut bytes = Vec::with_capacity(samples.len() * 2);
            for sample in samples {
                bytes.extend_from_slice(&sample.to_le_bytes());
            }
            let _ = stdin.write_all(&bytes);
            drop(stdin);
            let _ = child.wait();
        })
        .map_err(|_| "cannot play on that speaker".to_string())?;
    Ok(())
}

/// The audio thread's main loop: the ONLY place rodio types exist.
/// It owns the output stream (opened lazily on first play, kept for
/// the session) and the live sink, and refreshes the shared
/// playhead atomics after every command and on every tick. When the
/// managed state is dropped (app shutdown) the command channel
/// disconnects and the loop exits cleanly — no panic.
fn audio_thread(
    rx: Receiver<AudioCommand>,
    position_ms: Arc<AtomicU64>,
    ended: Arc<AtomicBool>,
) {
    let mut stream: Option<OutputStream> = None;
    let mut sink: Option<Sink> = None;
    // The call ringtone's sink (see `ringtone.rs`): separate from
    // the voice sink, so a ringing call never cuts off a playing
    // voice message, and the playhead tick only ever reads the
    // voice sink.
    let mut ringtone_sink: Option<Sink> = None;
    // The speaker test's own stream + sink (see the header note):
    // the stream is tagged with the device id it was opened on
    // (`None` = the system default), so a repeat test on the same
    // device reuses it and a test on another device reopens.
    let mut test_stream: Option<(Option<String>, OutputStream)> = None;
    let mut test_sink: Option<Sink> = None;
    loop {
        match rx.recv_timeout(TICK_INTERVAL) {
            Ok(cmd) => {
                handle_command(
                    cmd,
                    &mut stream,
                    &mut sink,
                    &mut ringtone_sink,
                    &mut test_stream,
                    &mut test_sink,
                    &position_ms,
                    &ended,
                );
                tick(&sink, &position_ms, &ended);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                tick(&sink, &position_ms, &ended);
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}

/// Refresh the shared playhead from the live sink: the playhead in
/// ms and whether the clip has finished (the sink drained). No sink
/// means finished, exactly as `audio_position` reported before the
/// thread split. A paused clip keeps its sink, so its playhead
/// still reports; a finished clip is NOT dropped — it keeps
/// reporting its end position with `ended` true.
fn tick(sink: &Option<Sink>, position_ms: &AtomicU64, ended: &AtomicBool) {
    match sink {
        Some(sink) => {
            position_ms.store(sink.get_pos().as_millis() as u64, Ordering::Relaxed);
            ended.store(sink.empty(), Ordering::Relaxed);
        }
        None => {
            position_ms.store(0, Ordering::Relaxed);
            ended.store(true, Ordering::Relaxed);
        }
    }
}

/// Handle one command on the audio thread. Replies are best-effort
/// (`let _ =`): a command thread that timed out already dropped its
/// receiver, and a failed reply send must never panic the thread.
fn handle_command(
    cmd: AudioCommand,
    stream: &mut Option<OutputStream>,
    sink: &mut Option<Sink>,
    ringtone_sink: &mut Option<Sink>,
    test_stream: &mut Option<(Option<String>, OutputStream)>,
    test_sink: &mut Option<Sink>,
    position_ms: &AtomicU64,
    ended: &AtomicBool,
) {
    match cmd {
        AudioCommand::Play {
            bytes,
            start_ms,
            reply,
        } => {
            // Decode BEFORE dropping the old sink: a failed decode
            // leaves the current clip playing.
            let byte_len = bytes.len() as u64;
            let decoder = match Decoder::builder()
                .with_data(Cursor::new(bytes))
                .with_byte_len(byte_len)
                .with_seekable(true)
                .build()
            {
                Ok(decoder) => decoder,
                Err(e) => {
                    let _ = reply.send(Err(format!("cannot decode this audio file: {e}")));
                    return;
                }
            };
            let duration_ms = decoder
                .total_duration()
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            // Stop the old clip first (dropping its sink stops its
            // sounds).
            *sink = None;
            // Open the device lazily (the fallible step).
            if stream.is_none() {
                match OutputStreamBuilder::open_default_stream() {
                    Ok(new_stream) => *stream = Some(new_stream),
                    Err(e) => {
                        let _ = reply.send(Err(format!("cannot open the audio device: {e}")));
                        return;
                    }
                }
            }
            let Some(stream) = stream.as_ref() else {
                let _ = reply.send(Err("cannot open the audio device".to_string()));
                return;
            };
            let new_sink = Sink::connect_new(&stream.mixer());
            new_sink.append(decoder);
            // A failed start seek is not a failed play: the clip
            // starts from the beginning and the frontend's position
            // poll corrects the playhead within a tick.
            if start_ms > 0 {
                let _ = new_sink.try_seek(Duration::from_millis(start_ms));
            }
            new_sink.play();
            *sink = Some(new_sink);
            // Refresh the atomics BEFORE replying, so a position
            // poll right after the play resolves never sees the
            // previous clip's playhead.
            tick(sink, position_ms, ended);
            let _ = reply.send(Ok(duration_ms));
        }
        AudioCommand::Pause => {
            if let Some(sink) = sink.as_ref() {
                sink.pause();
            }
        }
        AudioCommand::Resume => {
            if let Some(sink) = sink.as_ref() {
                sink.play();
            }
        }
        AudioCommand::Seek {
            position_ms,
            reply,
        } => {
            let result = match sink.as_ref() {
                Some(sink) => sink
                    .try_seek(Duration::from_millis(position_ms))
                    .map_err(|e| format!("cannot seek this clip: {e}")),
                None => Ok(()),
            };
            let _ = reply.send(result);
        }
        AudioCommand::Stop => {
            // Dropping the sink stops its sounds; the tick right
            // after this resets the atomics to (0, true).
            *sink = None;
        }
        AudioCommand::StartRingtone => {
            // A new ring replaces the old one (dropping its sink
            // stops its sounds) — a repeat start just restarts the
            // tone. Shares the voice player's output stream: the
            // device opens lazily here too, and a failure is
            // silent — no ring, no error to the frontend — a failed
            // ringtone must never break the call UI.
            *ringtone_sink = None;
            if stream.is_none() {
                match OutputStreamBuilder::open_default_stream() {
                    Ok(new_stream) => *stream = Some(new_stream),
                    Err(_) => return,
                }
            }
            let Some(stream) = stream.as_ref() else {
                return;
            };
            let new_sink = Sink::connect_new(&stream.mixer());
            new_sink.append(ringtone_source());
            new_sink.play();
            *ringtone_sink = Some(new_sink);
        }
        AudioCommand::StopRingtone => {
            // Dropping the sink stops its sounds.
            *ringtone_sink = None;
        }
        AudioCommand::TestSpeaker { speaker_id, reply } => {
            // Linux: the pick is a PipeWire sink node name, which
            // rodio cannot open — the beep goes through `pw-play`
            // (see `test_speaker_pw_play`). A repeat test spawns a
            // second beep; the old one keeps playing to its end
            // (1 s), which is the same behaviour as the rodio path
            // restarting its sink.
            #[cfg(target_os = "linux")]
            {
                // The rodio test stream/sink are unused on Linux
                // (pw-play owns playback) — the refs keep the
                // `handle_command` params live.
                let _ = (test_stream, test_sink);
                let _ = reply.send(test_speaker_pw_play(speaker_id));
            }
            // The rodio path (macOS/Windows only — it must be
            // cfg-gated OUT on Linux, not just unreachable past a
            // Linux early return: rustc still type-checks
            // unreachable code, and `find_output_device_by_name`
            // / `test_beep_source` do not exist on Linux. A repeat
            // test restarts the beep (dropping its sink stops its
            // sounds). The stream is reused when it was opened on
            // this same device; a different pick reopens.
            #[cfg(not(target_os = "linux"))]
            {
                *test_sink = None;
                let reuse =
                    matches!(test_stream.as_ref(), Some((id, _)) if *id == speaker_id);
                if !reuse {
                    *test_stream = None;
                    let opened = match speaker_id.as_deref() {
                        Some(name) => match find_output_device_by_name(name) {
                            Some(device) => OutputStreamBuilder::from_device(device)
                                .and_then(|builder| builder.open_stream_or_fallback())
                                .map_err(|e| format!("cannot open that speaker: {e}")),
                            None => Err(
                                "that speaker isn't connected anymore".to_string()
                            ),
                        },
                        None => OutputStreamBuilder::open_default_stream()
                            .map_err(|e| format!("cannot open the audio device: {e}")),
                    };
                    match opened {
                        Ok(new_stream) => *test_stream = Some((speaker_id, new_stream)),
                        Err(message) => {
                            let _ = reply.send(Err(message));
                            return;
                        }
                    }
                }
                let Some((_, stream)) = test_stream.as_ref() else {
                    let _ = reply.send(Err("cannot open the audio device".to_string()));
                    return;
                };
                let new_sink = Sink::connect_new(&stream.mixer());
                new_sink.append(test_beep_source());
                new_sink.play();
                *test_sink = Some(new_sink);
                // The reply lands once the beep is playing, not when it
                // ends — the frontend re-enables the button on its own
                // timer. The finished sink stays until the next test
                // (dropping it early would cut the beep short).
                let _ = reply.send(Ok(()));
            }
        }
    }
}

/// What `audio_play` reports back: the decoded duration in ms, or 0
/// when the decoder could not determine one (the frontend keeps its
/// own duration as authoritative and only fills in from this).
#[derive(Serialize)]
pub struct AudioPlayInfo {
    duration_ms: u64,
}

/// What `audio_position` reports: the playhead in ms, and whether
/// the clip has finished (the sink drained).
#[derive(Serialize)]
pub struct AudioPosition {
    position_ms: u64,
    ended: bool,
}

/// Play a clip: decode `data_base64url` (WAV bytes for a decoded AMR
/// clip, the original file bytes otherwise) and start it at
/// `start_ms`. Stops whatever is playing first. Errors when the
/// bytes are not base64url, the clip is too large, the audio device
/// cannot be opened, or the bytes do not decode — every failure is a
/// plain `Err`, never a panic. The base64url check runs here
/// (cheap plain-data validation); the empty / size checks run in
/// `play_bytes`, and the decode and playback run on the audio
/// thread, which decodes before dropping the old sink so a bad clip
/// leaves the current one playing. The JS side sends camelCase
/// `dataBase64url` / `startMs`.
#[tauri::command]
pub fn audio_play(
    data_base64url: String,
    start_ms: u64,
    player: tauri::State<'_, AudioPlayer>,
) -> Result<AudioPlayInfo, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(data_base64url.as_bytes())
        .map_err(|_| "audio data is not valid base64url".to_string())?;
    let duration_ms = player.play_bytes(bytes, start_ms)?;
    Ok(AudioPlayInfo { duration_ms })
}

/// Pause the live clip (no-op when nothing is playing).
#[tauri::command]
pub fn audio_pause(player: tauri::State<'_, AudioPlayer>) {
    let _ = player.send(AudioCommand::Pause);
}

/// Resume a paused clip (no-op when nothing is paused).
#[tauri::command]
pub fn audio_resume(player: tauri::State<'_, AudioPlayer>) {
    let _ = player.send(AudioCommand::Resume);
}

/// Seek the live clip to `position_ms` (no-op when nothing is
/// playing). A seek the decoder cannot do (an unseekable format)
/// errors — the frontend treats that as non-fatal and keeps the old
/// playhead. The JS side sends camelCase `positionMs`.
#[tauri::command]
pub fn audio_seek(
    position_ms: u64,
    player: tauri::State<'_, AudioPlayer>,
) -> Result<(), String> {
    let (reply_tx, reply_rx) = mpsc::channel::<Result<(), String>>();
    player
        .send(AudioCommand::Seek {
            position_ms,
            reply: reply_tx,
        })
        .map_err(|_| "the audio thread stopped".to_string())?;
    match reply_rx.recv_timeout(REPLY_TIMEOUT) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            Err("the audio thread did not answer".to_string())
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("the audio thread stopped".to_string())
        }
    }
}

/// Stop the live clip, if any (dropping the sink stops its sounds).
/// Infallible — the frontend fires it on unmount without awaiting.
#[tauri::command]
pub fn audio_stop(player: tauri::State<'_, AudioPlayer>) {
    player.stop();
}

/// The live clip's playhead, and whether it has finished. No sink
/// means finished (the frontend ends the clip if the player lost
/// it). Infallible — a position poll must never error the clip.
/// Reads the atomics the audio thread refreshes (no channel
/// round-trip), so a poll is cheap even at 4 Hz.
#[tauri::command]
pub fn audio_position(player: tauri::State<'_, AudioPlayer>) -> AudioPosition {
    AudioPosition {
        position_ms: player.position_ms.load(Ordering::Relaxed),
        ended: player.ended.load(Ordering::Relaxed),
    }
}

/// Play the speaker-test beep (Settings → Advanced, "Test call
/// audio"): a 1 s 880 Hz sine on the selected speaker. `speaker_id`
/// is the stored pick (`None` = the system default — the JS side
/// sends `null` for it, camelCase `speakerId`). Resolves once the
/// beep is playing, not when it ends; errors when the device is
/// gone or can't be opened, and the section shows the reason.
#[tauri::command]
pub fn test_speaker(
    speaker_id: Option<String>,
    player: tauri::State<'_, AudioPlayer>,
) -> Result<(), String> {
    player.test_speaker(speaker_id)
}
