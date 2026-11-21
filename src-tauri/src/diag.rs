// Error log — a permanent, user-facing troubleshooting aid (Kristin
// decided 2026-11-17 it stays): when the app crashes or misbehaves,
// the user copies this log from Settings → Advanced and sends it to
// us, so real issues can be fixed from real reports. The `diag()`
// trace call sites in the frontend (grep `TEMP-DIAG`) are dev aids
// for the media-heavy freeze investigation — still prunable — but
// this module, its commands, and the panic hook are permanent.
//
// Local-only by design (Kristin's no-tracking rule): a plain log file
// in the app data dir, nothing leaves the machine. No network, no
// telemetry SDK, no new dependency — std only. The frontend shows the
// log in Settings so the user can copy it herself.
//
// Never panic in here: a logging failure is silent, never a crash.
// Every fallible step is `let _ = ...` / `if let` / `unwrap_or` — no
// `unwrap` / `expect` on the logging path.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::Manager;

/// Max size of `diagnostics.log` before it rotates (~1 MB).
const MAX_LOG_BYTES: u64 = 1_048_576;
/// Lines `read_diagnostics` returns (the tail of the log).
const READ_TAIL_LINES: usize = 200;
/// Longest single message kept (chars, not bytes — never split UTF-8).
const MAX_MESSAGE_CHARS: usize = 500;

/// Serializes log appends + rotation (invokes run on a thread pool).
static LOG_LOCK: Mutex<()> = Mutex::new(());
/// The app data dir, captured once for the panic hook (it has no
/// `AppHandle`).
static PANIC_LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
/// The Settings toggle's Rust-side mirror. The toggle itself lives in
/// localStorage (webview-side, which Rust can't read), so the
/// frontend pushes its value through `set_diagnostics_enabled` at
/// startup and on every flip. Default OFF, matching the frontend
/// default — with no push yet, nothing is written. Without this the
/// toggle gated only the frontend `diag()` lines and every Rust
/// caller (HFP, badge, media, notifications) kept appending to the
/// log with the toggle off.
static DIAGNOSTICS_ENABLED: AtomicBool = AtomicBool::new(false);

/// Format a `SystemTime` as `YYYY-MM-DDTHH:MM:SS.mmmZ` (UTC) without a
/// date library — std only. The civil-date conversion is Howard
/// Hinnant's days-from-civil algorithm, inverted.
fn format_timestamp(now: SystemTime) -> String {
    let since = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = since.as_secs();
    let millis = since.subsec_millis();
    let days = (secs / 86_400) as i64;
    let secs_of_day = secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        secs_of_day / 3600,
        (secs_of_day % 3600) / 60,
        secs_of_day % 60,
    )
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// One log line per call: newlines become spaces, over-long messages
/// are cut (by chars, so a multi-byte emoji is never split).
fn sanitize(message: &str) -> String {
    let one_line: String = message
        .chars()
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .collect();
    if one_line.chars().count() > MAX_MESSAGE_CHARS {
        let truncated: String = one_line.chars().take(MAX_MESSAGE_CHARS).collect();
        format!("{truncated}…")
    } else {
        one_line
    }
}

fn log_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("diagnostics.log")
}

/// Append one line, rotating first when the log is over the cap (the
/// old log becomes `diagnostics.log.1` — one backup only). Silent on
/// any failure.
fn append_line(data_dir: &std::path::Path, level: &str, message: &str) {
    // `_guard` (named) holds the lock to the end of the scope; a bare
    // `_` would drop it at once.
    let _guard = LOG_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = log_path(data_dir);
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() >= MAX_LOG_BYTES {
            let backup = data_dir.join("diagnostics.log.1");
            let _ = fs::remove_file(&backup);
            let _ = fs::rename(&path, &backup);
        }
    }
    let line = format!(
        "{} [{}] {}\n",
        format_timestamp(SystemTime::now()),
        sanitize(level),
        sanitize(message)
    );
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
    }
}

/// Flip the Rust-side diagnostics gate (the frontend Settings toggle
/// pushes its value here at startup and on every flip — the toggle
/// itself lives in localStorage, which Rust can't read). While off,
/// `log_line` and `log_diag` are no-ops, so the log file stops
/// growing; the panic hook still writes (see `install_panic_hook`).
#[tauri::command]
pub fn set_diagnostics_enabled(enabled: bool) {
    DIAGNOSTICS_ENABLED.store(enabled, Ordering::Relaxed);
}

/// Append one timestamped line to `diagnostics.log`. Never fails the
/// invoke — a logging failure is silent. No-op while the diagnostics
/// toggle is off (see `set_diagnostics_enabled`).
#[tauri::command]
pub fn log_diag(app: tauri::AppHandle, level: String, message: String) {
    log_line(&app, &level, &message);
}

/// Append one timestamped line from Rust-side code (same file as
/// the frontend `log_diag` command). Never fails — a logging
/// failure is silent. No-op while the diagnostics toggle is off
/// (see `set_diagnostics_enabled`) — the toggle used to gate only
/// the frontend lines, so Rust callers kept growing the log with
/// the toggle off.
pub fn log_line(app: &tauri::AppHandle, level: &str, message: &str) {
    if !DIAGNOSTICS_ENABLED.load(Ordering::Relaxed) {
        return;
    }
    if let Ok(data_dir) = app.path().app_data_dir() {
        append_line(&data_dir, level, message);
    }
}

/// The last ~200 lines of the log, for the Settings view. Empty when
/// there is no log yet — not an error.
#[tauri::command]
pub fn read_diagnostics(app: tauri::AppHandle) -> Result<String, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot find app data dir: {e}"))?;
    let content = fs::read_to_string(log_path(&data_dir)).unwrap_or_default();
    let lines: Vec<&str> = content.lines().collect();
    let start = lines.len().saturating_sub(READ_TAIL_LINES);
    Ok(lines[start..].join("\n"))
}

/// Empty the log (and its backup). The next line starts a fresh file.
#[tauri::command]
pub fn clear_diagnostics(app: tauri::AppHandle) -> Result<(), String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot find app data dir: {e}"))?;
    let _guard = LOG_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _ = fs::remove_file(log_path(&data_dir));
    let _ = fs::remove_file(data_dir.join("diagnostics.log.1"));
    Ok(())
}

/// Install a panic hook that writes Rust panics to the same log.
/// Called once from `setup()` with the app data dir (the hook has no
/// `AppHandle`). The default hook still runs, so panics still reach
/// stderr as well. Never panics itself.
///
/// The hook ignores the diagnostics toggle on purpose: a panic line
/// is the log's reason to exist — it fires only when the app
/// actually crashes, so it can never grow the log the way the
/// routine trace lines did. With the toggle off, the log stays
/// empty unless the app crashes.
pub fn install_panic_hook(data_dir: PathBuf) {
    if PANIC_LOG_DIR.set(data_dir).is_err() {
        return; // Already installed.
    }
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(data_dir) = PANIC_LOG_DIR.get() {
            let payload = if let Some(msg) = info.payload().downcast_ref::<&str>() {
                (*msg).to_string()
            } else if let Some(msg) = info.payload().downcast_ref::<String>() {
                msg.clone()
            } else {
                "unknown panic".to_string()
            };
            let location = info
                .location()
                .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
                .unwrap_or_else(|| "unknown location".to_string());
            append_line(data_dir, "panic", &format!("{payload} at {location}"));
        }
        default_hook(info);
    }));
}
