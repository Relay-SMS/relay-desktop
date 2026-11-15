mod channel;
mod db;
mod discovery;
mod keys;
mod license;
mod sync;

use std::sync::Arc;

use channel::{ChannelManager, ConnectionStatus};
use discovery::DiscoveredPhone;
use serde::Serialize;
use sync::{DeviceKind, LinkedDevice};
use tauri::Manager;

/// The device identity object returned by `get_device_identity`.
#[derive(Debug, Serialize)]
struct DeviceIdentityResponse {
    device_id: String,
    display_name: String,
    kind: String,
    pairing_url: String,
}

/// Load (or create on first run) this computer's device identity and the
/// pairing URL the frontend renders as a QR code for the hub phone.
#[tauri::command]
fn get_device_identity(app: tauri::AppHandle) -> Result<DeviceIdentityResponse, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot find app data dir: {e}"))?;
    let identity = keys::load_or_create_identity(&data_dir)?;
    // Compute the pairing URL before moving the fields out: moving
    // `device_id` / `display_name` first would leave `identity` partially
    // moved and unborrowable (E0382).
    let pairing_url = identity.pairing_url();
    Ok(DeviceIdentityResponse {
        device_id: identity.device_id,
        display_name: identity.display_name,
        kind: DeviceKind::Desktop.as_str().to_string(),
        pairing_url,
    })
}

/// One-shot mDNS browse for hub phones on the LAN. `timeout_secs` of 0
/// means the 5s default. An empty list means nothing answered, not an
/// error.
#[tauri::command]
async fn scan_for_phones(timeout_secs: u64) -> Result<Vec<DiscoveredPhone>, String> {
    let timeout = std::time::Duration::from_secs(if timeout_secs == 0 { 5 } else { timeout_secs });
    discovery::scan_for_phones(timeout).await
}

/// TLS-connect to a hub phone and authenticate; returns the status the
/// first attempt resolves to (connected, or failed with the reason).
/// Later changes arrive via the `connection-state` event.
///
/// Two Tauri rules for async commands, both bitten by the first version:
/// an async command must return a `Result` (E0277), and it must not hold
/// a borrow of the IPC message across an `.await` — so the `Arc` is
/// cloned out of `State` before awaiting (E0597). The frontend contract
/// is unchanged: Tauri unwraps `Ok(status)` to the status object.
#[tauri::command]
async fn connect_to_phone(
    host: String,
    port: u16,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<ConnectionStatus, String> {
    let manager = manager.inner().clone();
    Ok(manager.connect(host, port).await)
}

/// Close the channel and stop reconnecting.
#[tauri::command]
fn disconnect(manager: tauri::State<'_, Arc<ChannelManager>>) {
    manager.disconnect();
}

/// Current connection status.
#[tauri::command]
fn get_connection_status(manager: tauri::State<'_, Arc<ChannelManager>>) -> ConnectionStatus {
    manager.status()
}

/// Ask the hub to start (or restart) a sync: `mode` is `"full"` or
/// `"new_only"`, `since_message_id` the desktop's stored global cursor
/// (`"0"` on a first sync). Builds the `sync_request` wire JSON and
/// enqueues it on the live session. Errors with "not connected" when no
/// session is live. The JS side sends `sinceMessageId` (camelCase) —
/// see the invoke-key rule on `scan_for_phones`.
#[tauri::command]
async fn start_sync(
    mode: String,
    since_message_id: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "sync_request",
        "mode": mode,
        "since_message_id": since_message_id.unwrap_or_else(|| "0".to_string()),
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode sync request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub for one page of one conversation: messages with id
/// strictly below `before_id` (`"0"` = newest), newest first, at most
/// `limit` rows (the hub caps at 200). The hub answers with one
/// `messages_batch`. Errors with "not connected" when no session is live.
/// The JS side sends `conversationId` / `beforeId` (camelCase).
#[tauri::command]
async fn request_messages(
    conversation_id: String,
    before_id: String,
    limit: u32,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "messages_request",
        "conversation_id": conversation_id,
        "before_id": before_id,
        "limit": limit,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode messages request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to send a text message in an existing conversation
/// (Slice 3). `client_message_id` is the desktop's UUID v4 key for this
/// send — a retry reuses the same key, and the phone's dedup makes the
/// retry safe instead of double-sending. `reply_to_message_id` is the
/// quoted message's phone id, when this is a reply; a plain send omits
/// it entirely (the phone treats a missing id as "not a reply"). The
/// body goes as typed — the phone appends the user's signature itself,
/// exactly as its own composer does. Errors with "not connected" when
/// no session is live. The JS side sends camelCase `conversationId` /
/// `clientMessageId` / `replyToMessageId`.
#[tauri::command]
async fn send_message(
    conversation_id: String,
    body: String,
    client_message_id: String,
    reply_to_message_id: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let mut frame = serde_json::json!({
        "type": "send_message",
        "conversation_id": conversation_id,
        "body": body,
        "client_message_id": client_message_id,
    });
    if let Some(reply_to) = reply_to_message_id {
        frame["reply_to_message_id"] = serde_json::Value::String(reply_to);
    }
    let json = serde_json::to_string(&frame)
        .map_err(|e| format!("cannot encode send request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to mark one conversation read (Slice 3). Errors with
/// "not connected" when no session is live. The JS side sends camelCase
/// `conversationId`.
#[tauri::command]
async fn mark_read(
    conversation_id: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "mark_read",
        "conversation_id": conversation_id,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode mark-read request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to mark every conversation read (Slice 3). Errors with
/// "not connected" when no session is live.
#[tauri::command]
async fn mark_all_read(
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({ "type": "mark_all_read" });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode mark-all-read request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to set one flag on one conversation (Slice 3): `action`
/// is the wire type itself — `set_pin` | `set_archived` | `set_muted` —
/// and `value` the new state. One command for the pin/archive/mute
/// family; anything else is a frontend bug, refused here rather than
/// sent to the phone as an unknown type. Errors with "not connected"
/// when no session is live. The JS side sends camelCase
/// `conversationId`.
#[tauri::command]
async fn conversation_action(
    action: String,
    conversation_id: String,
    value: bool,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    if !matches!(
        action.as_str(),
        "set_pin" | "set_archived" | "set_muted"
    ) {
        return Err(format!("unknown conversation action: {action}"));
    }
    let manager = manager.inner().clone();
    let frame = serde_json::json!({
        "type": action,
        "conversation_id": conversation_id,
        "value": value,
    });
    let json = serde_json::to_string(&frame)
        .map_err(|e| format!("cannot encode conversation action: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to react to a message (Slice 3, second tier). `emoji:
/// null` removes the reaction — the field is always sent, null when
/// removing, so the phone can tell "remove" from "no emoji given".
/// Errors with "not connected" when no session is live. The JS side
/// sends camelCase `conversationId` / `messageId`.
#[tauri::command]
async fn set_reaction(
    conversation_id: String,
    message_id: String,
    emoji: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_reaction",
        "conversation_id": conversation_id,
        "message_id": message_id,
        "emoji": emoji,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode reaction request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to pin a message in its thread, or unpin it (Slice 3,
/// second tier). `message_id: null` unpins — the field is always sent,
/// null when unpinning, so the phone can tell "unpin" from "no message
/// given". Errors with "not connected" when no session is live. The JS
/// side sends camelCase `conversationId` / `messageId`.
#[tauri::command]
async fn set_pinned_message(
    conversation_id: String,
    message_id: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_pinned_message",
        "conversation_id": conversation_id,
        "message_id": message_id,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode pin request: {e}"))?;
    manager.send_sync_message(json).await
}

/// List the devices linked to the hub phone (stub: empty until pairing
/// lands — see `sync`).
#[tauri::command]
fn list_linked_devices() -> Vec<LinkedDevice> {
    sync::list_linked_devices()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // License gate (stub): currently always passes. When enforcement
    // lands, a non-valid result aborts launch before the window opens.
    if !license::check_license().is_valid() {
        eprintln!("Relay Desktop requires a valid active license to run.");
        std::process::exit(1);
    }

    // TLS needs a crypto provider before any ClientConfig is built.
    channel::install_crypto_provider();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        // Link previews: the frontend fetches the linked page's Open
        // Graph tags through the HTTP plugin (Rust-side reqwest), so
        // the webview never needs CORS. Direct fetches only — no proxy.
        .plugin(tauri_plugin_http::init())
        .plugin(
            tauri_plugin_sql::Builder::new()
                .add_migrations("sqlite:relay.db", db::migrations())
                .build(),
        )
        .setup(|app| {
            app.manage(Arc::new(ChannelManager::new(app.handle().clone())));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_device_identity,
            scan_for_phones,
            connect_to_phone,
            disconnect,
            get_connection_status,
            start_sync,
            request_messages,
            send_message,
            mark_read,
            mark_all_read,
            conversation_action,
            set_reaction,
            set_pinned_message,
            list_linked_devices
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
