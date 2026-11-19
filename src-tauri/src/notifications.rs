// Notification avatars — the notify-rust fallback.
//
// The Tauri notification plugin shows a popup's avatar through the
// freedesktop `app_icon` field, and GNOME never renders it here: a
// plain absolute path is treated as an icon-theme name (proven
// 2026-11-19) and the spec-correct `file://` URI renders nothing
// either (proven 2026-11-19, on the build that carried it). The
// plugin exposes no other image API, so avatar popups go through
// notify-rust directly: its `image_path` sets the `image-path`
// hint, which GNOME loads via Gio.File.new_for_path — a plain
// absolute path, NOT a `file://` URI — and which takes precedence
// over `app_icon` (GNOME's own behaviour since 2021). No `images`
// feature needed: the path is passed straight through, never
// decoded.
//
// The command shows the popup and returns at once; a detached
// thread waits for the click-or-close on the returned handle and
// emits `notification-clicked` (payload: the routing id) only on a
// click — a close without a click emits nothing, and the frontend
// routes the id through the same maps as the plugin path (the ids
// come from one shared counter). A popup that fails to show errors
// instead, and the frontend falls back to the plugin popup (same
// id, same route) so the message still notifies.
//
// Linux only: notify-rust is a Linux-only dependency, and the
// command errors plainly on macOS/Windows — the plugin fallback
// shows the popup there (without an avatar, as before; the plugin
// ignores the icon on those platforms anyway).

use serde::Serialize;

#[cfg(target_os = "linux")]
use notify_rust::Notification;
#[cfg(target_os = "linux")]
use tauri::Emitter;

/// The `notification-clicked` event payload: the routing id the
/// frontend registered for this popup (see `notifications.ts`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)] // Non-Linux never constructs it (no monitor).
struct NotificationClickedEvent {
    notification_id: u32,
}

/// Show one popup with the sender's avatar (the `image-path` hint).
/// `notification_id` is the frontend's routing id for this popup —
/// the id the `notification-clicked` event carries back on a click.
/// `avatar_path` is the avatar file's ABSOLUTE path, plain — not a
/// `file://` URI (GNOME loads the hint via Gio.File.new_for_path).
/// Resolves once the popup is shown; the click wait runs on a
/// detached thread, so the invoke never blocks on the user.
/// Errors when the popup can't be shown (no notification server,
/// or not Linux) — the frontend falls back to the plugin popup.
#[tauri::command]
pub fn show_notification_with_avatar(
    app: tauri::AppHandle,
    notification_id: u32,
    title: String,
    body: String,
    avatar_path: String,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        show_with_avatar(app, notification_id, &title, &body, &avatar_path)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, notification_id, title, body, avatar_path);
        Err("avatar notifications are only supported on Linux".to_string())
    }
}

/// The Linux show: build the popup, show it, and hand the handle to
/// a detached wait thread. The handle keeps the D-Bus connection
/// alive — it must move into the thread with the app handle, not be
/// dropped here, or the click signal never arrives.
#[cfg(target_os = "linux")]
fn show_with_avatar(
    app: tauri::AppHandle,
    notification_id: u32,
    title: &str,
    body: &str,
    avatar_path: &str,
) -> Result<(), String> {
    let handle = Notification::new()
        .appname("Relay")
        .summary(title)
        .body(body)
        .image_path(avatar_path)
        .show()
        .map_err(|e| {
            // The error is a transport failure (no server, no bus)
            // — it carries no notification content, so it is safe
            // for the diagnostics log. The frontend falls back to
            // the plugin popup on this error.
            let message = format!("notification show failed: {e}");
            crate::diag::log_line(&app, "notify", &message);
            message
        })?;
    // `wait_for_action` calls the closure once: "default" for a
    // click on the popup itself, "__closed" when it goes away
    // unclicked (expired or dismissed) — only a click emits, so a
    // close without a click routes nothing. A failed thread spawn
    // (resource exhaustion) just loses the click: the popup is
    // already shown, so there is nothing to roll back.
    let _ = std::thread::Builder::new()
        .name("relay-notify-click".to_string())
        .spawn(move || {
            handle.wait_for_action(|action| {
                if action == "default" {
                    let _ = app.emit(
                        "notification-clicked",
                        NotificationClickedEvent { notification_id },
                    );
                }
            });
        });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn click_event_payload_uses_the_camel_case_routing_id() {
        // The frontend listens for `notification-clicked` and reads
        // `payload.notificationId` — the snake_case field must
        // serialize camelCase, or the click never routes.
        let value = serde_json::to_value(NotificationClickedEvent {
            notification_id: 7,
        })
        .unwrap();
        assert_eq!(value, serde_json::json!({ "notificationId": 7 }));
    }
}
