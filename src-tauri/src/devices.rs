// Call audio devices — enumeration + lookup by name (no capture,
// no playback here; the speaker test in `audio.rs` and the mic
// test in `mic_test.rs` open the devices these helpers find).
//
// The frontend's mic/speaker pickers (the call popup's gear, the
// Settings → Advanced audio section) list the OS devices through
// the `list_audio_devices` command. Enumeration goes through cpal,
// re-exported by rodio (`rodio::cpal`) — no new dependency, no
// Cargo.toml change — the same audio stack the voice player already
// uses.
//
// Device ids are device NAMES: cpal's `DeviceId` has no stable
// string form, and names are unique per host in practice. A stored
// id whose device was unplugged is shown as "not connected" by the
// frontend rather than silently dropped.
//
// Fail-soft by design: any enumeration error (no audio host, a
// device that won't give its name) yields an empty list for that
// side, never an error — an empty list means "no devices found",
// and the pickers fall back to "System default". The lookup
// helpers return `None` on the same failures — the callers turn
// that into a "that device isn't connected anymore" error. The
// lookups run on the calling thread (the audio thread / the
// mic-test thread), so no cpal type crosses a thread boundary and
// the audio thread ownership rules in `audio.rs` still hold.
//
// No network, no telemetry — local enumeration only.

use rodio::cpal::traits::{DeviceTrait, HostTrait};
use serde::Serialize;

/// One input or output device. Serialized camelCase for the
/// frontend (`isDefault`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioDeviceInfo {
    /// The device name (see the header note — the stable id).
    id: String,
    name: String,
    is_default: bool,
}

/// The `list_audio_devices` response: inputs (microphones) and
/// outputs (speakers) separately.
#[derive(Debug, Serialize)]
pub struct AudioDevicesResponse {
    inputs: Vec<AudioDeviceInfo>,
    outputs: Vec<AudioDeviceInfo>,
}

/// Collect one side's devices, skipping any device that won't give
/// its name. The OS default (by name) is flagged.
fn collect_devices(
    devices: impl Iterator<Item = rodio::cpal::Device>,
    default_name: &Option<String>,
) -> Vec<AudioDeviceInfo> {
    devices
        .filter_map(|device| {
            let name = device.name().ok()?;
            let is_default = default_name.as_deref() == Some(name.as_str());
            Some(AudioDeviceInfo {
                id: name.clone(),
                name,
                is_default,
            })
        })
        .collect()
}

/// Find an output device by name (the stored id) — the speaker
/// test (`audio.rs`) opens its stream on it. `None` when no device
/// has that name (unplugged since the pick) or enumeration fails.
pub(crate) fn find_output_device_by_name(name: &str) -> Option<rodio::cpal::Device> {
    rodio::cpal::default_host()
        .output_devices()
        .ok()?
        .find(|device| device.name().map(|n| n == name).unwrap_or(false))
}

/// Find an input device by name (the stored id) — the mic test
/// (`mic_test.rs`) opens its stream on it. `None` when no device
/// has that name (unplugged since the pick) or enumeration fails.
pub(crate) fn find_input_device_by_name(name: &str) -> Option<rodio::cpal::Device> {
    rodio::cpal::default_host()
        .input_devices()
        .ok()?
        .find(|device| device.name().map(|n| n == name).unwrap_or(false))
}

/// Enumerate the input and output audio devices. An empty list on
/// either side means none were found (or enumeration failed) — not
/// an error.
#[tauri::command]
pub fn list_audio_devices() -> Result<AudioDevicesResponse, String> {
    let host = rodio::cpal::default_host();
    let default_input = host.default_input_device().and_then(|d| d.name().ok());
    let default_output = host.default_output_device().and_then(|d| d.name().ok());
    let inputs = host
        .input_devices()
        .map(|devices| collect_devices(devices, &default_input))
        .unwrap_or_default();
    let outputs = host
        .output_devices()
        .map(|devices| collect_devices(devices, &default_output))
        .unwrap_or_default();
    Ok(AudioDevicesResponse { inputs, outputs })
}
