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
            list_linked_devices
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
