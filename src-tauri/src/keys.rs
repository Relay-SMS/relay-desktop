//! Device identity: this computer's stable Ed25519 keypair, device id, and
//! display name, plus the pinned hub certificate fingerprints.
//!
//! Everything lives in the Tauri app data dir:
//!
//! - `identity.json` — device id (UUID) + display name
//! - `device_key.bin` — the 32-byte Ed25519 seed, file mode `0600` on Unix
//! - `hub_fingerprint_<hub-id>.bin` — the 32-byte SHA-256 of one hub's TLS
//!   certificate, pinned on first connect to that hub (TOFU). One file per
//!   hub: with two hubs on one network a single pin would deadlock pairing
//!   (the first hub's handshake pins its cert, the second hub then
//!   hard-fails TLS). The legacy single `hub_fingerprint.bin` (from
//!   before per-hub pins) is still the fallback when the hub id is
//!   unknown — an old phone whose mDNS record carries none.
//!
//! Self-contained Relay code: the only thing shared with the hub phone is
//! the wire protocol spec (ARCHITECTURE.md).

use std::fs;
use std::path::Path;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::sync::DeviceKind;

const IDENTITY_FILE: &str = "identity.json";
const KEY_FILE: &str = "device_key.bin";
/// The pre-multi-hub single pin file. No longer written for hubs with a
/// known id — kept as the fallback when the hub id is unknown.
const FINGERPRINT_FILE: &str = "hub_fingerprint.bin";
/// Per-hub pin files are `hub_fingerprint_<hub-id>.bin`.
const FINGERPRINT_PREFIX: &str = "hub_fingerprint_";
const FINGERPRINT_SUFFIX: &str = ".bin";

/// Pin file name for one hub. The id is a UUID from the phone, but it
/// arrives over mDNS / the invoke bridge, so it is sanitized for the
/// path (anything outside `[A-Za-z0-9_-]` becomes `_`) — a hostile id
/// must never escape the data dir (`..`, `/`, `\` all collapse). An
/// empty id (an old phone whose mDNS record carries none) falls back
/// to the legacy single file, the pre-multi-hub behavior: without an
/// id there is nothing to key the pin by.
fn fingerprint_file_name(hub_id: &str) -> String {
    if hub_id.is_empty() {
        return FINGERPRINT_FILE.to_string();
    }
    let safe: String = hub_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("{FINGERPRINT_PREFIX}{safe}{FINGERPRINT_SUFFIX}")
}

/// This computer's stable identity: id, display name, and Ed25519 keypair.
#[derive(Debug)]
pub struct DeviceIdentity {
    pub device_id: String,
    pub display_name: String,
    pub signing_key: SigningKey,
}

impl DeviceIdentity {
    /// Base64url (no padding) of the 32-byte Ed25519 public key, as it
    /// appears in the pairing URL.
    pub fn public_key_base64url(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.signing_key.verifying_key().to_bytes())
    }

    /// Sign bytes with the device key. Auth signs the RAW challenge bytes,
    /// not their base64 text (see `channel`).
    pub fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.signing_key.sign(message).to_bytes()
    }

    /// The `relay://pair?...` URL the frontend renders as a QR code for
    /// the hub phone to scan.
    pub fn pairing_url(&self) -> String {
        format!(
            "relay://pair?v=1&id={}&kind={}&name={}&key={}",
            self.device_id,
            DeviceKind::Desktop.as_str(),
            urlencoding::encode(&self.display_name),
            self.public_key_base64url(),
        )
    }
}

/// What `identity.json` holds (the key itself lives in its own file so it
/// can carry restrictive permissions).
#[derive(Debug, Serialize, Deserialize)]
struct StoredIdentity {
    device_id: String,
    display_name: String,
}

/// Load the device identity, generating and persisting a fresh one on
/// first run. Fails honestly (no silent regeneration) when the stored
/// identity is corrupt or half-written — regenerating would invalidate an
/// existing pairing.
pub fn load_or_create_identity(data_dir: &Path) -> Result<DeviceIdentity, String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    let identity_path = data_dir.join(IDENTITY_FILE);
    let key_path = data_dir.join(KEY_FILE);

    let stored: Option<StoredIdentity> = match fs::read_to_string(&identity_path) {
        Ok(text) => Some(
            serde_json::from_str(&text).map_err(|e| format!("identity file is corrupt: {e}"))?,
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("cannot read identity file: {e}")),
    };
    let seed: Option<[u8; 32]> = match fs::read(&key_path) {
        Ok(bytes) => {
            let seed: [u8; 32] = bytes
                .try_into()
                .map_err(|_| "device key file is corrupt (wrong length)".to_string())?;
            Some(seed)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("cannot read device key file: {e}")),
    };

    match (stored, seed) {
        (Some(identity), Some(seed)) => Ok(DeviceIdentity {
            device_id: identity.device_id,
            display_name: identity.display_name,
            signing_key: SigningKey::from_bytes(&seed),
        }),
        (None, None) => {
            // First run: generate a fresh identity and persist it.
            let mut seed = [0u8; 32];
            getrandom::fill(&mut seed).map_err(|e| format!("cannot generate device key: {e}"))?;
            let identity = StoredIdentity {
                device_id: Uuid::new_v4().to_string(),
                display_name: default_display_name(),
            };
            write_key_file(&key_path, &seed)?;
            let text = serde_json::to_string_pretty(&identity)
                .map_err(|e| format!("cannot encode identity: {e}"))?;
            fs::write(&identity_path, text)
                .map_err(|e| format!("cannot write identity file: {e}"))?;
            Ok(DeviceIdentity {
                device_id: identity.device_id,
                display_name: identity.display_name,
                signing_key: SigningKey::from_bytes(&seed),
            })
        }
        // Half-written state (e.g. a crash mid-create): refuse rather than
        // silently regenerating and invalidating a pairing.
        _ => Err(
            "device identity is incomplete (identity file and key file disagree); \
             delete both files in the app data dir to start over and re-pair"
                .to_string(),
        ),
    }
}

/// Display name for a fresh identity: the computer's hostname, with a
/// plain fallback when it cannot be read.
fn default_display_name() -> String {
    hostname::get()
        .ok()
        .and_then(|name| name.into_string().ok())
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "Relay Desktop".to_string())
}

/// Write the private key seed with mode `0600` on Unix. The mode only
/// applies at creation, so an existing file gets its permissions forced
/// too.
fn write_key_file(path: &Path, seed: &[u8; 32]) -> Result<(), String> {
    use std::io::Write;

    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|e| format!("cannot write device key file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    file.write_all(seed)
        .map_err(|e| format!("cannot write device key file: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("cannot write device key file: {e}"))?;
    Ok(())
}

/// Load the pinned certificate fingerprint (SHA-256) for one hub, if one
/// was pinned on an earlier connect to it. A missing or malformed file
/// means "nothing pinned for this hub yet" — another hub's pin never
/// applies here.
pub fn load_pinned_fingerprint(data_dir: &Path, hub_id: &str) -> Option<[u8; 32]> {
    let bytes = fs::read(data_dir.join(fingerprint_file_name(hub_id))).ok()?;
    bytes.try_into().ok()
}

/// Persist a newly pinned hub certificate fingerprint (TOFU) for one
/// hub. The fingerprint is a hash of a public certificate, so the file
/// needs no special permissions.
pub fn store_pinned_fingerprint(
    data_dir: &Path,
    hub_id: &str,
    fingerprint: &[u8; 32],
) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    fs::write(data_dir.join(fingerprint_file_name(hub_id)), fingerprint)
        .map_err(|e| format!("cannot store hub fingerprint: {e}"))?;
    Ok(())
}

/// Delete one hub's pinned fingerprint (forget-hub). A missing file is
/// already forgotten — not an error. Only that hub's pin goes; other
/// hubs' pins survive.
pub fn delete_pinned_fingerprint(data_dir: &Path, hub_id: &str) -> Result<(), String> {
    match fs::remove_file(data_dir.join(fingerprint_file_name(hub_id))) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("cannot delete hub fingerprint: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_url_shape() {
        let mut seed = [0u8; 32];
        seed[0] = 42;
        let identity = DeviceIdentity {
            device_id: "11111111-2222-3333-4444-555555555555".to_string(),
            display_name: "Kristin's laptop".to_string(),
            signing_key: SigningKey::from_bytes(&seed),
        };
        let url = identity.pairing_url();
        assert!(url.starts_with("relay://pair?v=1&id=11111111-2222-3333-4444-555555555555"));
        assert!(url.contains("&kind=desktop&"));
        // Display name is URL-encoded (apostrophe + space).
        assert!(url.contains("name=Kristin%27s%20laptop"));
        // Public key is base64url with no padding: 43 chars for 32 bytes.
        let key = url.rsplit("&key=").next().unwrap();
        assert_eq!(key.len(), 43);
        assert!(!key.contains(['+', '/', '=']));
    }

    #[test]
    fn identity_round_trip() {
        let dir = std::env::temp_dir().join(format!(
            "relay-identity-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let first = load_or_create_identity(&dir).unwrap();
        let second = load_or_create_identity(&dir).unwrap();
        assert_eq!(first.device_id, second.device_id);
        assert_eq!(first.display_name, second.display_name);
        assert_eq!(first.signing_key.to_bytes(), second.signing_key.to_bytes());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fingerprint_round_trip() {
        let dir = std::env::temp_dir().join(format!(
            "relay-fingerprint-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        assert_eq!(load_pinned_fingerprint(&dir, "hub-1"), None);
        let fingerprint = [7u8; 32];
        store_pinned_fingerprint(&dir, "hub-1", &fingerprint).unwrap();
        assert_eq!(load_pinned_fingerprint(&dir, "hub-1"), Some(fingerprint));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fingerprints_are_per_hub() {
        let dir = std::env::temp_dir().join(format!(
            "relay-fingerprint-per-hub-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        // Two hubs pin different certs; each hub reads back only its own,
        // and a third hub has nothing pinned — the single-pin deadlock
        // (hub A's pin refusing hub B) is gone.
        store_pinned_fingerprint(&dir, "hub-a", &[1u8; 32]).unwrap();
        store_pinned_fingerprint(&dir, "hub-b", &[2u8; 32]).unwrap();
        assert_eq!(load_pinned_fingerprint(&dir, "hub-a"), Some([1u8; 32]));
        assert_eq!(load_pinned_fingerprint(&dir, "hub-b"), Some([2u8; 32]));
        assert_eq!(load_pinned_fingerprint(&dir, "hub-c"), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fingerprint_delete_is_per_hub_and_idempotent() {
        let dir = std::env::temp_dir().join(format!(
            "relay-fingerprint-delete-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        store_pinned_fingerprint(&dir, "hub-a", &[1u8; 32]).unwrap();
        store_pinned_fingerprint(&dir, "hub-b", &[2u8; 32]).unwrap();
        delete_pinned_fingerprint(&dir, "hub-a").unwrap();
        assert_eq!(load_pinned_fingerprint(&dir, "hub-a"), None);
        // The other hub's pin survives.
        assert_eq!(load_pinned_fingerprint(&dir, "hub-b"), Some([2u8; 32]));
        // Deleting again (already forgotten) is not an error.
        delete_pinned_fingerprint(&dir, "hub-a").unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fingerprint_file_name_sanitizes_and_falls_back() {
        // A UUID passes through unchanged.
        assert_eq!(
            fingerprint_file_name("11111111-2222-3333-4444-555555555555"),
            "hub_fingerprint_11111111-2222-3333-4444-555555555555.bin"
        );
        // Path separators and dots collapse — a hostile id can never
        // escape the data dir.
        let hostile = fingerprint_file_name("../../etc/passwd");
        assert!(!hostile.contains('/'));
        assert!(!hostile.contains('\\'));
        assert!(!hostile.contains(".."));
        // An unknown hub id falls back to the legacy single file.
        assert_eq!(fingerprint_file_name(""), "hub_fingerprint.bin");
    }
}
