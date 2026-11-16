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
// One clip at a time: a single `Sink` lives in the managed state; a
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
// No network, no telemetry — local playback only.

use std::io::Cursor;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rodio::source::Source;
use rodio::{Decoder, OutputStream, OutputStreamBuilder, Sink};
use serde::Serialize;

/// Largest clip accepted (decoded bytes). Voice messages are far
/// smaller; the cap keeps a corrupt or hostile invoke from
/// allocating unbounded memory.
const MAX_CLIP_BYTES: usize = 64 * 1024 * 1024;

/// The one voice player for the whole app (managed state).
pub struct AudioPlayer {
    inner: Mutex<AudioPlayerInner>,
}

struct AudioPlayerInner {
    /// The output stream — kept alive for the session, since dropping
    /// it ends playback and invalidates the sink.
    stream: Option<OutputStream>,
    /// The live sink (playing or paused), if any.
    sink: Option<Sink>,
}

impl AudioPlayer {
    pub fn new() -> Self {
        AudioPlayer {
            inner: Mutex::new(AudioPlayerInner {
                stream: None,
                sink: None,
            }),
        }
    }

    /// The inner state, recovering from a poisoned lock (a command
    /// that panicked mid-play must not wedge every later call).
    fn lock_inner(&self) -> MutexGuard<'_, AudioPlayerInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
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
/// plain `Err`, never a panic. The JS side sends camelCase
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
    if bytes.is_empty() {
        return Err("audio clip is empty".to_string());
    }
    if bytes.len() > MAX_CLIP_BYTES {
        return Err("audio clip is too large".to_string());
    }
    // Decode BEFORE taking the lock and dropping the old sink: a
    // failed decode leaves the current clip playing.
    let byte_len = bytes.len() as u64;
    let decoder = Decoder::builder()
        .with_data(Cursor::new(bytes))
        .with_byte_len(byte_len)
        .with_seekable(true)
        .build()
        .map_err(|e| format!("cannot decode this audio file: {e}"))?;
    let duration_ms = decoder
        .total_duration()
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let mut inner = player.lock_inner();
    // Stop the old clip first (dropping its sink stops its sounds).
    inner.sink = None;
    // Open the device lazily (the fallible step).
    if inner.stream.is_none() {
        match OutputStreamBuilder::open_default_stream() {
            Ok(stream) => inner.stream = Some(stream),
            Err(e) => return Err(format!("cannot open the audio device: {e}")),
        }
    }
    let Some(stream) = inner.stream.as_ref() else {
        return Err("cannot open the audio device".to_string());
    };
    let sink = Sink::connect_new(&stream.mixer());
    sink.append(decoder);
    // A failed start seek is not a failed play: the clip starts from
    // the beginning and the frontend's position poll corrects the
    // playhead within a tick.
    if start_ms > 0 {
        let _ = sink.try_seek(Duration::from_millis(start_ms));
    }
    sink.play();
    inner.sink = Some(sink);
    Ok(AudioPlayInfo { duration_ms })
}

/// Pause the live clip (no-op when nothing is playing).
#[tauri::command]
pub fn audio_pause(player: tauri::State<'_, AudioPlayer>) {
    let inner = player.lock_inner();
    if let Some(sink) = inner.sink.as_ref() {
        sink.pause();
    }
}

/// Resume a paused clip (no-op when nothing is paused).
#[tauri::command]
pub fn audio_resume(player: tauri::State<'_, AudioPlayer>) {
    let inner = player.lock_inner();
    if let Some(sink) = inner.sink.as_ref() {
        sink.play();
    }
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
    let inner = player.lock_inner();
    if let Some(sink) = inner.sink.as_ref() {
        sink.try_seek(Duration::from_millis(position_ms))
            .map_err(|e| format!("cannot seek this clip: {e}"))?;
    }
    Ok(())
}

/// Stop the live clip, if any (dropping the sink stops its sounds).
/// Infallible — the frontend fires it on unmount without awaiting.
#[tauri::command]
pub fn audio_stop(player: tauri::State<'_, AudioPlayer>) {
    player.lock_inner().sink = None;
}

/// The live clip's playhead, and whether it has finished. No sink
/// means finished (the frontend ends the clip if the player lost
/// it). Infallible — a position poll must never error the clip.
#[tauri::command]
pub fn audio_position(player: tauri::State<'_, AudioPlayer>) -> AudioPosition {
    let inner = player.lock_inner();
    match inner.sink.as_ref() {
        Some(sink) => AudioPosition {
            position_ms: sink.get_pos().as_millis() as u64,
            ended: sink.empty(),
        },
        None => AudioPosition {
            position_ms: 0,
            ended: true,
        },
    }
}
