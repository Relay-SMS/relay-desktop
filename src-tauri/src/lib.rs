mod db;
mod license;
mod sync;

use sync::LinkedDevice;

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

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_sql::Builder::new()
                .add_migrations("sqlite:relay.db", db::migrations())
                .build(),
        )
        .invoke_handler(tauri::generate_handler![list_linked_devices])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
