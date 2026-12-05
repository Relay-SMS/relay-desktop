#[cfg(target_os = "linux")]
mod aec;
mod audio;
mod backup;
mod badge;
#[cfg(target_os = "windows")]
mod badge_icons_data;
mod channel;
mod clipboard;
mod db;
#[cfg(target_os = "linux")]
mod desktop_integration;
mod devices;
mod diag;
mod discovery;
mod external_open;
mod hfp;
mod keys;
mod known_hubs;
mod license;
mod media;
mod mic_test;
mod notes_crypto;
mod notifications;
mod ringtone;
mod signal_stickers;
mod sync;
mod voice_capture;
mod window_state;

use std::sync::Arc;

use channel::{ChannelManager, ConnectionStatus, HubTarget};
use discovery::DiscoveredPhone;
use known_hubs::KnownHub;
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
/// error. A sighting refreshes the last-known store for a hub already
/// in it (name, LAN host, TXT tunnel address when present) — it never
/// records a hub this computer has not connected to. A persistence
/// failure is logged, never an error for the scan.
#[tauri::command]
async fn scan_for_phones(
    app: tauri::AppHandle,
    timeout_secs: u64,
) -> Result<Vec<DiscoveredPhone>, String> {
    let timeout = std::time::Duration::from_secs(if timeout_secs == 0 { 5 } else { timeout_secs });
    let phones = discovery::scan_for_phones(timeout).await?;
    if let Ok(data_dir) = app.path().app_data_dir() {
        for phone in &phones {
            if phone.hub_id.is_empty() {
                continue;
            }
            if let Err(error) = known_hubs::note_sighting(
                &data_dir,
                &phone.hub_id,
                &phone.name,
                &phone.host,
                phone.tunnel_ip.as_deref(),
            ) {
                eprintln!("cannot record the discovered hub: {error}");
            }
        }
    }
    Ok(phones)
}

/// TLS-connect to a hub phone and authenticate; returns the status the
/// first attempt resolves to (connected, or failed with the reason).
/// Later changes arrive via the `connection-state` event.
///
/// `host` is the LAN address (from discovery); `tunnel_ip` the
/// tunnel address from the TXT `tip` record, when the phone's tunnel
/// is up. The candidate list is built from fresh discovery truth:
/// tunnel first iff a tunnel address is present, else LAN only. An
/// empty `host` means "no LAN address known" (a remote dial from the
/// last-known store, or a manual address typed by the user): the
/// tunnel candidate stands alone, and a successful connect stores the
/// address as the hub's tunnel address (keyed by the hub id from
/// `auth_ok`).
///
/// `hub_id` is the expected hub (from discovery / the stored link) —
/// the TLS pin is keyed by it, so a mismatch fails only this hub and
/// the caller can try another (with two hubs on one network a single
/// pin would deadlock pairing). The JS side sends camelCase `hubId`
/// / `tunnelIp`. An empty id (an old phone whose mDNS record carries
/// none, or a manual address with no hub known yet) falls back to the
/// legacy single pin file.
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
    tunnel_ip: Option<String>,
    hub_id: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<ConnectionStatus, String> {
    let manager = manager.inner().clone();
    let target = HubTarget::from_discovery(host, port, hub_id, tunnel_ip);
    Ok(manager.connect(target).await)
}

/// The hubs this computer has seen before, most recently seen first.
/// The frontend's "Known phones" list filters this to hubs actually
/// connected to (or the linked phone) — a hub merely seen on the LAN
/// is in the store but is not a known phone. An empty list means no
/// hub has ever been seen (or the store is unreadable — never an
/// error).
#[tauri::command]
fn list_known_hubs(app: tauri::AppHandle) -> Result<Vec<KnownHub>, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot find app data dir: {e}"))?;
    let mut hubs: Vec<KnownHub> = known_hubs::load_known_hubs(&data_dir)
        .into_values()
        .collect();
    hubs.sort_by(|a, b| b.last_seen.cmp(&a.last_seen));
    Ok(hubs)
}

/// Forget a known hub: remove its entry from the last-known store,
/// so it leaves the frontend's "Known phones" list, and delete its
/// pinned TLS fingerprint, so a forgotten phone leaves nothing
/// behind on this computer. Local only — it never touches the phone.
/// The fingerprint is deleted first: it is only consulted at
/// connect time, so deleting it cannot drop a live session, and a
/// failure there leaves the store untouched (an entry whose pin is
/// gone still reconnects — TOFU re-pins — so the user can retry the
/// remove). The frontend disables the remove button for the
/// currently-connected hub; even so, this command never disconnects.
/// Returns whether an entry was actually removed. The JS side sends
/// camelCase `hubId`.
#[tauri::command]
fn forget_known_hub(app: tauri::AppHandle, hub_id: String) -> Result<bool, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot find app data dir: {e}"))?;
    keys::delete_pinned_fingerprint(&data_dir, &hub_id)?;
    known_hubs::forget_known_hub(&data_dir, &hub_id)
}

/// Record a tunnel address the phone reported over the wire
/// (`sync_started` / `hub_status` — the TS engine owns sync payloads
/// and reports the one field Rust needs). A null `tunnel_ip` is a
/// no-op — it means "no tunnel right now", never "forget the stored
/// address". The JS side sends camelCase `hubId` / `tunnelIp`.
#[tauri::command]
fn note_hub_tunnel_ip(
    app: tauri::AppHandle,
    hub_id: String,
    tunnel_ip: Option<String>,
) -> Result<(), String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot find app data dir: {e}"))?;
    known_hubs::note_tunnel_ip(&data_dir, &hub_id, tunnel_ip.as_deref())?;
    Ok(())
}

/// Close the channel and stop reconnecting.
#[tauri::command]
fn disconnect(manager: tauri::State<'_, Arc<ChannelManager>>) {
    manager.disconnect();
}

/// Forget a linked phone: close the channel, stop reconnecting, and
/// delete that hub's pinned TLS fingerprint, so pairing again starts
/// from scratch. Only that hub's pin is deleted — other hubs' pins
/// survive. The frontend wipes the cached messages itself after this
/// returns. The JS side sends camelCase `hubId`.
#[tauri::command]
fn forget_phone(
    hub_id: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    manager.forget(&hub_id)
}

/// Current connection status.
#[tauri::command]
fn get_connection_status(manager: tauri::State<'_, Arc<ChannelManager>>) -> ConnectionStatus {
    manager.status()
}

/// Ask the hub to start (or restart) a sync: `mode` is `"full"` or
/// `"new_only"`, `since_message_id` the desktop's stored global cursor
/// (`"0"` on a first sync). Round 36: `since_note_message_id` is the
/// stored NOTE cursor (`"0"` on a first sync) — note messages live in
/// their own id space, so the hub needs their own cursor for the delta
/// path. An older phone ignores the unknown field and streams the
/// full notes snapshot instead. Builds the `sync_request` wire JSON
/// and enqueues it on the live session. Errors with "not connected"
/// when no session is live. The JS side sends `sinceMessageId` /
/// `sinceNoteMessageId` (camelCase) — see the invoke-key rule on
/// `scan_for_phones`.
#[tauri::command]
async fn start_sync(
    mode: String,
    since_message_id: Option<String>,
    since_note_message_id: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "sync_request",
        "mode": mode,
        "since_message_id": since_message_id.unwrap_or_else(|| "0".to_string()),
        "since_note_message_id": since_note_message_id.unwrap_or_else(|| "0".to_string()),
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

/// Ask the hub for a full contact snapshot (Slice 5 repair / retry).
/// The phone answers with `contacts` batches (or `contacts_error` when
/// it cannot sync contacts); the snapshot rides inside `sync_request`
/// on a normal sync, so this is only the on-demand path. Errors with
/// "not connected" when no session is live.
#[tauri::command]
async fn request_contacts(
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({ "type": "contacts_request" });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode contacts request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub for one contact photo (Slice 5). `address` is the
/// normalized number, exactly as it appears in the CONTACT payload —
/// the phone resolves it with the same lookup its own UI uses. The
/// phone answers with `attachment_chunk` frames (id
/// `avatar:<number>`, the Slice 4 machinery) or one
/// `attachment_error`. Errors with "not connected" when no session is
/// live.
#[tauri::command]
async fn request_avatar(
    address: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "avatar_request",
        "address": address,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode avatar request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub for one sticker-pack file's bytes (Round B pack
/// sync). The phone answers with `sticker_pack_file_chunk` frames
/// or one `sticker_pack_file_error`. Errors with "not connected"
/// when no session is live. The JS side sends camelCase `packId`
/// / `file`.
#[tauri::command]
async fn request_sticker_pack_file(
    pack_id: String,
    file: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "sticker_pack_file_request",
        "pack_id": pack_id,
        "file": file,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode sticker pack file request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to send a text message in an existing conversation
/// (Slice 3). `client_message_id` is the desktop's UUID v4 key for this
/// send — a retry reuses the same key, and the phone's dedup makes the
/// retry safe instead of double-sending. `reply_to_message_id` is the
/// quoted message's phone id, when this is a reply; a plain send omits
/// it entirely (the phone treats a missing id as "not a reply"). The
/// body goes as typed — the phone appends the user's signature itself,
/// exactly as its own composer does. Slice 4 adds an optional
/// `attachments` array (a JSON value passed through verbatim — each
/// entry is an upload reference or a sticker, see ARCHITECTURE.md);
/// a text send omits it entirely and is byte-identical to Slice 3.
/// Errors with "not connected" when no session is live. The JS side
/// sends camelCase `conversationId` / `clientMessageId` /
/// `replyToMessageId` / `attachments`.
#[tauri::command]
async fn send_message(
    conversation_id: String,
    body: String,
    client_message_id: String,
    reply_to_message_id: Option<String>,
    attachments: Option<serde_json::Value>,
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
    if let Some(attachments) = attachments {
        frame["attachments"] = attachments;
    }
    let json = serde_json::to_string(&frame)
        .map_err(|e| format!("cannot encode send request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to schedule a text message in an existing conversation
/// (Phase 2). `client_message_id` is the desktop's UUID v4 key for
/// this schedule — a retry after a lost ack reuses the same key, and
/// the phone's dedup makes the retry safe instead of double-
/// scheduling. `send_at` is the send time in epoch millis. The phone
/// acks with `message_scheduled`, refuses via `message_failed`, and
/// the fired message arrives as `message_new` carrying the key. Text
/// only — scheduled media is out of this phase. Errors with "not
/// connected" when no session is live. The JS side sends camelCase
/// `conversationId` / `clientMessageId` / `sendAt`.
#[tauri::command]
async fn schedule_message(
    conversation_id: String,
    body: String,
    client_message_id: String,
    send_at: i64,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "schedule_message",
        "conversation_id": conversation_id,
        "body": body,
        "client_message_id": client_message_id,
        "send_at": send_at,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode schedule request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to cancel a scheduled message (Phase 2 follow-up).
/// `client_message_id` is the desktop's UUID v4 key for the schedule —
/// the same key the `schedule_message` frame carried, so the phone
/// cancels by it (not by its own row id). The phone acks with
/// `schedule_cancelled`, idempotently (an unknown or already-fired key
/// still acks); only a genuine internal failure answers
/// `message_failed`. Errors with "not connected" when no session is
/// live — the caller refuses the cancel then, instead of queueing it
/// (the schedule stays on the phone). The JS side sends camelCase
/// `clientMessageId`.
#[tauri::command]
async fn cancel_scheduled(
    client_message_id: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "cancel_scheduled",
        "client_message_id": client_message_id,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode cancel request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to cancel a phone-originated scheduled message
/// (round 71, item 19 — the phone → desktop scheduled listing).
/// `message_id` is the phone's scheduled-message row id for the
/// schedule — the phone created it, so there is no desktop client key
/// to cancel by. The phone acks with `schedule_cancelled` carrying
/// `message_id`, idempotently (an unknown or already-fired row id
/// still acks); only a genuine internal failure answers
/// `message_failed`. Errors with "not connected" when no session is
/// live — the caller refuses the cancel then, instead of queueing it
/// (the schedule stays on the phone). The JS side sends camelCase
/// `messageId`.
#[tauri::command]
async fn cancel_scheduled_by_id(
    message_id: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "cancel_scheduled_by_id",
        "message_id": message_id,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode cancel request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub for one attachment's bytes (Slice 4 download). The phone
/// answers with `attachment_chunk` frames (64 KiB of raw bytes each,
/// base64url) or one `attachment_error`; `message_id` is the membership
/// guard — the phone verifies the attachment belongs to that message
/// and the message to a non-vault conversation. Errors with "not
/// connected" when no session is live. The JS side sends camelCase
/// `attachmentId` / `messageId`.
#[tauri::command]
async fn request_attachment(
    attachment_id: String,
    message_id: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "attachment_request",
        "attachment_id": attachment_id,
        "message_id": message_id,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode attachment request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Begin an attachment upload (Slice 4 send path): one file of one
/// media send. `client_message_id` keys the whole upload session (one
/// send's attachments share it); `index` is the attachment's position
/// in the send (0-based). The phone answers `attachment_upload_ready`
/// (validated, staging file created — no chunks before it) or
/// `attachment_upload_error`. `file_name` is omitted when the staged
/// item has none (the phone falls back to a generated name). Errors
/// with "not connected" when no session is live. The JS side sends
/// camelCase `clientMessageId` / `mimeType` / `fileName` / `sizeBytes`.
#[tauri::command]
async fn upload_attachment_start(
    client_message_id: String,
    index: u32,
    mime_type: String,
    file_name: Option<String>,
    size_bytes: u64,
    sha256: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let mut frame = serde_json::json!({
        "type": "attachment_upload_start",
        "client_message_id": client_message_id,
        "index": index,
        "mime_type": mime_type,
        "size_bytes": size_bytes,
        "sha256": sha256,
    });
    if let Some(file_name) = file_name {
        frame["file_name"] = serde_json::Value::String(file_name);
    }
    let json = serde_json::to_string(&frame)
        .map_err(|e| format!("cannot encode upload start: {e}"))?;
    manager.send_sync_message(json).await
}

/// Send one chunk of an attachment upload (Slice 4 send path): 64 KiB
/// of raw bytes as base64url, at raw byte `offset` (the phone appends
/// and checks contiguity — a gap fails the upload). Chunks stream with
/// no per-chunk ack; the phone answers `attachment_upload_done` (size +
/// SHA-256 verified) or `attachment_upload_error` after the final
/// chunk. Errors with "not connected" when no session is live. The JS
/// side sends camelCase `clientMessageId` / `dataBase64url` /
/// `isFinal` — the parameter is `is_final` here because `final` is a
/// reserved Rust keyword; the wire field is still `"final"`.
#[tauri::command]
async fn upload_attachment_chunk(
    client_message_id: String,
    index: u32,
    offset: u64,
    data_base64url: String,
    is_final: bool,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "attachment_upload_chunk",
        "client_message_id": client_message_id,
        "index": index,
        "offset": offset,
        "data_base64url": data_base64url,
        "final": is_final,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode upload chunk: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to dial a number (live audio calling, the Wi-Fi dial
/// path — the phone places the call itself). The phone answers with
/// `dial_result` (ok / refused) and reports the connect via
/// `call_state`. Errors with "not connected" when no session is live
/// — the caller falls back to the HFP dial then (see
/// `SyncEngine.dialCall` in `src/lib/sync.ts`). The JS side sends
/// `number` as-is (the phone validates it).
#[tauri::command]
async fn dial_request(
    number: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "dial_request",
        "number": number,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode dial request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to end the current call (live audio calling, the
/// Wi-Fi hangup path — the phone ends it itself via
/// `TelecomManager.endCall`). The phone answers with
/// `end_call_result` (ok / refused) and reports the end via
/// `call_state`. Errors with "not connected" when no session is
/// live. A refused end is never a protocol violation — the
/// desktop keeps the popup up for a retry (see
/// `requestEndCallViaSync` in `src/lib/calls.ts`).
#[tauri::command]
async fn end_call_request(
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({ "type": "end_call_request" });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode end-call request: {e}"))?;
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

/// Round 69, item 3(a) — ask the hub to send one read receipt to a
/// conversation's peer: "everything dated at or before `read_up_to`
/// has been read" (the phone sends the 0x07 data SMS, mobile round
/// 68). The phone owns the gating — its own read-receipt toggle, 1:1
/// only, live E2E session — so the desktop sends whenever it marks a
/// 1:1 encrypted thread read, and the phone drops the frame when the
/// gates fail. Fire-and-forget, like `mark_read`: no ack frame comes
/// back, and an unknown type on an older phone is its problem to
/// ignore, not this command's. Errors with "not connected" when no
/// session is live. The JS side sends camelCase `readUpTo`.
#[tauri::command]
async fn send_read_receipt(
    conversation_id: String,
    read_up_to: i64,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "send_read_receipt",
        "conversation_id": conversation_id,
        "read_up_to": read_up_to,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode send-read-receipt request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Gap 4b — the group half of `send_read_receipt`: ask the hub to
/// send one group read receipt to a conversation's members:
/// "everything dated at or before `read_up_to` has been read" (the
/// phone sends the 0x08 group frame, wave 1). Same shape as the 1:1
/// command — same field names, same decimal-string conversation id,
/// same ms timestamp — only the frame type differs. The phone owns
/// the gating — conversation exists, ≥2 addresses, group Encrypted,
/// its own read-receipts toggle — so the desktop sends whenever it
/// marks an encrypted group thread read, and the phone drops the
/// frame when the gates fail. Fire-and-forget, like
/// `send_read_receipt`: no ack frame comes back, and an unknown
/// type on an older phone is its problem to ignore, not this
/// command's. Errors with "not connected" when no session is live.
/// The JS side sends camelCase `readUpTo`.
#[tauri::command]
async fn send_group_read_receipt(
    conversation_id: String,
    read_up_to: i64,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "send_group_read_receipt",
        "conversation_id": conversation_id,
        "read_up_to": read_up_to,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode send-group-read-receipt request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Round 70 — ask the hub to send a typing indication to a
/// conversation's peer: `typing: true` starts it, `false` stops it
/// (the phone sends the 0x04 typing packet for 1:1 / 0x05 for
/// groups, mobile round 70). The phone owns the gating — its own
/// typing toggle, encrypted peer — so the desktop sends whenever
/// the composer holds text on an encrypted thread, and the phone
/// drops the frame when the gates fail. Fire-and-forget, like
/// `send_read_receipt`: no ack frame comes back, and an unknown
/// type on an older phone is its problem to ignore, not this
/// command's. Errors with "not connected" when no session is live.
/// The JS side sends camelCase `conversationId`.
#[tauri::command]
async fn send_typing(
    conversation_id: String,
    typing: bool,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "send_typing",
        "conversation_id": conversation_id,
        "typing": typing,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode send-typing request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Gap 2 — ask the hub to send a presence indication to a
/// conversation's peer: `viewing: true` means this desktop is
/// looking at the thread right now, `false` means it left (the
/// phone forwards it as the 0x06 presence packet for 1:1 / the
/// group variant, mobile round 67+). The phone owns the gating —
/// its own presence toggle, encrypted peer — so the desktop sends
/// whenever a thread is open, and the phone drops the frame when
/// the gates fail. Same shape as `send_typing` for 1:1 and groups
/// alike — the hub routes by conversation. Fire-and-forget, like
/// `send_typing`: no ack frame comes back, and an unknown type on
/// an older phone is its problem to ignore, not this command's.
/// Errors with "not connected" when no session is live. The JS
/// side sends camelCase `conversationId`; `t` is the desktop's
/// send time (informational — the hub re-stamps receipt time,
/// like the `presence` frame).
#[tauri::command]
async fn send_presence(
    conversation_id: String,
    viewing: bool,
    t: u64,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "send_presence",
        "conversation_id": conversation_id,
        "viewing": viewing,
        "t": t,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode send-presence request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to set one flag on one conversation (Slice 3): `action`
/// is the wire type itself — `set_pin` | `set_archived` | `set_muted` |
/// `set_blocked` — and `value` the new state. One command for the
/// pin/archive/mute/block family; anything else is a frontend bug,
/// refused here rather than sent to the phone as an unknown type.
/// Errors with "not connected" when no session is live. The JS side
/// sends camelCase `conversationId`.
#[tauri::command]
async fn conversation_action(
    action: String,
    conversation_id: String,
    value: bool,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    if !matches!(
        action.as_str(),
        "set_pin" | "set_archived" | "set_muted" | "set_blocked"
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

/// Ask the hub to mute or unmute a whole category (the phone is the
/// source of truth for category mutes; the desktop mirrors them). The
/// phone answers with `action_result` and re-sends the full
/// `category_mutes` set on change. Errors with "not connected" when
/// no session is live.
#[tauri::command]
async fn set_category_muted(
    category: String,
    muted: bool,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_category_muted",
        "category": category,
        "muted": muted,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode category mute request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to set the maps provider (round 57 — the first
/// last-write-wins setting: the phone wins on first sync, after that
/// the newer write wins). `updated_at` is the write marker (epoch
/// millis) — the phone applies the write only when it is strictly
/// newer than its stored marker. The phone answers with
/// `action_result` and re-sends the full `maps_provider` state on
/// change. Errors with "not connected" when no session is live.
#[tauri::command]
async fn set_maps_provider(
    provider: String,
    updated_at: i64,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_maps_provider",
        "provider": provider,
        "updated_at": updated_at,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode maps provider request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Round 62 — ask the hub to set one conversation's per-chat accent
/// (`color` null clears it back to the default accent). A gradient
/// pick sends `gradient` (the bare preset id, e.g. `olive`) with
/// `color` null — the two are mutually exclusive on the frame, like
/// the phone's snapshot. The phone answers with `action_result` and
/// the applied accent rides back to every session on the next
/// `conversation_updated`. Errors with "not connected" when no
/// session is live.
#[tauri::command]
async fn set_chat_color(
    conversation_id: String,
    color: Option<String>,
    gradient: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_chat_color",
        "conversation_id": conversation_id,
        "color": color,
        "gradient": gradient,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode chat color request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Round 72 — background sync: ask the hub to set one
/// conversation's background (`set_chat_background` frame). `kind`
/// is `image` (with `image_b64`, the downscaled JPEG as standard
/// base64, and the effective `brightness` 0–100), `color` (with
/// `color`, a `#RRGGBB`), or `clear`. The hub applies it and
/// forwards it to the other linked devices; it answers nothing, and
/// the applied background rides back on the hub's
/// `set_chat_background` echo. An unknown kind is refused here
/// rather than sent to the phone as an unknown frame. Errors with
/// "not connected" when no session is live. The JS side sends
/// camelCase keys (`conversationId`, `imageB64`).
#[tauri::command]
async fn set_chat_background(
    conversation_id: String,
    kind: String,
    color: Option<String>,
    image_b64: Option<String>,
    brightness: Option<i64>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    if !matches!(kind.as_str(), "image" | "color" | "clear") {
        return Err(format!("unknown chat background kind: {kind}"));
    }
    let manager = manager.inner().clone();
    let mut value = serde_json::json!({
        "type": "set_chat_background",
        "conversation_id": conversation_id,
        "kind": kind,
    });
    if let Some(color) = color {
        value["color"] = serde_json::Value::String(color);
    }
    if let Some(image_b64) = image_b64 {
        value["image_b64"] = serde_json::Value::String(image_b64);
    }
    if let Some(brightness) = brightness {
        value["brightness"] = serde_json::json!(brightness);
    }
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode chat background request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Round 71, group UI — ask the hub to rename a group (any member
/// can rename it; the new name syncs to every Relay user in the
/// group). The wire field is `custom_name` (null clears — this
/// command only ever sets). Fire-and-forget: the hub answers
/// NOTHING either way, and the new name rides back to every session
/// on the next `conversation_updated` (the hub normalizes the name
/// to 40 chars and broadcasts the 0x0B packet to the group's Relay
/// members itself; a linked device never builds one). Errors with
/// "not connected" when no session is live. The phone side
/// (Android item 12) documents the frame in SYNC_PROTOCOL.md.
#[tauri::command]
async fn rename_conversation(
    conversation_id: String,
    name: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "rename_conversation",
        "conversation_id": conversation_id,
        "custom_name": name,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode rename conversation request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Round 42 — ask the hub to mark a 1:1 peer's safety number
/// verified or clear the verification (the phone owns the keys; the
/// desktop only records the user's manual check). The phone answers
/// with `action_result` (the address echoed) and re-sends the full
/// `e2e_safety_numbers` set on change. Errors with "not connected"
/// when no session is live.
#[tauri::command]
async fn set_e2e_verified(
    address: String,
    verified: bool,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_e2e_verified",
        "address": address,
        "verified": verified,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode e2e verified request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Round 42 — ask the hub to re-probe a 1:1 peer for Relay E2E (the
/// desktop can't send SMS — the probe is the phone's job). The phone
/// answers with `action_result` (the address echoed); a successful
/// probe re-sends the full `e2e_safety_numbers` set and may add an
/// `e2e_notices` entry. Errors with "not connected" when no session
/// is live. `method` is the box's popup choice ("standard" =
/// data-SMS probe, "alternate" = regular-SMS RLYH: probe); an older
/// phone build ignores the field and runs a standard probe.
#[tauri::command]
async fn retry_e2e_probe(
    address: String,
    method: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "retry_e2e_probe",
        "address": address,
        "method": method,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode e2e probe request: {e}"))?;
    manager.send_sync_message(json).await
}

/// GAP 12-desktop — ask the hub to flip one Encryption-settings
/// toggle. The phone answers with `action_result` (the setting
/// echoed) and re-sends the full `encryption_settings` set on
/// change. `setting` is one of the four snapshot field names
/// (`auto_discover_relay_contacts`, `typing_indicators`,
/// `presence_indicators`, `read_receipts`). Errors with "not
/// connected" when no session is live.
#[tauri::command]
async fn set_encryption_setting(
    setting: String,
    value: bool,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_encryption_setting",
        "setting": setting,
        "value": value,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode encryption setting request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Round 73 follow-up — ask the hub to change one Display-settings
/// value. The phone answers with `action_result` (the setting
/// echoed) and re-sends the full `display_settings` set on change.
/// `setting` is one of the three snapshot field names
/// (`show_avatars`, `show_categories`, `preview_lines`); `value`
/// is the new state — a JSON boolean for the two toggles, `1 | 2`
/// for `preview_lines` — so it rides as a `serde_json::Value`, not
/// a bool. Errors with "not connected" when no session is live.
#[tauri::command]
async fn set_display_setting(
    setting: String,
    value: serde_json::Value,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_display_setting",
        "setting": setting,
        "value": value,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode display setting request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Round 74 — ask the hub to change the phone's OWN profile.
/// The phone answers with `action_result` and re-sends the full
/// `own_profile` frame on change. `display_name` is the new name
/// (≤ 50 chars, null clears it); `avatar_base64` is the 96 px
/// thumbnail as standard base64 (JPEG, ≤ 8 KB), or null to leave
/// the avatar unchanged. Errors with "not connected" when no
/// session is live.
#[tauri::command]
async fn set_profile(
    display_name: Option<String>,
    avatar_base64: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_profile",
        "display_name": display_name,
        "avatar_base64": avatar_base64,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode profile request: {e}"))?;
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

/// Ask the hub to edit one of the user's own encrypted text
/// messages. The hub validates (own + encrypted + an
/// `e2e_message_id`) and answers with `message_updated` or an
/// `action_result` refusal (`action: "edit_message"`). Errors with
/// "not connected" when no session is live. The JS side sends
/// camelCase `messageId`.
#[tauri::command]
async fn edit_message(
    message_id: String,
    body: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "edit_message",
        "message_id": message_id,
        "body": body,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode edit message request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to delete one message: `scope: "me"` removes it from
/// the user's own devices, `scope: "everyone"` also deletes it for
/// the peer (own encrypted text only — the hub validates). The hub
/// answers with `message_deleted` or an `action_result` refusal
/// (`action: "delete_message"`). Errors with "not connected" when
/// no session is live. The JS side sends camelCase `messageId`.
#[tauri::command]
async fn delete_message(
    message_id: String,
    scope: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    if !matches!(scope.as_str(), "me" | "everyone") {
        return Err(format!("unknown delete scope: {scope}"));
    }
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "delete_message",
        "message_id": message_id,
        "scope": scope,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode delete message request: {e}"))?;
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

/// Ask the hub to create a conversation with the given addresses (the
/// New Group flow). `addresses` is a non-empty array of normalized
/// numbers, exactly as the desktop stores them; `custom_name` is the
/// optional group name — omitted when the group is unnamed, so the
/// phone shows member names. There is no client message id: the phone
/// answers with `conversation_created` carrying the full CONVERSATION
/// payload (the existing conversation, when a group with the same
/// members already exists), or refuses with an `action_result` for
/// `create_conversation`. Errors with "not connected" when no session
/// is live — the caller refuses then, instead of queueing. The JS side
/// sends camelCase `customName`.
#[tauri::command]
async fn create_conversation(
    addresses: Vec<String>,
    custom_name: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let mut frame = serde_json::json!({
        "type": "create_conversation",
        "addresses": addresses,
    });
    if let Some(name) = custom_name {
        frame["custom_name"] = serde_json::Value::String(name);
    }
    let json = serde_json::to_string(&frame)
        .map_err(|e| format!("cannot encode create request: {e}"))?;
    manager.send_sync_message(json).await
}

// ---------------------------------------------------------------------------
// Round 36: notes (phase 2) — the client→server note frames. Same shape
// as `send_message` / `create_conversation`: build the wire JSON,
// enqueue it on the live session, "not connected" when none is live.
// ---------------------------------------------------------------------------

/// Ask the hub to create a note. `client_note_id` is the desktop's
/// UUID v4 dedup key — a retry reuses the same key, and the hub
/// dedups on it. The phone answers with `note_created` (the full
/// note) or an `action_result` refusal (`action: "create_note"`).
/// Errors with "not connected" when no session is live. The JS side
/// sends camelCase `clientNoteId`.
#[tauri::command]
async fn create_note(
    client_note_id: String,
    title: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "create_note",
        "client_note_id": client_note_id,
        "title": title,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode create note request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to save an entry in a note. `client_message_id` is the
/// desktop's UUID v4 key for the save — a retry reuses the same key,
/// and the phone's dedup makes the retry safe instead of
/// double-saving. `attachments` is the Slice 4 wire array, passed
/// through verbatim (a text save omits it entirely). The phone
/// answers with `note_message_saved` or `note_message_failed`.
/// Errors with "not connected" when no session is live. The JS side
/// sends camelCase `clientMessageId` / `noteId` / `attachments`.
#[tauri::command]
async fn save_note_message(
    client_message_id: String,
    note_id: String,
    body: String,
    attachments: Option<serde_json::Value>,
    reply_to_message_id: Option<String>,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let mut frame = serde_json::json!({
        "type": "save_note_message",
        "client_message_id": client_message_id,
        "note_id": note_id,
        "body": body,
    });
    if let Some(attachments) = attachments {
        frame["attachments"] = attachments;
    }
    // Round 71, item 18 — a reply carries the quoted entry's id; the
    // phone stores it and sends it back on `note_messages_batch` /
    // `note_message_new`. Omitted when this is not a reply.
    if let Some(reply_to) = reply_to_message_id {
        frame["reply_to_message_id"] = serde_json::Value::String(reply_to);
    }
    let json = serde_json::to_string(&frame)
        .map_err(|e| format!("cannot encode save note message request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to edit a note entry's text (phase 2 — note messages
/// are editable). The phone answers with `note_message_updated` (the
/// full updated message) or an `action_result` refusal (`action:
/// "edit_note_message"`). Errors with "not connected" when no session
/// is live. The JS side sends camelCase `noteId` / `messageId`.
#[tauri::command]
async fn edit_note_message(
    note_id: String,
    message_id: String,
    body: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "edit_note_message",
        "note_id": note_id,
        "message_id": message_id,
        "body": body,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode edit note message request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to rename a note. The phone answers with
/// `action_result` (`action: "rename_note"`) and the live
/// `note_updated` push confirms it. Errors with "not connected" when
/// no session is live. The JS side sends camelCase `noteId`.
#[tauri::command]
async fn rename_note(
    note_id: String,
    title: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "rename_note",
        "note_id": note_id,
        "title": title,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode rename note request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to delete a note (with all its entries). The phone
/// answers with `action_result` (`action: "delete_note"`) and the
/// live `note_deleted` push confirms it. Errors with "not connected"
/// when no session is live. The JS side sends camelCase `noteId`.
#[tauri::command]
async fn delete_note(
    note_id: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "delete_note",
        "note_id": note_id,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode delete note request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to delete one entry from a note. The phone answers
/// with `action_result` (`action: "delete_note_message"`) and the
/// live `note_message_deleted` push confirms it. Errors with "not
/// connected" when no session is live. The JS side sends camelCase
/// `noteId` / `messageId`.
#[tauri::command]
async fn delete_note_message(
    note_id: String,
    message_id: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "delete_note_message",
        "note_id": note_id,
        "message_id": message_id,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode delete note message request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub to set one flag on one note (`set_note_pin` /
/// `set_note_archived`, sent as the wire type itself — the same
/// shape as `conversation_action`). The phone answers with
/// `action_result` and the live `note_updated` push confirms it.
/// Errors with "not connected" when no session is live. The JS side
/// sends camelCase `noteId`.
#[tauri::command]
async fn note_action(
    action: String,
    note_id: String,
    value: bool,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    if !matches!(action.as_str(), "set_note_pin" | "set_note_archived") {
        return Err(format!("unknown note action: {action}"));
    }
    let manager = manager.inner().clone();
    let frame = serde_json::json!({
        "type": action,
        "note_id": note_id,
        "value": value,
    });
    let json = serde_json::to_string(&frame)
        .map_err(|e| format!("cannot encode note action request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Ask the hub for one page of one note: entries with id strictly
/// below `before_id` (`"0"` = newest), newest first, at most `limit`
/// rows (the hub caps at 200). The hub answers with one
/// `note_messages_batch`. Errors with "not connected" when no session
/// is live. The JS side sends camelCase `noteId` / `beforeId`.
#[tauri::command]
async fn note_messages_request(
    note_id: String,
    before_id: String,
    limit: u32,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "note_messages_request",
        "note_id": note_id,
        "before_id": before_id,
        "limit": limit,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode note messages request: {e}"))?;
    manager.send_sync_message(json).await
}

/// List the devices linked to the hub phone (stub: empty until pairing
/// lands — see `sync`).
#[tauri::command]
fn list_linked_devices() -> Vec<LinkedDevice> {
    sync::list_linked_devices()
}

/// Ask the hub to set one contact's photo (round 3, item 9): the
/// desktop picked a photo for a contact (the detail pane's camera
/// badge) and sends the prepared 512 px JPEG to the phone, which
/// writes it to the contact's PHOTO row. `address` is the normalized
/// number, exactly as it appears in the CONTACT payload;
/// `photo_base64url` is the JPEG bytes as base64url (the protocol's
/// byte alphabet, like the chunk frames). The photo rides in one
/// frame — a 512 px JPEG is small (tens of KB), so the Slice 4
/// chunking is not needed. The phone answers with `action_result`
/// (`action: "set_contact_photo"`, `address` echoed). Errors with
/// "not connected" when no session is live. The JS side sends
/// camelCase `photoBase64url`.
#[tauri::command]
async fn set_contact_photo(
    address: String,
    photo_base64url: String,
    manager: tauri::State<'_, Arc<ChannelManager>>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    let value = serde_json::json!({
        "type": "set_contact_photo",
        "address": address,
        "photo_base64url": photo_base64url,
    });
    let json = serde_json::to_string(&value)
        .map_err(|e| format!("cannot encode set contact photo request: {e}"))?;
    manager.send_sync_message(json).await
}

/// Save-as for the media tabs: copy a cached attachment (or avatar)
/// to a path the user chose in the save dialog. A dedicated command
/// (not the fs plugin) so the destination can be anywhere the user
/// picks — the fs plugin is scoped to $APPDATA and cannot write
/// outside it. The SOURCE is validated hard: a relative path under
/// `attachments/` or `avatars/`, no `..`, no absolute path — the
/// frontend only ever passes back a `localPath` it got from the
/// cache, but the check costs nothing. Round 36: `decrypt` decrypts
/// a note attachment's envelope while copying, so the exported file
/// is the plaintext the user asked for (the user explicitly exported
/// it — same rule as the phone's save-as); without it the copy is
/// byte-identical, as before.
#[tauri::command]
fn save_cached_file(
    app: tauri::AppHandle,
    source: String,
    dest: String,
    decrypt: Option<bool>,
) -> Result<(), String> {
    use std::path::Component;
    let rel = std::path::Path::new(&source);
    if rel.is_absolute() {
        return Err("source must be a relative cache path".to_string());
    }
    if rel
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("source must not contain ..".to_string());
    }
    let first_ok = matches!(
        rel.components().next(),
        Some(Component::Normal(name)) if name == "attachments" || name == "avatars"
    );
    if !first_ok {
        return Err("source must be under attachments/ or avatars/".to_string());
    }
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot find app data dir: {e}"))?;
    let src = data_dir.join(rel);
    if decrypt.unwrap_or(false) {
        let envelope = std::fs::read(&src)
            .map_err(|e| format!("could not read the cached file: {e}"))?;
        let plaintext = notes_crypto::decrypt_cached_file(&data_dir, &envelope)?;
        std::fs::write(&dest, plaintext)
            .map_err(|e| format!("could not save the file: {e}"))?;
        return Ok(());
    }
    std::fs::copy(&src, &dest).map_err(|e| format!("could not save the file: {e}"))?;
    Ok(())
}

/// Read a photo the user picked in the open dialog (round 3, item 9 —
/// the contact-avatar picker): returns the file's bytes as base64url
/// for the frontend's canvas crop. A dedicated command (not the fs
/// plugin) so the source can be anywhere the user picks — the fs
/// plugin is scoped to $APPDATA and cannot read outside it. The path
/// comes from the OS picker, so reading it is user-authorized by
/// construction; the 25 MB cap keeps an absurd pick (a raw photo
/// library file) from ballooning the webview. The frontend decodes
/// the bytes and rejects non-images with a visible message.
#[tauri::command]
fn read_picked_photo(path: String) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = std::fs::read(&path).map_err(|e| format!("could not read the file: {e}"))?;
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("that file is too big to use as a photo".to_string());
    }
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// Round 62, item 15 — read a file the user dropped onto the window:
/// returns the file's bytes as base64url for the frontend, which
/// builds a `File` from them and stages it like a picked file. The
/// mirror of `read_picked_photo` (same dedicated-command shape, same
/// 25 MB cap): Tauri's drag-drop handler claims every drop and hands
/// the frontend paths, not `File` objects, so the bytes have to come
/// back through a command — and the fs plugin is scoped to $APPDATA
/// and cannot read a drop from anywhere else. The path comes from
/// the user's own drag onto the window, so reading it is
/// user-authorized by construction — exactly the `read_picked_photo`
/// reasoning. No registry of "noted" paths: `read_picked_photo`
/// already reads any frontend-named path, so a registry here would
/// not change what the frontend can read.
#[tauri::command]
fn read_dropped_file(path: String) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = std::fs::read(&path).map_err(|e| format!("could not read the file: {e}"))?;
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("that file is too big to send".to_string());
    }
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

// ---------------------------------------------------------------------------
// Round 50, part 5 — desktop backups (`.smsbk` / `.notebk`).
// ---------------------------------------------------------------------------

/// The backup magic for a frontend `magic` string ("SMBK" / "NTBK").
/// The string comes from the frontend's constants, never from user
/// input, so an unknown value is a bug, not a user error.
fn parse_backup_magic(magic: &str) -> Result<&'static [u8; 4], String> {
    match magic {
        "SMBK" => Ok(backup::MAGIC_SMSBK),
        "NTBK" => Ok(backup::MAGIC_NOTBK),
        _ => Err(format!("unknown backup format: {magic}")),
    }
}

/// Write an encrypted backup file: the envelope is built in
/// `backup.rs` (same bytes as the phone writes), the size cap is
/// enforced BEFORE opening the destination (opening truncates — a
/// too-large backup must not destroy the previous file), and the
/// written size is re-read afterwards, mirroring the phone's
/// write-then-verify: a truncated file passes the header check and
/// only fails at AEAD open, which the user would read as a wrong
/// passphrase. Returns the bytes written. The passphrase is never
/// logged or persisted.
#[tauri::command]
fn backup_write_file(
    path: String,
    magic: String,
    plaintext: String,
    password: String,
) -> Result<u64, String> {
    let magic = parse_backup_magic(&magic)?;
    let cap = backup::max_restore_bytes(magic).unwrap_or(0);
    let file_bytes = backup::encrypt_backup(magic, plaintext.as_bytes(), &password)?;
    if file_bytes.len() > cap {
        return Err(format!(
            "backup would be {} B, above the {} B cap its own reader enforces",
            file_bytes.len(),
            cap
        ));
    }
    std::fs::write(&path, &file_bytes)
        .map_err(|e| format!("could not write the backup file: {e}"))?;
    let written = std::fs::metadata(&path)
        .map(|meta| meta.len())
        .map_err(|e| format!("could not verify the backup file: {e}"))?;
    if written != file_bytes.len() as u64 {
        return Err(format!(
            "backup written incompletely: {written} B on disk, {} B expected",
            file_bytes.len()
        ));
    }
    Ok(written)
}

/// Read + decrypt a backup file back to its JSON plaintext (the
/// frontend parses and imports it). The read is chunked with a hard
/// cap — a hostile file is cut off as soon as it exceeds the cap,
/// without allocating the rest first (same rule as the phone's
/// `readBackupFile`). A bad UTF-8 plaintext reads as "invalid JSON
/// payload", like the phone's parse failure.
#[tauri::command]
fn backup_read_file(path: String, magic: String, password: String) -> Result<String, String> {
    use std::io::Read;

    let magic = parse_backup_magic(&magic)?;
    let cap = backup::max_restore_bytes(magic).unwrap_or(0);
    let mut file =
        std::fs::File::open(&path).map_err(|e| format!("could not read the backup file: {e}"))?;
    let mut bytes = Vec::with_capacity(64 * 1024);
    let mut chunk = [0u8; 8 * 1024];
    loop {
        let read = file
            .read(&mut chunk)
            .map_err(|e| format!("could not read the backup file: {e}"))?;
        if read == 0 {
            break;
        }
        if bytes.len() + read > cap {
            return Err(format!("backup file too large (>{cap} bytes)"));
        }
        bytes.extend_from_slice(&chunk[..read]);
    }
    let plain = backup::decrypt_backup(magic, &bytes, &password)?;
    String::from_utf8(plain).map_err(|_| "invalid JSON payload".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // AppImage desktop integration (Linux only): a first launch from an
    // AppImage writes the .desktop entry + icons into ~/.local/share so
    // Wayland docks can match the window to Relay's icon. Runs before
    // anything else so the entry exists before the window's app id is
    // ever resolved. Best-effort, never fails the launch.
    #[cfg(target_os = "linux")]
    desktop_integration::install();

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
        // Slice 4: the attachment-bytes cache on disk. Local file IO
        // only — no network, no telemetry. Scoped to
        // $APPDATA/attachments/** and $APPDATA/avatars/** (Slice 5
        // contact photos) in capabilities/default.json.
        .plugin(tauri_plugin_fs::init())
        // Media tabs — the save-as dialog (native OS picker).
        .plugin(tauri_plugin_dialog::init())
        // System notifications (new-message toasts; the click handler
        // lives in the frontend).
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_sql::Builder::new()
                .add_migrations("sqlite:relay.db", db::migrations())
                .build(),
        )
        // Webview permissions (round 70): the app never registered
        // one, so wry never connected to WebKitGTK's
        // permission-request signal and WebKitGTK denied every
        // getUserMedia call by default — which is why voice
        // recording failed with "not available" while calls (native
        // Rust audio, no webview involved) worked. Allow the
        // microphone (voice recording's getUserMedia fallback) and
        // the camera (video calls); everything else falls through
        // to the default handling. Tauri 2.12.5: the handler
        // receives the `PermissionKind` and returns the desired
        // `PermissionResponse`; Linux is "fully supported via
        // WebKitGTK's permission-request signal" (wry 0.57.2 maps
        // `PermissionKind::Microphone` to WebKitGTK's
        // `UserMediaPermissionRequest`).
        .on_permission_request(|_, kind| {
            use tauri::webview::{PermissionKind, PermissionResponse};
            match kind {
                PermissionKind::Microphone | PermissionKind::Camera => {
                    PermissionResponse::Allow
                }
                _ => PermissionResponse::Default,
            }
        })
        .setup(|app| {
            // Window geometry first (see `window_state.rs`): the
            // config starts the main window hidden, and this
            // restores the size/position/maximized state from last
            // shutdown (clamped to a visible monitor), shows the
            // window, and records later resizes/moves. First, so
            // nothing later in setup can leave the window hidden.
            // Best-effort throughout — a missing or malformed state
            // file just means the config defaults.
            window_state::restore_and_track(app);
            app.manage(Arc::new(ChannelManager::new(app.handle().clone())));
            // Bluetooth HFP hands-free calling (Linux only — see
            // `hfp.rs`): the session manager plus its background
            // monitor, which polls the telephony backends and emits
            // `hfp-call-state` / `hfp-status-changed`. The monitor
            // starts here so the status cache is fresh by the time
            // the frontend asks; on macOS/Windows `start` is a no-op
            // and `hfp_status` reports unavailable.
            let hfp = Arc::new(hfp::HfpManager::new(app.handle().clone()));
            hfp.start();
            app.manage(hfp);
            // Voice playback: the one native rodio player (see
            // `audio.rs`) — one clip at a time, shared by every
            // voice-message row.
            app.manage(audio::AudioPlayer::new());
            // Microphone test: the live level meter (see
            // `mic_test.rs`) — one test at a time, driven from
            // Settings → Advanced.
            app.manage(mic_test::MicTestManager::new(app.handle().clone()));
            // Voice-message recording: the native mic capture (see
            // `voice_capture.rs`) — one capture at a time, driven
            // from the composer mic button.
            app.manage(voice_capture::VoiceCaptureManager::new());
            // Runtime video playback (see `media.rs`): live decode
            // sessions, keyed by the frontend's session id.
            app.manage(Arc::new(media::PlayerState::new()));
            // Error log (permanent): Rust panics go to the local
            // error log. A missing data dir just skips the hook —
            // never a launch failure.
            if let Ok(data_dir) = app.path().app_data_dir() {
                diag::install_panic_hook(data_dir);
            }
            // Linux (X11): set the window icon from the embedded 128px
            // master so panels reading the window pixmap show Relay's
            // icon. Wayland ignores this — the .desktop integration in
            // run() covers it. macOS/Windows bundles carry the icon
            // themselves; skip them. Best-effort: a missing window or
            // a failed set just leaves the default. (Compile-time
            // decode via include_image!: the runtime from_bytes needs
            // the image-png feature, which would pull the image crate
            // into the build for one icon.)
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                let icon = tauri::include_image!("icons/128x128.png");
                let _ = window.set_icon(icon);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_device_identity,
            scan_for_phones,
            connect_to_phone,
            list_known_hubs,
            forget_known_hub,
            note_hub_tunnel_ip,
            disconnect,
            forget_phone,
            get_connection_status,
            start_sync,
            request_messages,
            request_contacts,
            request_avatar,
            request_sticker_pack_file,
            send_message,
            schedule_message,
            cancel_scheduled,
            cancel_scheduled_by_id,
            request_attachment,
            upload_attachment_start,
            upload_attachment_chunk,
            // Live audio calling: the Wi-Fi dial path (the phone
            // places the call; `dial_result` / `call_state` answer)
            // and the Wi-Fi hangup path (the phone ends the call;
            // `end_call_result` / `call_state` answer).
            dial_request,
            end_call_request,
            mark_read,
            mark_all_read,
            send_read_receipt,
            send_group_read_receipt,
            send_typing,
            send_presence,
            conversation_action,
            set_category_muted,
            set_maps_provider,
            // Round 62: per-chat accent write-back.
            set_chat_color,
            // Round 72: background sync write-back.
            set_chat_background,
            // Round 71, group UI: group rename.
            rename_conversation,
            // Round 42: E2E safety-number verification + re-probe.
            set_e2e_verified,
            retry_e2e_probe,
            // GAP 12-desktop: Encryption-settings write-back.
            set_encryption_setting,
            // Round 73 follow-up: Display-settings write-back.
            set_display_setting,
            // Round 74: profile write-back.
            set_profile,
            set_reaction,
            edit_message,
            delete_message,
            set_pinned_message,
            create_conversation,
            set_contact_photo,
            // Round 36: notes (phase 2) — the client→server note
            // frames + the content-encryption commands.
            create_note,
            save_note_message,
            edit_note_message,
            rename_note,
            delete_note,
            delete_note_message,
            note_action,
            note_messages_request,
            notes_crypto::notes_encrypt,
            notes_crypto::notes_decrypt,
            notes_crypto::notes_decrypt_many,
            notes_crypto::notes_encrypt_bytes,
            notes_crypto::notes_decrypt_bytes,
            list_linked_devices,
            save_cached_file,
            signal_stickers::fetch_signal_sticker_blob,
            read_picked_photo,
            // Round 62, item 15 — dropped-file reads.
            read_dropped_file,
            // Composer paste — the clipboard read the DOM paste
            // event cannot serve on Linux/Wayland (see
            // `clipboard.rs`).
            clipboard::read_clipboard_paste,
            // Round 50, part 5 — desktop backups (`.smsbk` / `.notebk`).
            backup_write_file,
            backup_read_file,
            // Voice playback (native rodio player — see `audio.rs`).
            audio::audio_play,
            audio::audio_pause,
            audio::audio_resume,
            audio::audio_seek,
            audio::audio_stop,
            audio::audio_position,
            // Call ringtone (synthesized, no audio file — see `ringtone.rs`).
            ringtone::start_ringtone,
            ringtone::stop_ringtone,
            // Call audio devices (cpal enumeration — see `devices.rs`).
            devices::list_audio_devices,
            devices::resolve_audio_pick,
            // Call audio test (Settings → Advanced — the speaker
            // beep in `audio.rs`, the mic level meter in
            // `mic_test.rs`).
            audio::test_speaker,
            mic_test::start_mic_test,
            mic_test::stop_mic_test,
            // Voice-message recording (round 70 — the native mic
            // capture in `voice_capture.rs`). The webview's
            // getUserMedia cannot start the audio device on
            // Kristin's machine, so the composer records through
            // Rust instead; the getUserMedia path stays as the
            // fallback.
            voice_capture::start_voice_capture,
            voice_capture::stop_voice_capture,
            voice_capture::cancel_voice_capture,
            // Bluetooth HFP hands-free calling (Linux only — see
            // `hfp.rs`). The commands exist on every platform; on
            // macOS/Windows `hfp_status` reports unavailable and the
            // rest error plainly.
            hfp::hfp_status,
            hfp::hfp_answer,
            hfp::hfp_hangup,
            hfp::hfp_dial,
            hfp::hfp_set_muted,
            hfp::hfp_set_speaker_muted,
            hfp::hfp_set_audio_devices,
            // Runtime video playback (bundled ffmpeg sidecar — see
            // `media.rs`).
            media::probe_media,
            media::start_runtime,
            media::stop_runtime,
            media::extract_video_thumbnail,
            // Error log (local-only, permanent — see `diag.rs`).
            diag::log_diag,
            diag::set_diagnostics_enabled,
            diag::read_diagnostics,
            diag::clear_diagnostics,
            // Round 57 — opening mailto: links and .ics files in the
            // user's default apps from inside the AppImage (see
            // `external_open.rs`): the opener plugin's xdg-open call
            // inherits the AppImage environment, which breaks the
            // handler apps.
            external_open::open_external_url,
            external_open::open_external_path,
            // App-icon unread badge (see `badge.rs`).
            badge::set_badge_count,
            // Notification avatars — the notify-rust fallback (see
            // `notifications.rs`): avatar popups go through the
            // `image-path` hint, which GNOME renders where the
            // plugin's `app_icon` never did.
            notifications::show_notification_with_avatar,
            // Round 62, item 2 — dismiss a shown avatar popup when
            // the phone marks its conversation read (see
            // `notifications.rs`).
            notifications::close_notification
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
