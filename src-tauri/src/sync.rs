//! Linked-device model (scaffold seam).
//!
//! A linked device is any device paired with the hub phone: a desktop
//! computer, another phone, or a tablet. Nothing in this module assumes a
//! particular device kind — pairing, sync, and the encrypted channel treat
//! every linked device the same way, and new kinds only ever extend
//! [`DeviceKind`]. The hub phone (the device with the SIM) is the source
//! of truth for messages, contacts, and delivery status; linked devices
//! hold a synced cache and send requests to the hub.
//!
//! Real sync lands in a later phase. For now this module defines the types
//! and a stub list call so the rest of the app can be built against the
//! device-agnostic shape from the start.

use serde::{Deserialize, Serialize};

/// What kind of device a linked device is. Deliberately not desktop-only:
/// a second phone or a tablet links the same way a computer does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceKind {
    Desktop,
    Phone,
    Tablet,
}

impl DeviceKind {
    /// Lowercase wire/pairing form ("desktop" | "phone" | "tablet"), as it
    /// appears in the `hello` message and the pairing URL.
    pub fn as_str(self) -> &'static str {
        match self {
            DeviceKind::Desktop => "desktop",
            DeviceKind::Phone => "phone",
            DeviceKind::Tablet => "tablet",
        }
    }
}

/// One device paired with the hub phone.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkedDevice {
    /// Stable per-device id, assigned at pairing time.
    pub device_id: String,
    pub kind: DeviceKind,
    /// Human-readable name shown in the linked-devices list
    /// ("Kristin's laptop", "Spare phone").
    pub display_name: String,
    /// Base64 public key exchanged at pairing time. The encrypted channel
    /// to the hub phone is keyed from this; no linked device ever talks to
    /// the hub unencrypted (see ARCHITECTURE.md).
    pub public_key: String,
    /// Unix seconds when the device was linked.
    pub linked_at_unix: i64,
    /// Unix seconds of the last successful sync, if any.
    pub last_seen_unix: Option<i64>,
}

/// List the devices currently linked to the hub phone.
///
/// Stub: the list lives in the local SQLite cache once sync lands (see
/// `db`). Until pairing is implemented this returns an empty list.
pub fn list_linked_devices() -> Vec<LinkedDevice> {
    Vec::new()
}
