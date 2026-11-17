// App-icon unread badge: the `set_badge_count` command the frontend
// calls whenever the unread total changes.
//
// Platform split — both methods live on `WebviewWindow` in Tauri
// 2.12.5 (`crates/tauri/src/webview/webview_window.rs`: `set_badge_count`
// takes `Option<i64>`, `set_overlay_icon` takes `Option<Image>` and is
// Windows-only):
// - macOS + Linux: `set_badge_count` — the native count badge. On
//   Linux this is inert on desktops without a badge API (stock GNOME
//   included): the call succeeds and nothing shows, which is
//   expected, not an error.
// - Windows: `set_badge_count` is unsupported, so the taskbar overlay
//   icon carries the count instead: pre-rendered digit icons (1–9,
//   "9+") embedded as base64 in `badge_icons_data.rs`, decoded to raw
//   RGBA at use — no PNG decoding, no `image` crate (see the note in
//   `lib.rs`). They are embedded as text because the push path
//   accepts UTF-8 files only; the raw .rgba binaries could not travel.
//
// The badge must never break the app: failures are logged to the
// local diagnostics log (the `diag` module — same pattern as
// `media.rs`) and the command always returns `Ok(())`.

use tauri::Manager;

/// Width/height of every pre-rendered digit icon in
/// `badge_icons_data.rs` (raw RGBA, 64 × 64 × 4 = 16,384 bytes
/// each — the decoded bytes must match these constants exactly).
#[cfg(target_os = "windows")]
const BADGE_ICON_WIDTH: u32 = 64;
#[cfg(target_os = "windows")]
const BADGE_ICON_HEIGHT: u32 = 64;

/// The raw RGBA bytes for the overlay icon for `count` (1–9; anything
/// 10 or over uses the "9+" icon). Windows only — the caller never
/// invokes this for a clear. Decodes the embedded base64 on each call
/// (16 KiB — microseconds, and the badge changes rarely). `None` only
/// if the embedded data is corrupt, in which case the caller shows no
/// overlay.
#[cfg(target_os = "windows")]
fn digit_icon_bytes(count: i64) -> Option<Vec<u8>> {
    use base64::Engine as _;
    let encoded = match count {
        1 => crate::badge_icons_data::ICON_1,
        2 => crate::badge_icons_data::ICON_2,
        3 => crate::badge_icons_data::ICON_3,
        4 => crate::badge_icons_data::ICON_4,
        5 => crate::badge_icons_data::ICON_5,
        6 => crate::badge_icons_data::ICON_6,
        7 => crate::badge_icons_data::ICON_7,
        8 => crate::badge_icons_data::ICON_8,
        9 => crate::badge_icons_data::ICON_9,
        _ => crate::badge_icons_data::ICON_9PLUS,
    };
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()
}

/// One TEMP-DIAG line (see `diag.rs` — local-only, removed before
/// release). Silent when the data dir is unavailable.
fn diag(window: &tauri::WebviewWindow, message: &str) {
    crate::diag::log_line(window.app_handle(), "badge", message);
}

/// Set the app-icon unread badge. `count: null` (or 0, or a negative
/// number) clears it. Never errors: a platform that cannot show a
/// badge just logs and carries on.
#[tauri::command]
pub fn set_badge_count(window: tauri::WebviewWindow, count: Option<i64>) -> Result<(), String> {
    // Only a positive count shows anything; 0 / negative / null all
    // mean "clear".
    let count = count.filter(|c| *c > 0);

    #[cfg(target_os = "windows")]
    {
        let icon = count.and_then(|c| match digit_icon_bytes(c) {
            Some(bytes) => Some(tauri::image::Image::new_owned(
                bytes,
                BADGE_ICON_WIDTH,
                BADGE_ICON_HEIGHT,
            )),
            None => {
                diag(&window, "badge icon failed to decode");
                None
            }
        });
        if let Err(e) = window.set_overlay_icon(icon) {
            diag(&window, &format!("set_overlay_icon failed: {e}"));
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Err(e) = window.set_badge_count(count) {
            diag(&window, &format!("set_badge_count failed: {e}"));
        }
    }

    Ok(())
}
