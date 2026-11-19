// Runtime video playback — decoding clips the webview cannot play.
//
// MMS videos are typically 3GP holding H.263 video + AMR-NB audio,
// which no OS webview plays (WebKitGTK, WebView2, WKWebView alike),
// so the frontend cannot use a `<video>` element for them. The fix
// is fully self-contained: a minimal ffmpeg is bundled as a Tauri
// sidecar (`externalBin`, see `sidecar()` below) and does the
// decoding at runtime — nothing is written to disk, nothing is
// remuxed, and there is NO fallback to a system ffmpeg (the app
// must work with zero reliance on anything the user installs).
//
// Two paths, decided by `probe_media`:
// - "native": the codecs and container are webview-safe (h264 / vp8
//   / vp9 / av1 video, aac / mp3 / opus / vorbis / flac audio or no
//   audio, mp4 / m4v / mov / webm container) — the frontend plays it
//   in a `<video>` element and this module does nothing more.
// - "runtime": anything else with a video stream — `start_runtime`
//   decodes the audio track to WAV and plays it through the native
//   rodio player (`audio.rs` — the webview audio paths failed on
//   device, so audio never goes through Web Audio or `<audio>`),
//   while a second ffmpeg decodes the video to RGBA frames paced at
//   real time (`-re`) and a pump thread streams each frame to the
//   frontend over a Tauri `Channel` as `InvokeResponseBody::Raw`
//   (arrives in JS as an `ArrayBuffer`, no JSON, no base64) for
//   canvas rendering.
//
// Pause / resume / seek need no commands of their own: the frontend
// implements them as `stop_runtime` + `start_runtime` with
// `startAt` set to the position (from `audio_position` when the
// clip has audio). Seeking is respawn with `-ss` before `-i`.
//
// No ffprobe is shipped: `probe_media` parses `ffmpeg -i <file>`
// stderr instead. The codec names come from the demuxer, so the
// parse works even though the minimal ffmpeg lacks H.264/AAC
// decoders. Note `ffmpeg -i` exits 1 (no output file given) — the
// exit status is ignored; a parse with no video stream is the
// failure signal.
//
// Lifecycle: sessions live in managed `PlayerState`. Starting the
// same id replaces (kills) the old session; `stop_runtime` is
// idempotent. The pump thread reaps its child on exit (EOF, send
// failure, or kill), so no zombie or orphan ffmpeg lingers after a
// stop. There is no app-exit shutdown hook in `lib.rs` — none is
// needed: when the process dies the pipe's read end closes and
// ffmpeg exits on the broken pipe within one frame interval.
//
// Thumbnails: `extract_video_thumbnail` decodes ONE frame to JPEG
// for containers the webview must never probe (3GP — its probe
// froze the app — and anything outside MP4/WebM). The frontend
// keeps its native blob-capture path for MP4/WebM and calls this
// command for the rest (and as a fallback when the native probe
// fails). Same sidecar, same no-PATH rule; the whole command is
// bounded by a deadline and every failure is a plain `Err` the tile
// turns into its placeholder.
//
// TEMP-DIAG lines (see `diag.rs` — local-only, removed before
// release) mark probe results, a missing sidecar, and start
// failures, so device issues are diagnosable from the log.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::Manager;

use crate::audio::AudioPlayer;

/// The bundled ffmpeg sidecar's name — the `externalBin` entry in
/// `tauri.conf.json` is `binaries/ffmpeg`, and the bundler strips
/// the `-<target-triple>` suffix at build time, so the runtime file
/// is the bare name (`ffmpeg.exe` on Windows).
const SIDECAR_NAME: &str = "ffmpeg";

/// Fallback frame rate when the probe cannot read one from the
/// stream (the source rate is unknown, so a middle value).
const DEFAULT_FPS: f64 = 15.0;

/// Largest single RGBA frame accepted (width * height * 4). A 4K
/// frame is ~33 MB; anything past this is a corrupt probe or a
/// hostile invoke, not a message clip.
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// A WAV header is 44 bytes: a decode that produced no more than
/// that has no audio samples in it (no audio stream, or `-ss` past
/// the end of the track).
const WAV_HEADER_BYTES: usize = 44;

/// Longest side of an extracted thumbnail frame — the tiles are
/// ~90px wide, and the frontend's native capture caps at the same
/// width. Small sources are scaled UP to this (a 176px frame
/// upscaled is soft, but the tile downscales it again — the
/// payload stays small either way).
const THUMBNAIL_MAX_DIM: u32 = 320;

/// Largest JPEG accepted from the sidecar — a 320px frame is a few
/// tens of KB; anything past this is a corrupt decode, not a tile.
const MAX_THUMBNAIL_BYTES: usize = 512 * 1024;

/// Whole-command budget for thumbnail extraction, all attempts
/// included. The frontend races the invoke at 15 s, so this stays
/// below it — the Rust error should arrive before the frontend
/// gives up.
const THUMBNAIL_DEADLINE: Duration = Duration::from_secs(10);

/// Seek targets for the frame, in order: an early frame (the
/// opening frame of a phone clip is usually black), then the first
/// frame for a clip shorter than the first seek.
const THUMBNAIL_SEEKS: [f64; 2] = [0.1, 0.0];

/// Which playback path `probe_media` chose for a file.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Native,
    Runtime,
}

/// What `probe_media` reports back. Serialized camelCase for the
/// frontend: `{ kind, width, height, fps, durationSecs, hasAudio }`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPlan {
    kind: MediaKind,
    width: u32,
    height: u32,
    fps: f64,
    duration_secs: f64,
    has_audio: bool,
}

/// One live runtime playback session: the video child ffmpeg, the
/// flag the pump thread watches, and the probe metadata (kept for
/// diagnostics — written on start, read by a future diag dump).
#[allow(dead_code)]
struct Session {
    killed: Arc<AtomicBool>,
    /// Behind `Arc<Mutex<...>>` so both `stop_runtime` and the pump
    /// thread can kill + reap the child (whoever gets there first;
    /// a second kill/wait is a harmless ignored error).
    child: Arc<Mutex<Child>>,
    path: String,
    width: u32,
    height: u32,
    fps: f64,
    has_audio: bool,
}

impl Session {
    /// Signal the pump to exit, then kill the video child and reap
    /// it (no zombie). Safe on an already-exited child: `kill` and
    /// a second `wait` just error, and both errors are ignored.
    fn kill(&self) {
        self.killed.store(true, Ordering::Relaxed);
        let mut child = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Live runtime sessions, keyed by the frontend's session id.
/// Managed as `Arc<PlayerState>` (same pattern as `ChannelManager`
/// in `lib.rs`) so `start_runtime` can clone an owned handle across
/// its `.await` — a Tauri async command cannot borrow `State`
/// across an await. Holds only `Send + Sync` types: `Child` is
/// `Send`, and inside the `Mutex` that is all the bound needs.
pub struct PlayerState {
    sessions: Mutex<HashMap<String, Session>>,
}

impl PlayerState {
    pub fn new() -> Self {
        PlayerState {
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

/// One TEMP-DIAG line (see `diag.rs` — local-only, removed before
/// release). Silent when the data dir is unavailable.
fn diag(app: &tauri::AppHandle, message: &str) {
    crate::diag::log_line(app, "media", message);
}

/// Locate the bundled ffmpeg sidecar. Checked in order:
/// 1. next to the running executable — where the Tauri bundler puts
///    `externalBin` files on every platform (macOS
///    `Contents/MacOS/`, the Windows install dir, the Linux
///    AppImage's `usr/bin/`), with the target-triple suffix
///    stripped. This is the production hit; it is also exactly
///    where `tauri_plugin_shell`'s `sidecar()` looks
///    (`current_exe`'s parent dir), we just resolve it ourselves
///    with plain `std::process::Command` so no shell plugin (and
///    no new dependency) is needed.
/// 2. the resource dir (`app.path().resource_dir()` — a different
///    directory from the exe dir on Linux/macOS, so this is only a
///    defensive fallback for alternate layouts).
/// 3. `resource_dir/bin`.
/// 4. dev fallback: `src-tauri/binaries/` under
///    `CARGO_MANIFEST_DIR`, where the file still carries its
///    `-<target-triple>` suffix.
/// Never the system PATH — the app is self-contained by design, and
/// a missing sidecar is a plain error the frontend turns into the
/// system-player UI. Sources: the Tauri v2 sidecar guide
/// (v2.tauri.app/develop/sidecar — `externalBin` naming + the
/// triple suffix) and the bundler/shell-plugin behavior it rests
/// on (externalBin lands next to the exe, suffix stripped).
fn sidecar(app: &tauri::AppHandle, name: &str) -> Option<PathBuf> {
    // 1. next to the running executable.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if let Some(found) = find_in_dir(dir, name) {
                return Some(found);
            }
        }
    }
    // 2./3. the resource dir, and its `bin/` subdir.
    if let Ok(dir) = app.path().resource_dir() {
        if let Some(found) = find_in_dir(&dir, name) {
            return Some(found);
        }
        if let Some(found) = find_in_dir(&dir.join("bin"), name) {
            return Some(found);
        }
    }
    // 4. dev fallback: the triple-suffixed file as it sits in the repo.
    let dev_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
    find_in_dir(&dev_dir, name)
}

/// Find `name` in `dir`: the bare name first (`ffmpeg`, `ffmpeg.exe`
/// on Windows), then any triple-suffixed file (`ffmpeg-<triple>`).
fn find_in_dir(dir: &Path, name: &str) -> Option<PathBuf> {
    for candidate in candidate_names(name) {
        let path = dir.join(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(file_name) = file_name.to_str() else {
                continue;
            };
            if file_name
                .strip_prefix(name)
                .is_some_and(|rest| rest.starts_with('-'))
                && entry.path().is_file()
            {
                return Some(entry.path());
            }
        }
    }
    None
}

fn candidate_names(name: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        vec![format!("{name}.exe"), name.to_string()]
    }
    #[cfg(not(windows))]
    {
        vec![name.to_string()]
    }
}

/// The parsed `ffmpeg -i` output for one file. `None` from
/// `parse_probe` means no video stream was found.
struct ProbeInfo {
    video_codec: String,
    audio_codec: Option<String>,
    width: u32,
    height: u32,
    fps: f64,
    duration_secs: f64,
}

/// Parse `ffmpeg -i <file>` stderr (no ffprobe is shipped). The
/// lines that matter look like:
/// `  Duration: 00:00:09.54, start: 0.000000, bitrate: 123 kb/s`
/// `  Stream #0:1[0x2](und): Video: h263 (s263 / 0x33363273),
///   yuv420p, 176x144 [SAR 12:11 DAR 4:3], 108 kb/s, 10 fps,
///   10 tbr, 600 tbn (default)`
/// `  Stream #0:0[0x1](und): Audio: amr_nb (samr / 0x726D6173),
///   8000 Hz, mono, fltp, 12 kb/s (default)`
/// First video / first audio stream wins. A missing fps falls back
/// to the `tbr` value, then to `DEFAULT_FPS`; missing dimensions
/// fall back to 320x240; a missing duration is 0.
fn parse_probe(stderr: &str) -> Option<ProbeInfo> {
    let mut video_codec: Option<String> = None;
    let mut audio_codec: Option<String> = None;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut fps = 0.0f64;
    let mut tbr = 0.0f64;
    let mut duration_secs = 0.0f64;
    for line in stderr.lines() {
        if line.contains("Duration: ") && duration_secs == 0.0 {
            if let Some(parsed) = parse_duration(line) {
                duration_secs = parsed;
            }
        }
        if !line.contains("Stream #") {
            continue;
        }
        if let Some(rest) = line.split_once(": Video: ").map(|(_, rest)| rest) {
            if video_codec.is_none() {
                video_codec = Some(
                    rest.split_whitespace()
                        .next()
                        .unwrap_or("")
                        .to_string(),
                );
                let tokens: Vec<&str> = rest.split_whitespace().collect();
                for (i, token) in tokens.iter().enumerate() {
                    let clean = token.trim_end_matches(',');
                    // Dimensions: the one `WxH` token (`176x144`).
                    // The codec-tag token (`0x33363273)`) also
                    // contains an `x`, so both sides must be all
                    // digits — that is what rejects it.
                    if width == 0 {
                        if let Some((w, h)) = clean.split_once('x') {
                            if !w.is_empty()
                                && w.bytes().all(|b| b.is_ascii_digit())
                                && !h.is_empty()
                                && h.bytes().all(|b| b.is_ascii_digit())
                            {
                                if let (Ok(w), Ok(h)) =
                                    (w.parse::<u32>(), h.parse::<u32>())
                                {
                                    width = w;
                                    height = h;
                                }
                            }
                        }
                    }
                    // Frame rate: the number before `fps`, else
                    // before `tbr` (`10 fps`, `10 tbr`).
                    if (clean == "fps" || clean == "tbr") && i > 0 {
                        if let Ok(value) =
                            tokens[i - 1].trim_end_matches(',').parse::<f64>()
                        {
                            if clean == "fps" {
                                fps = value;
                            } else if tbr == 0.0 {
                                tbr = value;
                            }
                        }
                    }
                }
            }
        } else if let Some(rest) = line.split_once(": Audio: ").map(|(_, rest)| rest) {
            if audio_codec.is_none() {
                audio_codec = Some(
                    rest.split_whitespace()
                        .next()
                        .unwrap_or("")
                        .to_string(),
                );
            }
        }
    }
    let video_codec = video_codec?;
    let fps = if fps > 0.0 {
        fps
    } else if tbr > 0.0 {
        tbr
    } else {
        DEFAULT_FPS
    };
    Some(ProbeInfo {
        video_codec,
        audio_codec,
        width: if width > 0 { width } else { 320 },
        height: if height > 0 { height } else { 240 },
        fps: fps.clamp(1.0, 60.0),
        duration_secs,
    })
}

/// `Duration: 00:00:09.54, ...` -> seconds. `Duration: N/A` (and
/// any malformed line) is `None`.
fn parse_duration(line: &str) -> Option<f64> {
    let rest = line.split_once("Duration: ")?.1;
    let time = rest.split(',').next()?;
    let mut parts = time.split(':');
    let hours: f64 = parts.next()?.parse().ok()?;
    let minutes: f64 = parts.next()?.parse().ok()?;
    let seconds: f64 = parts.next()?.parse().ok()?;
    Some(hours * 3600.0 + minutes * 60.0 + seconds)
}

/// Probe a file and decide how the frontend should play it:
/// "native" when the video codec is h264/vp8/vp9/av1, the audio is
/// absent or aac/mp3/opus/vorbis/flac, and the container is
/// mp4/m4v/mov/webm (by extension) — anything else with a video
/// stream is "runtime". No video stream, an unreadable file, or a
/// missing sidecar is `Err` (the frontend falls back to the
/// system-player UI). Runs `ffmpeg -i` WITHOUT `-v error`: the
/// stream lines are the info log, and `-v error` would suppress
/// them. The exit status is ignored — `ffmpeg -i` with no output
/// file always exits 1.
#[tauri::command]
pub fn probe_media(app: tauri::AppHandle, path: String) -> Result<MediaPlan, String> {
    if !Path::new(&path).is_file() {
        return Err("that file is not there any more".to_string());
    }
    let Some(ffmpeg) = sidecar(&app, SIDECAR_NAME) else {
        diag(&app, "probe: ffmpeg sidecar missing");
        return Err("the video player is missing from this install".to_string());
    };
    let output = Command::new(&ffmpeg)
        .args(["-i", path.as_str()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("could not start the media player: {e}"))?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    let file_name = Path::new(&path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file")
        .to_string();
    let Some(info) = parse_probe(&stderr) else {
        diag(&app, &format!("probe: no video stream in {file_name}"));
        return Err("this file has no video to play".to_string());
    };
    let ext = Path::new(&path)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let video_ok = matches!(
        info.video_codec.as_str(),
        "h264" | "vp8" | "vp9" | "av1"
    );
    let audio_ok = info.audio_codec.as_deref().map_or(true, |codec| {
        matches!(codec, "aac" | "mp3" | "opus" | "vorbis" | "flac")
    });
    let container_ok = matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "webm");
    let kind = if video_ok && audio_ok && container_ok {
        MediaKind::Native
    } else {
        MediaKind::Runtime
    };
    let kind_name = match kind {
        MediaKind::Native => "native",
        MediaKind::Runtime => "runtime",
    };
    let audio_name = info.audio_codec.as_deref().unwrap_or("no-audio");
    diag(
        &app,
        &format!(
            "probe: {kind_name} {}/{audio_name} {}x{} {:.2}fps {:.2}s ({file_name})",
            info.video_codec, info.width, info.height, info.fps, info.duration_secs,
        ),
    );
    Ok(MediaPlan {
        kind,
        width: info.width,
        height: info.height,
        fps: info.fps,
        duration_secs: info.duration_secs,
        has_audio: info.audio_codec.is_some(),
    })
}

/// A JPEG starts with the SOI marker (FF D8) and ends with EOI
/// (FF D9); anything shorter than 128 bytes is not a real frame.
fn is_jpeg(bytes: &[u8]) -> bool {
    bytes.len() > 128
        && bytes[0] == 0xFF
        && bytes[1] == 0xD8
        && bytes[bytes.len() - 2] == 0xFF
        && bytes[bytes.len() - 1] == 0xD9
}

/// One thumbnail attempt: seek to `at_secs`, decode a single frame
/// to JPEG on stdout. `scaled` adds the `scale` filter (keeps the
/// payload small); the minimal sidecar build may not include the
/// filter, so the caller retries unscaled when the scaled attempt
/// produces no valid JPEG. Returns `Some(jpeg)` only for bytes
/// that look like a JPEG. A spawn failure, a timeout (bounded by
/// `deadline`), a read error, or invalid output is `None` — never
/// an error, so the caller can try the next attempt. The child is
/// always reaped: killed on timeout, waited on otherwise, so no
/// ffmpeg lingers after an attempt.
fn extract_frame_attempt(
    ffmpeg: &Path,
    path: &str,
    at_secs: f64,
    scaled: bool,
    deadline: Instant,
) -> Option<Vec<u8>> {
    let at_arg = format!("{at_secs:.3}");
    // `format=rgb24` after the scale is load-bearing, not cosmetic:
    // the minimal ffmpeg's scaler CORRUPTS a resize whose output is
    // a YUV format (proven 2026-11-18 by A/B against the system
    // ffmpeg on an H.263 3GP — scaled yuv420p/yuvj420p output came
    // out magenta with chopped horizontal bands, mean error ~100,
    // while scaled RGBA output was byte-identical and unscaled
    // mjpeg was byte-identical). Forcing the scale to output RGB
    // sidesteps the broken path; the rgb24 -> yuvj420p conversion
    // the mjpeg encoder then needs is a no-resize step, which the
    // same A/B proved correct (0.0 error). Without this, every
    // 3GP thumbnail is a pink chopped mess while playback (which
    // decodes straight to RGBA, no scale filter) stays fine.
    let scale_arg = format!("scale={THUMBNAIL_MAX_DIM}:-2,format=rgb24");
    let mut cmd = Command::new(ffmpeg);
    cmd.args([
        "-v",
        "error",
        "-nostdin",
        "-ss",
        at_arg.as_str(),
        "-i",
        path,
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
    ]);
    if scaled {
        cmd.args(["-vf", scale_arg.as_str()]);
    }
    cmd.args(["-f", "mjpeg", "pipe:1"]);
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    // Read on a thread: the main thread must stay free to enforce
    // the deadline (a corrupt file can stall the decode). The read
    // is capped like `decode_audio_track`'s — one byte past the cap
    // is the over-cap signal, and the child is killed + reaped
    // below either way, so stopping early never leaves it blocked
    // on a full pipe.
    let (tx, rx) = mpsc::channel();
    let reader = std::thread::Builder::new()
        .name("relay-thumbnail-read".to_string())
        .spawn(move || {
            let mut buf = Vec::new();
            let result = stdout
                .take((MAX_THUMBNAIL_BYTES + 1) as u64)
                .read_to_end(&mut buf);
            let _ = tx.send(result.map(|_| buf));
        });
    if reader.is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    match rx.recv_timeout(remaining) {
        Ok(Ok(bytes)) => {
            // Kill BEFORE wait: an over-cap read stops early and
            // can leave the child blocked on a full pipe — wait()
            // alone would hang forever. In the normal case ffmpeg
            // has already exited and the kill is a harmless
            // ignored error (same order as `decode_audio_track`).
            let _ = child.kill();
            let _ = child.wait();
            if bytes.len() > MAX_THUMBNAIL_BYTES {
                return None;
            }
            if is_jpeg(&bytes) {
                Some(bytes)
            } else {
                None
            }
        }
        // Timeout, a read error, or the reader thread dying: kill
        // the child so no ffmpeg lingers, reap it, no frame. The
        // reader unblocks on the closed pipe and exits on its own
        // (its send just fails — the receiver is gone).
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            None
        }
    }
}

/// Extract one thumbnail frame from a cached video via the bundled
/// ffmpeg sidecar, for containers the webview must never probe
/// (3GP — its probe froze the app — and anything outside MP4/WebM).
/// Returns the frame as base64 JPEG (the frontend builds the
/// `data:` URL). The frontend's native blob-capture path keeps
/// serving MP4/WebM and calls this for the rest — and as a
/// fallback when the native probe fails (a missing system codec
/// looks exactly like a corrupt file from the frontend).
///
/// Attempts, in order: scaled at 0.1 s, scaled at 0 s, unscaled at
/// 0.1 s, unscaled at 0 s — all inside one 10 s deadline, so the
/// worst case is still a fast `Err` the tile turns into its
/// placeholder. No video stream, an unreadable file, or a missing
/// sidecar is `Err`, never a panic.
#[tauri::command]
pub fn extract_video_thumbnail(
    app: tauri::AppHandle,
    path: String,
) -> Result<String, String> {
    if !Path::new(&path).is_file() {
        return Err("that file is not there any more".to_string());
    }
    let Some(ffmpeg) = sidecar(&app, SIDECAR_NAME) else {
        diag(&app, "thumbnail: ffmpeg sidecar missing");
        return Err("the video player is missing from this install".to_string());
    };
    let deadline = Instant::now() + THUMBNAIL_DEADLINE;
    for scaled in [true, false] {
        for at_secs in THUMBNAIL_SEEKS {
            if Instant::now() >= deadline {
                break;
            }
            if let Some(jpeg) =
                extract_frame_attempt(&ffmpeg, &path, at_secs, scaled, deadline)
            {
                return Ok(STANDARD.encode(jpeg));
            }
        }
    }
    let file_name = Path::new(&path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file")
        .to_string();
    diag(
        &app,
        &format!("thumbnail: no frame extracted from {file_name}"),
    );
    Err("could not capture a frame from this video".to_string())
}

/// The outcome of decoding a clip's audio track.
enum AudioTrack {
    /// Decoded WAV bytes (mono 16 kHz s16le) — ready for the rodio
    /// player.
    Present(Vec<u8>),
    /// No audio stream (or none left after `start_at`): video-only
    /// playback.
    Absent,
}

/// Decode the FULL audio track from `start_at` to WAV bytes, on the
/// calling (blocking) thread. Mono 16 kHz s16le: the AMR source is
/// 8 kHz mono, so this is plenty and keeps the bytes small
/// (~32 KB/s). The read is capped at the audio player's clip cap —
/// a very long track errors instead of ballooning memory. A
/// missing audio stream makes ffmpeg fail with "Output file does
/// not contain any stream" and no stdout, which is `Absent`, not an
/// error; a header-only WAV (44 bytes, `-ss` past the end) is
/// `Absent` too. Only a spawn failure, an IO failure, or an
/// over-cap track is `Err`.
fn decode_audio_track(ffmpeg: &Path, path: &str, start_at: f64) -> Result<AudioTrack, String> {
    let start_arg = format!("{start_at:.3}");
    let mut child = Command::new(ffmpeg)
        .args([
            "-v",
            "error",
            "-nostdin",
            "-ss",
            start_arg.as_str(),
            "-i",
            path,
            "-map",
            "0:a:0?",
            "-vn",
            "-f",
            "wav",
            "-acodec",
            "pcm_s16le",
            "-ac",
            "1",
            "-ar",
            "16000",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("could not start the media player: {e}"))?;
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("could not read the media player output".to_string());
        }
    };
    // Read at most cap + 1 bytes: hitting the cap means the track is
    // too large, and stopping early must not leave the child blocked
    // on a full pipe — it is killed + reaped below either way.
    let mut wav = Vec::new();
    let limit = crate::audio::MAX_CLIP_BYTES + 1;
    if let Err(e) = stdout.take(limit as u64).read_to_end(&mut wav) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("could not decode the audio: {e}"));
    }
    let _ = child.kill();
    let _ = child.wait();
    if wav.len() > crate::audio::MAX_CLIP_BYTES {
        return Err("the audio track is too large".to_string());
    }
    if wav.len() <= WAV_HEADER_BYTES {
        return Ok(AudioTrack::Absent);
    }
    Ok(AudioTrack::Present(wav))
}

/// Kill one session's video child and drop it from the map.
/// Returns true when a session with that id existed.
fn stop_session(state: &PlayerState, id: &str) -> bool {
    let session = {
        let mut sessions = state
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        sessions.remove(id)
    };
    let Some(session) = session else {
        return false;
    };
    session.kill();
    true
}

/// Start runtime playback of a probed clip: decode the full audio
/// track from `start_at` to WAV and play it through the managed
/// rodio player (same play path as `audio_play`, no JS round trip),
/// and stream RGBA frames to `on_frame` for canvas rendering. The
/// audio is decoded BEFORE the video child spawns so audio and
/// video start together; the pump thread only starts once the audio
/// is playing, and the video child blocks on its (unread) pipe
/// until then, so no frame is lost to the device-open time.
///
/// Starting the same id replaces (kills) the old session. Starting
/// a runtime session owns the audio device: whatever was playing
/// (a voice message, the previous video's audio) is stopped first;
/// a video with no audio track just plays silent. Errors when the
/// sidecar is missing, the file is gone, the dimensions are
/// absurd, the audio track exceeds the clip cap, or the audio
/// device cannot be opened — every failure is a plain `Err` and
/// leaves no session behind (the frontend falls back to the
/// system-player UI). The JS side sends camelCase `startAt` /
/// `onFrame`.
#[tauri::command]
pub async fn start_runtime(
    app: tauri::AppHandle,
    id: String,
    path: String,
    width: u32,
    height: u32,
    fps: f64,
    start_at: f64,
    on_frame: Channel<InvokeResponseBody>,
    player: tauri::State<'_, AudioPlayer>,
    state: tauri::State<'_, Arc<PlayerState>>,
) -> Result<(), String> {
    let frame_bytes = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .filter(|bytes| *bytes > 0 && *bytes <= MAX_FRAME_BYTES)
        .ok_or_else(|| "that video's dimensions are not playable".to_string())?;
    let fps = if fps.is_finite() {
        fps.clamp(1.0, 60.0)
    } else {
        DEFAULT_FPS
    };
    let start_at = if start_at.is_finite() && start_at > 0.0 {
        start_at
    } else {
        0.0
    };
    if !Path::new(&path).is_file() {
        return Err("that file is not there any more".to_string());
    }
    let Some(ffmpeg) = sidecar(&app, SIDECAR_NAME) else {
        diag(&app, "start: ffmpeg sidecar missing");
        return Err("the video player is missing from this install".to_string());
    };
    // Owned handles before the `.await` — a Tauri async command
    // cannot borrow `State` across an await.
    let player = player.inner().clone();
    let state = state.inner().clone();
    // Replace any session with this id, and stop whatever audio was
    // playing: this session owns the audio device from here on.
    stop_session(&state, &id);
    player.stop();
    // (a) Decode the full audio track first, off the async runtime.
    let ffmpeg_path = ffmpeg.clone();
    let audio_path = path.clone();
    let audio_result = tauri::async_runtime::spawn_blocking(move || {
        decode_audio_track(&ffmpeg_path, &audio_path, start_at)
    })
    .await
    .map_err(|e| format!("audio decode was interrupted: {e}"))??;
    // (b) Spawn the video child (`-re` paces it at real time, so the
    // pipe can never outrun playback). It blocks on its unread pipe
    // until the pump thread starts below.
    let start_arg = format!("{start_at:.3}");
    let fps_arg = format!("{fps}");
    let mut video = Command::new(&ffmpeg)
        .args([
            "-v",
            "error",
            "-nostdin",
            "-re",
            "-ss",
            start_arg.as_str(),
            "-i",
            path.as_str(),
            "-map",
            "0:v:0",
            "-fps_mode",
            "cfr",
            "-r",
            fps_arg.as_str(),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            diag(&app, &format!("start: video spawn failed: {e}"));
            format!("could not start the media player: {e}")
        })?;
    let stdout = match video.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = video.kill();
            let _ = video.wait();
            return Err("could not read the media player output".to_string());
        }
    };
    // (c) Play the decoded audio through the managed rodio player
    // (no JS round trip). A play failure kills the video child and
    // fails the start — the frontend falls back to the system
    // player, which plays both tracks itself.
    let has_audio = match audio_result {
        AudioTrack::Present(wav) => {
            if let Err(e) = player.play_bytes(wav, 0) {
                let _ = video.kill();
                let _ = video.wait();
                diag(&app, &format!("start: audio play failed: {e}"));
                return Err(e);
            }
            true
        }
        AudioTrack::Absent => false,
    };
    let killed = Arc::new(AtomicBool::new(false));
    let child = Arc::new(Mutex::new(video));
    let replaced = {
        let mut sessions = state
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        sessions.insert(
            id.clone(),
            Session {
                killed: killed.clone(),
                child: child.clone(),
                path,
                width,
                height,
                fps,
                has_audio,
            },
        )
    };
    // A start that raced this one may have inserted first (two
    // seeks in quick succession run their decodes concurrently):
    // the map replace drops its `Session` WITHOUT killing it —
    // `Session` has no `Drop` impl — so kill the replaced session
    // here, outside the map lock (same order as `stop_session`).
    // Otherwise its ffmpeg keeps decoding and its pump keeps
    // sending stale frames on the shared channel.
    if let Some(old) = replaced {
        old.kill();
    }
    let pump = std::thread::Builder::new()
        .name("relay-frame-pump".to_string())
        .spawn(move || pump_frames(stdout, on_frame, killed, child, frame_bytes));
    if let Err(e) = pump {
        stop_session(&state, &id);
        player.stop();
        diag(&app, &format!("start: frame pump failed to start: {e}"));
        return Err("could not start video playback".to_string());
    }
    Ok(())
}

/// Stop runtime playback for one session: kill the video child and
/// stop the audio. Idempotent — an unknown id is `Ok` and leaves a
/// voice message alone (audio is only stopped when a session with
/// that id actually existed).
#[tauri::command]
pub fn stop_runtime(
    id: String,
    player: tauri::State<'_, AudioPlayer>,
    state: tauri::State<'_, Arc<PlayerState>>,
) -> Result<(), String> {
    if stop_session(&state, &id) {
        player.stop();
    }
    Ok(())
}

/// The pump thread: read exact frames (`width * height * 4` bytes)
/// from the video child's stdout and send each to the frontend as a
/// raw `ArrayBuffer`. Exits cleanly on EOF (ffmpeg finished), on a
/// send failure (the frontend went away), and when the session is
/// killed — and reaps the child whatever ended it, so no zombie or
/// orphan ffmpeg lingers after a stop.
fn pump_frames(
    mut stdout: ChildStdout,
    on_frame: Channel<InvokeResponseBody>,
    killed: Arc<AtomicBool>,
    child: Arc<Mutex<Child>>,
    frame_bytes: usize,
) {
    let mut buf = vec![0u8; frame_bytes];
    while !killed.load(Ordering::Relaxed) {
        match stdout.read_exact(&mut buf) {
            Ok(()) => {
                if on_frame
                    .send(InvokeResponseBody::Raw(buf.clone()))
                    .is_err()
                {
                    break;
                }
            }
            // EOF (ffmpeg finished) or the pipe closed under us.
            Err(_) => break,
        }
    }
    killed.store(true, Ordering::Relaxed);
    let mut child = child
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _ = child.kill();
    let _ = child.wait();
}
