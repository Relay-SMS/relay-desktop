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
// Round 62, item 2 — programmatic close: the server id is
// remembered under the routing id (`SHOWN_NOTIFICATIONS`) before
// the handle moves into the wait thread, and `close_notification`
// closes it by id over D-Bus when the phone marks the conversation
// read. The handle itself can't be kept — `wait_for_action`
// consumes it — so the close goes by the remembered server id,
// not by the handle.
//
// Linux only: notify-rust is a Linux-only dependency, and the
// command errors plainly on macOS/Windows — the plugin fallback
// shows the popup there (without an avatar, as before; the plugin
// ignores the icon on those platforms anyway).
//
// Popup actions (Linux only): a message popup carrying an OTP code
// gets a "Copy code" button — the wait thread copies the code to
// the system clipboard (arboard) and never routes a click for it.
// A call popup carrying the call-actions flag gets Answer +
// Decline buttons — the wait thread emits `notification-call-action`
// and the frontend routes it through the in-app popup's handlers.
// Only the popup-body click ("default") emits
// `notification-clicked`. The server dismisses the popup when an
// action is invoked (standard freedesktop behaviour); a programmatic
// close also exists (round 62, item 2 — `close_notification`,
// below): the server id is remembered under the routing id before
// the handle moves into the wait thread, and the close goes by that
// id over D-Bus — `wait_for_action` consumes the handle, so `close`
// on the handle itself is never available here.

use serde::Serialize;

#[cfg(target_os = "linux")]
use arboard::Clipboard;
#[cfg(target_os = "linux")]
use notify_rust::Notification;
#[cfg(target_os = "linux")]
use std::collections::HashMap;
#[cfg(target_os = "linux")]
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "linux")]
use tauri::Emitter;

/// Round 62, item 2 — shown avatar popups, by the frontend's routing
/// id: the notification server's id for each popup, so
/// `close_notification` can dismiss one when the phone marks its
/// conversation read. A plugin-path popup (no avatar, or the Rust
/// show failed) never enters the map — closing it is a no-op, not
/// an error. The wait thread removes the entry when the popup goes
/// away on its own (click, expiry, user dismiss), so a later close
/// can never dismiss whatever the server reused the id for.
#[cfg(target_os = "linux")]
static SHOWN_NOTIFICATIONS: OnceLock<Mutex<HashMap<u32, u32>>> =
    OnceLock::new();

/// Remember a shown popup (Linux only — see `SHOWN_NOTIFICATIONS`).
#[cfg(target_os = "linux")]
fn remember_shown_notification(notification_id: u32, server_id: u32) {
    let slot = SHOWN_NOTIFICATIONS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = match slot.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.insert(notification_id, server_id);
}

/// Take a shown popup's server id, forgetting it (Linux only).
/// `None` means no Rust popup is (still) shown under the id.
#[cfg(target_os = "linux")]
fn take_shown_notification(notification_id: u32) -> Option<u32> {
    let slot = SHOWN_NOTIFICATIONS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = match slot.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.remove(&notification_id)
}

/// The `notification-clicked` event payload: the routing id the
/// frontend registered for this popup (see `notifications.ts`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)] // Non-Linux never constructs it (no monitor).
struct NotificationClickedEvent {
    notification_id: u32,
}

/// The `notification-call-action` event payload: the routing id
/// the frontend registered for the call popup, plus which button
/// was tapped ("answer" | "decline"). The frontend routes it
/// through the in-app popup's Answer/Decline handlers — after
/// checking the popup's caller is still the ringing caller (see
/// `notifications.ts`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)] // Non-Linux never constructs it (no monitor).
struct NotificationCallActionEvent {
    notification_id: u32,
    action: &'static str,
}

/// Show one popup with the sender's avatar (the `image-path` hint).
/// `notification_id` is the frontend's routing id for this popup —
/// the id the `notification-clicked` event carries back on a click.
/// `avatar_path` is the avatar file's ABSOLUTE path, plain — not a
/// `file://` URI (GNOME loads the hint via Gio.File.new_for_path).
/// `otp_code`, when present, adds a "Copy code" button that copies
/// the code to the system clipboard (never a click route);
/// `call_actions`, when true, adds Answer + Decline buttons to a
/// call popup (the tap arrives as `notification-call-action`).
/// Both are optional — a missing arg deserializes as `None`, so a
/// plain popup sends exactly the args it always did. Resolves once
/// the popup is shown; the click wait runs on a detached thread, so
/// the invoke never blocks on the user. Errors when the popup can't
/// be shown (no notification server, or not Linux) — the frontend
/// falls back to the plugin popup.
#[tauri::command]
pub fn show_notification_with_avatar(
    app: tauri::AppHandle,
    notification_id: u32,
    title: String,
    body: String,
    avatar_path: String,
    otp_code: Option<String>,
    call_actions: Option<bool>,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        show_with_avatar(
            app,
            notification_id,
            &title,
            &body,
            &avatar_path,
            otp_code.as_deref(),
            call_actions.unwrap_or(false),
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (
            app,
            notification_id,
            title,
            body,
            avatar_path,
            otp_code,
            call_actions,
        );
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
    otp_code: Option<&str>,
    call_actions: bool,
) -> Result<(), String> {
    let mut notification = Notification::new();
    notification
        .appname("Relay")
        .summary(title)
        .body(body)
        .image_path(avatar_path);
    if otp_code.is_some() {
        notification.action("copy-otp", "Copy code");
    }
    if call_actions {
        notification.action("answer-call", "Answer");
        notification.action("decline-call", "Decline");
    }
    let handle = notification.show().map_err(|e| {
        // The error is a transport failure (no server, no bus)
        // — it carries no notification content, so it is safe
        // for the diagnostics log. The frontend falls back to
        // the plugin popup on this error.
        let message = format!("notification show failed: {e}");
        crate::diag::log_line(&app, "notify", &message);
        message
    })?;
    // Round 62, item 2 — remember the server id under the routing
    // id BEFORE the handle moves into the wait thread (the wait
    // consumes it): `close_notification` dismisses this popup when
    // the phone marks its conversation read.
    remember_shown_notification(notification_id, handle.id());
    // `wait_for_action` calls the closure once: "default" for a
    // click on the popup itself, the button id for a button tap,
    // "__closed" when it goes away unclicked (expired or
    // dismissed). Only "default" emits a click — a button tap
    // never opens the thread. A failed thread spawn (resource
    // exhaustion) just loses the click: the popup is already
    // shown, so there is nothing to roll back.
    let otp_code = otp_code.map(str::to_owned);
    let _ = std::thread::Builder::new()
        .name("relay-notify-click".to_string())
        .spawn(move || {
            handle.wait_for_action(|action| match action {
                "default" => {
                    let _ = app.emit(
                        "notification-clicked",
                        NotificationClickedEvent { notification_id },
                    );
                }
                "copy-otp" => {
                    if let Some(code) = otp_code.as_deref() {
                        copy_to_clipboard(&app, code);
                    }
                }
                "answer-call" | "decline-call" => {
                    let _ = app.emit(
                        "notification-call-action",
                        NotificationCallActionEvent {
                            notification_id,
                            action: if action == "answer-call" {
                                "answer"
                            } else {
                                "decline"
                            },
                        },
                    );
                }
                _ => {} // "__closed" and anything else: no route.
            });
            // Round 62, item 2 — the popup is gone (clicked,
            // actioned, expired, or dismissed): drop its registry
            // entry, so a later close can never dismiss whatever
            // the server reused the id for. A no-op when
            // `close_notification` already took it.
            take_shown_notification(notification_id);
        });
    Ok(())
}

/// Close one shown popup by the frontend's routing id (round 62,
/// item 2 — the phone marked the conversation read, so the desktop
/// dismisses its popups for it). Linux only: the id is looked up in
/// `SHOWN_NOTIFICATIONS` and the notification server is asked to
/// close it (`org.freedesktop.Notifications.CloseNotification`,
/// same zbus 5 async pattern as `hfp.rs` — session connection,
/// proxy, `call_method`). An unknown id (a plugin-path popup, or
/// one already gone) is a silent success — the caller already
/// dropped the route, and there is nothing to close. A D-Bus
/// failure is best-effort too: the message is logged (no content)
/// and the error returned, so the frontend's catch can swallow it
/// without breaking the read path.
#[tauri::command]
pub async fn close_notification(
    app: tauri::AppHandle,
    notification_id: u32,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        close_notification_linux(&app, notification_id).await
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, notification_id);
        Err("closing notifications is only supported on Linux".to_string())
    }
}

/// The Linux close (see `close_notification`).
#[cfg(target_os = "linux")]
async fn close_notification_linux(
    app: &tauri::AppHandle,
    notification_id: u32,
) -> Result<(), String> {
    let Some(server_id) = take_shown_notification(notification_id) else {
        return Ok(());
    };
    let conn = zbus::Connection::session().await.map_err(|e| {
        let message = format!("notification close failed: no session bus: {e}");
        crate::diag::log_line(app, "notify", &message);
        message
    })?;
    let proxy = zbus::Proxy::new(
        &conn,
        "org.freedesktop.Notifications",
        "/org/freedesktop/Notifications",
        "org.freedesktop.Notifications",
    )
    .await
    .map_err(|e| {
        let message = format!("notification close failed: no notification service: {e}");
        crate::diag::log_line(app, "notify", &message);
        message
    })?;
    proxy
        .call_method("CloseNotification", &(server_id,))
        .await
        .map_err(|e| {
            let message = format!("notification close failed: {e}");
            crate::diag::log_line(app, "notify", &message);
            message
        })?;
    Ok(())
}

/// The clipboard, kept alive for the app's lifetime: on Linux the
/// clipboard contents are hosted by the app that set them, so
/// dropping the last `Clipboard` can make the contents vanish
/// before the user pastes (arboard's docs recommend a long-lived
/// instance for a GUI app). One instance, mutex-guarded — arboard
/// fails parallel operations with `ClipboardOccupied`.
#[cfg(target_os = "linux")]
static CLIPBOARD: OnceLock<Mutex<Option<Clipboard>>> = OnceLock::new();

/// Copy an OTP code to the system clipboard. Best-effort: a
/// failure just logs (no code in the log — the error carries no
/// clipboard content) and the user can still copy from the thread.
/// The `exclude_from_history` hint keeps the code out of clipboard
/// managers' histories (the KDE password hint, the widely adopted
/// convention) — a login code should not linger where any app can
/// re-read it.
#[cfg(target_os = "linux")]
fn copy_to_clipboard(app: &tauri::AppHandle, code: &str) {
    use arboard::SetExtLinux;
    let slot = CLIPBOARD.get_or_init(|| Mutex::new(None));
    let mut guard = match slot.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.is_none() {
        match Clipboard::new() {
            Ok(clipboard) => *guard = Some(clipboard),
            Err(e) => {
                crate::diag::log_line(
                    app,
                    "notify",
                    &format!("otp copy failed: clipboard unavailable: {e}"),
                );
                return;
            }
        }
    }
    if let Some(clipboard) = guard.as_mut() {
        if let Err(e) = clipboard
            .set()
            .exclude_from_history()
            .text(code.to_string())
        {
            crate::diag::log_line(app, "notify", &format!("otp copy failed: {e}"));
        }
    }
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

    /// Round 62, item 2 — the shown-popup registry remembers a
    /// server id under its routing id, hands it out once, and then
    /// forgets it (a second close is a no-op, never a close of
    /// whatever the server reused the id for).
    #[cfg(target_os = "linux")]
    #[test]
    fn shown_notification_registry_round_trips_by_routing_id() {
        remember_shown_notification(9001, 42);
        assert_eq!(take_shown_notification(9001), Some(42));
        assert_eq!(take_shown_notification(9001), None);
    }
}
