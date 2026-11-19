// Call audio devices — enumeration + lookup by name (no capture,
// no playback here; the speaker test in `audio.rs` and the mic
// test in `mic_test.rs` open the devices these helpers find).
//
// The frontend's mic/speaker pickers (the call popup's gear, the
// Settings → Advanced audio section) list the devices through the
// `list_audio_devices` command. On a PipeWire/PulseAudio system the
// list comes from `pactl` — the real input sources and output sinks
// — because the call itself routes via PipeWire, so the dropdown
// and the call share one namespace: what you pick is what the call
// uses, by node name. cpal (ALSA) enumeration is the fallback, for
// systems without `pactl` (macOS, Windows, bare ALSA): cpal's
// list is PCM names, which include virtual routing entries
// ("default", "pipewire", "pulse" — not microphones at all) and
// can MISS a real mic entirely (proven 2026-11-19: a WebMic HD Pro
// the call used fine never appeared in cpal's list, and the stored
// pick showed "not connected" while the mic worked).
//
// Device ids are PipeWire NODE NAMES on the pactl path (`alsa_input.…`
// / `alsa_output.…` — unique and stable per device) and cpal device
// names on the fallback path (cpal's `DeviceId` has no stable string
// form). The display name is the PipeWire Description
// ("WebMic HD Pro Analog Stereo") or the cpal name. A stored id
// whose device was unplugged is shown as "not connected" by the
// frontend rather than silently dropped — and a stored id from the
// OLD namespace (a cpal name from before the PipeWire enumeration)
// is migrated by `resolve_audio_pick`, which runs the same tiered
// matcher the call uses, so the pick survives instead of stranding
// as "not connected".
//
// Fail-soft by design: any enumeration error yields an empty list
// for that side, never an error — an empty list means "no devices
// found", and the pickers fall back to "System default". The
// lookups return `None` on the same failures — the callers turn
// that into a "that device isn't connected anymore" error. The
// lookups run on the calling thread (the audio thread / the
// mic-test thread), so no cpal type crosses a thread boundary and
// the audio thread ownership rules in `audio.rs` still hold.
//
// No network, no telemetry — local enumeration only.

use rodio::cpal::traits::{DeviceTrait, HostTrait};
use serde::Serialize;

#[cfg(target_os = "linux")]
use crate::aec::{
    current_defaults, parse_pactl_nodes, resolve_sink_node, resolve_source_node,
    run as run_command, AEC_SINK_NAME, AEC_SOURCE_NAME,
};

/// One input or output device. Serialized camelCase for the
/// frontend (`isDefault`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioDeviceInfo {
    /// The stable id: a PipeWire node name on the pactl path, the
    /// cpal device name on the fallback path.
    id: String,
    /// The display name: the PipeWire Description, or the cpal
    /// name on the fallback path.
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

/// Collect one side's cpal devices, skipping any device that won't
/// give its name. The OS default (by name) is flagged.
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
/// test (`audio.rs`) opens its stream on it (macOS/Windows; Linux
/// plays the beep through `pw-play` instead). `None` when no device
/// has that name (unplugged since the pick) or enumeration fails.
#[cfg(not(target_os = "linux"))]
pub(crate) fn find_output_device_by_name(name: &str) -> Option<rodio::cpal::Device> {
    rodio::cpal::default_host()
        .output_devices()
        .ok()?
        .find(|device| device.name().map(|n| n == name).unwrap_or(false))
}

/// Find an input device by name (the stored id) — the mic test
/// (`mic_test.rs`) opens its stream on it (macOS/Windows; Linux
/// meters through `pw-record` instead). `None` when no device has
/// that name (unplugged since the pick) or enumeration fails.
#[cfg(not(target_os = "linux"))]
pub(crate) fn find_input_device_by_name(name: &str) -> Option<rodio::cpal::Device> {
    rodio::cpal::default_host()
        .input_devices()
        .ok()?
        .find(|device| device.name().map(|n| n == name).unwrap_or(false))
}

/// A PipeWire node the dropdown may offer: never a `.monitor`
/// source (an output's loopback — it captures playback, not a mic;
/// see `aec.rs`) and never our own echo-cancel nodes (picking the
/// virtual source the call creates would route the call's mic to
/// itself).
#[cfg(target_os = "linux")]
fn is_offered_node(node: &str) -> bool {
    !node.ends_with(".monitor")
        && node != AEC_SOURCE_NAME
        && node != AEC_SINK_NAME
}

/// Map `pactl list` (node, description) pairs to dropdown entries,
/// dropping the nodes the dropdown must never offer. `default` is
/// the default node name for the side, if known.
#[cfg(target_os = "linux")]
fn pipewire_devices(
    nodes: Vec<(String, String)>,
    default: &Option<String>,
) -> Vec<AudioDeviceInfo> {
    nodes
        .into_iter()
        .filter(|(node, _)| is_offered_node(node))
        .map(|(node, description)| {
            let is_default = default.as_deref() == Some(node.as_str());
            AudioDeviceInfo {
                id: node,
                name: description,
                is_default,
            }
        })
        .collect()
}

/// Enumerate from PipeWire/PulseAudio via `pactl`. `None` when
/// `pactl` is missing or either list fails — the caller falls back
/// to cpal. The defaults come from `pactl info` and are best
/// effort: without them no device is flagged default, but the
/// lists still stand.
#[cfg(target_os = "linux")]
fn list_pipewire_devices() -> Option<AudioDevicesResponse> {
    let sources = run_command("pactl", &["list", "sources"]).ok()?;
    let sinks = run_command("pactl", &["list", "sinks"]).ok()?;
    let (default_sink, default_source) = current_defaults();
    Some(AudioDevicesResponse {
        inputs: pipewire_devices(
            parse_pactl_nodes(&sources, "Source #"),
            &default_source,
        ),
        outputs: pipewire_devices(
            parse_pactl_nodes(&sinks, "Sink #"),
            &default_sink,
        ),
    })
}

/// Enumerate the input and output audio devices: PipeWire first
/// (the call's own namespace), cpal when `pactl` is unavailable.
/// An empty list on either side means none were found (or
/// enumeration failed) — not an error.
#[tauri::command]
pub fn list_audio_devices() -> Result<AudioDevicesResponse, String> {
    #[cfg(target_os = "linux")]
    if let Some(devices) = list_pipewire_devices() {
        return Ok(devices);
    }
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

/// Resolve a stored pick from an older device namespace (a cpal
/// device name from before the PipeWire enumeration) to the
/// PipeWire node it means now — the same tiered matcher the call
/// uses, so a stored pick survives the enumeration change instead
/// of showing "not connected". `input` selects the mic side
/// (sources) or the speaker side (sinks). `None` when the pick
/// matches nothing (unplugged, renamed) or `pactl` is unavailable
/// — the frontend keeps the stored value, which still shows "not
/// connected", truthfully.
#[tauri::command]
pub fn resolve_audio_pick(name: String, input: bool) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        if input {
            resolve_source_node(&name)
        } else {
            resolve_sink_node(&name)
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        // macOS/Windows enumerate via cpal, so a stored pick is
        // already in the enumeration's namespace — a pick missing
        // from the list is genuinely gone, and there is nothing to
        // migrate it to.
        let _ = (name, input);
        None
    }
}

#[cfg(test)]
#[cfg(target_os = "linux")]
mod tests {
    use super::*;

    #[test]
    fn pipewire_list_drops_monitors_and_our_own_nodes() {
        let nodes = vec![
            (
                "alsa_output.usb-JIAYZMicro_WebMic_HD_Pro_iAP_Interface-00.analog-stereo.monitor"
                    .to_string(),
                "Monitor of WebMic HD Pro Analog Stereo".to_string(),
            ),
            (
                "alsa_input.usb-JIAYZMicro_WebMic_HD_Pro_iAP_Interface-00.analog-stereo"
                    .to_string(),
                "WebMic HD Pro Analog Stereo".to_string(),
            ),
            (
                AEC_SOURCE_NAME.to_string(),
                "Relay-Echo-Cancelled-Mic".to_string(),
            ),
            (
                "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback"
                    .to_string(),
                "USB Audio Device Mono".to_string(),
            ),
        ];
        let default = Some(
            "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback"
                .to_string(),
        );
        let devices = pipewire_devices(nodes, &default);
        assert_eq!(devices.len(), 2);
        assert_eq!(
            devices[0].id,
            "alsa_input.usb-JIAYZMicro_WebMic_HD_Pro_iAP_Interface-00.analog-stereo"
        );
        assert_eq!(devices[0].name, "WebMic HD Pro Analog Stereo");
        assert!(!devices[0].is_default);
        assert_eq!(devices[1].name, "USB Audio Device Mono");
        assert!(devices[1].is_default);
    }

    #[test]
    fn pactl_sink_blocks_parse_like_source_blocks() {
        let output = "Sink #0\n\
            \tState: RUNNING\n\
            \tName: alsa_output.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.analog-stereo\n\
            \tDescription: USB Audio Device Analog Stereo\n\
            \tDriver: PipeWire\n\
            \n\
            Sink #1\n\
            \tState: SUSPENDED\n\
            \tName: alsa_output.pci-0000_00_1f.3.analog-stereo\n\
            \tDescription: Built-in Audio Analog Stereo\n\
            \tDriver: PipeWire\n";
        assert_eq!(
            parse_pactl_nodes(output, "Sink #"),
            vec![
                (
                    "alsa_output.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.analog-stereo"
                        .to_string(),
                    "USB Audio Device Analog Stereo".to_string(),
                ),
                (
                    "alsa_output.pci-0000_00_1f.3.analog-stereo".to_string(),
                    "Built-in Audio Analog Stereo".to_string(),
                ),
            ]
        );
    }
}
