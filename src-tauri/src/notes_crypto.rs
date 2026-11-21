//! Notes content encryption (round 36, §3.3): AES-256-GCM for note
//! titles, previews, bodies, and attachment files at rest on the
//! desktop. The phone encrypts its own copies with its own key — the
//! two devices share the BYTE FORMAT, not the key (content crosses
//! the device link as plaintext inside the existing TLS session, the
//! same rule as messages today).
//!
//! Envelope, identical to the phone's `AeadCipher` output:
//! `[version:1][iv:12][ciphertext+tag]` — version `0x01`, a random
//! 12-byte IV per encryption, a 128-bit tag. Base64 (STANDARD) on
//! the Tauri bridge; raw bytes on disk for attachment files.
//!
//! Key storage: the OS keychain where it links (`keyring` crate —
//! Keychain on macOS, Credential Manager on Windows; service
//! `com.relay.desktop`, account `notes-key`, value = base64 of the
//! random 32-byte key generated on first use), with a `0600` file
//! fallback `notes_key.bin` in the app data dir — the exact
//! precedent of `device_key.bin` (`keys.rs`). Linux uses the file
//! fallback ONLY: `keyring` on Linux needs `libsecret` at build
//! time and the desktop CI image has no `libsecret-1-dev` (see
//! `.github/workflows/desktop.yml`), so the keyring backend is
//! cfg-gated out on Linux until CI gains it. Same protection level
//! as the device identity key today.
//!
//! The key is held in Rust memory after first load (a process-wide
//! cache) and never exposed to the frontend as a value — the
//! commands only ever see plaintext and ciphertext. A lost or
//! corrupt key means the stored notes are unrecoverable (the TS
//! layer degrades those rows to an unreadable placeholder, never a
//! crash); the next sync re-encrypts the live values under the new
//! key.

use std::fs;
use std::path::Path;
use std::sync::Mutex;

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use tauri::Manager;

/// Envelope version byte (v1 — the only version so far).
const ENVELOPE_VERSION: u8 = 1;
/// 1 version byte + 12 IV bytes + 16 tag bytes.
const ENVELOPE_OVERHEAD: usize = 29;

/// The OS-keychain service + account for the notes key.
const KEYRING_SERVICE: &str = "com.relay.desktop";
const KEYRING_ACCOUNT: &str = "notes-key";
/// The fallback key file in the app data dir (0600 on Unix).
const KEY_FILE: &str = "notes_key.bin";

/// The loaded key, cached for the process lifetime. `None` until the
/// first command loads (or generates) it.
static CACHED_KEY: Mutex<Option<[u8; 32]>> = Mutex::new(None);

/// Load the notes key (generating + persisting it on first use),
/// cached after the first load. Keychain first where it links, then
/// the file fallback; a fresh key is stored in the keychain when it
/// accepts it, else in the file.
fn load_or_create_notes_key(data_dir: &Path) -> Result<[u8; 32], String> {
    if let Ok(guard) = CACHED_KEY.lock() {
        if let Some(key) = *guard {
            return Ok(key);
        }
    }
    let key = load_or_create_notes_key_inner(data_dir)?;
    if let Ok(mut guard) = CACHED_KEY.lock() {
        *guard = Some(key);
    }
    Ok(key)
}

fn load_or_create_notes_key_inner(data_dir: &Path) -> Result<[u8; 32], String> {
    #[cfg(not(target_os = "linux"))]
    if let Some(key) = keychain_load() {
        return Ok(key);
    }
    if let Some(key) = file_load(data_dir)? {
        return Ok(key);
    }
    // First use: generate a fresh key and persist it.
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|e| format!("cannot generate notes key: {e}"))?;
    #[cfg(not(target_os = "linux"))]
    if keychain_store(&key).is_ok() {
        return Ok(key);
    }
    file_store(data_dir, &key)?;
    Ok(key)
}

/// Read the key from the OS keychain. `None` covers both "no entry"
/// and "keychain unavailable" — the caller falls through to the file.
#[cfg(not(target_os = "linux"))]
fn keychain_load() -> Option<[u8; 32]> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).ok()?;
    let stored = entry.get_password().ok()?;
    let bytes = STANDARD.decode(stored.trim()).ok()?;
    bytes.try_into().ok()
}

/// Store the key in the OS keychain (base64 of the 32 raw bytes).
#[cfg(not(target_os = "linux"))]
fn keychain_store(key: &[u8; 32]) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .map_err(|e| format!("cannot open keychain entry: {e}"))?;
    entry
        .set_password(&STANDARD.encode(key))
        .map_err(|e| format!("cannot store notes key in keychain: {e}"))
}

/// Read the key from the fallback file. `None` when the file is
/// absent; an error when it exists but is unreadable or corrupt (a
/// half-written key must never silently regenerate — that would
/// orphan every stored note).
fn file_load(data_dir: &Path) -> Result<Option<[u8; 32]>, String> {
    match fs::read(data_dir.join(KEY_FILE)) {
        Ok(bytes) => {
            let key: [u8; 32] = bytes
                .try_into()
                .map_err(|_| "notes key file is corrupt (wrong length)".to_string())?;
            Ok(Some(key))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("cannot read notes key file: {e}")),
    }
}

/// Write the key to the fallback file with mode `0600` on Unix
/// (same discipline as `device_key.bin` in `keys.rs`).
fn file_store(data_dir: &Path, key: &[u8; 32]) -> Result<(), String> {
    use std::io::Write;

    fs::create_dir_all(data_dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    let path = data_dir.join(KEY_FILE);
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|e| format!("cannot write notes key file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    file.write_all(key)
        .map_err(|e| format!("cannot write notes key file: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("cannot write notes key file: {e}"))?;
    Ok(())
}

/// Encrypt bytes under `key`: `[version][iv][ciphertext+tag]`, one
/// random IV per encryption.
fn encrypt_envelope(key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("cannot create cipher: {e}"))?;
    let mut iv = [0u8; 12];
    getrandom::fill(&mut iv).map_err(|e| format!("cannot generate nonce: {e}"))?;
    let nonce = Nonce::from_slice(&iv);
    let ciphertext = cipher
        .encrypt(nonce, plaintext)
        .map_err(|e| format!("cannot encrypt: {e}"))?;
    let mut out = Vec::with_capacity(ENVELOPE_OVERHEAD + plaintext.len());
    out.push(ENVELOPE_VERSION);
    out.extend_from_slice(&iv);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Decrypt an envelope back to its plaintext bytes. Any failure —
/// short input, unknown version, bad tag — is one undifferentiated
/// error (no oracle for which check failed).
fn decrypt_envelope(key: &[u8; 32], envelope: &[u8]) -> Result<Vec<u8>, String> {
    if envelope.len() < ENVELOPE_OVERHEAD || envelope[0] != ENVELOPE_VERSION {
        return Err("cannot decrypt: invalid envelope".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("cannot create cipher: {e}"))?;
    let nonce = Nonce::from_slice(&envelope[1..13]);
    cipher
        .decrypt(nonce, &envelope[13..])
        .map_err(|_| "cannot decrypt: authentication failed".to_string())
}

/// Decrypt a cached note-attachment file's envelope bytes (the
/// save-as path in `lib.rs` — the exported copy is plaintext). Not a
/// Tauri command: the caller already holds the bytes and the data dir.
pub fn decrypt_cached_file(data_dir: &Path, envelope: &[u8]) -> Result<Vec<u8>, String> {
    let key = load_or_create_notes_key(data_dir)?;
    decrypt_envelope(&key, envelope)
}

fn data_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("cannot find app data dir: {e}"))
}

/// Encrypt one plaintext string (a note title, preview, or body) —
/// returns the base64 envelope.
#[tauri::command]
pub fn notes_encrypt(app: tauri::AppHandle, plaintext: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let key = load_or_create_notes_key(&dir)?;
    Ok(STANDARD.encode(encrypt_envelope(&key, plaintext.as_bytes())?))
}

/// Decrypt one base64 envelope back to its plaintext string.
#[tauri::command]
pub fn notes_decrypt(app: tauri::AppHandle, ciphertext: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let key = load_or_create_notes_key(&dir)?;
    let envelope = STANDARD
        .decode(ciphertext.trim())
        .map_err(|_| "cannot decrypt: invalid base64".to_string())?;
    let plaintext = decrypt_envelope(&key, &envelope)?;
    String::from_utf8(plaintext).map_err(|_| "cannot decrypt: invalid UTF-8".to_string())
}

/// Decrypt many envelopes in one call (list rendering) — the result
/// order matches the input order. One bad envelope fails the whole
/// batch (the TS layer retries per item then, so one bad row does
/// not take the readable rows down with it).
#[tauri::command]
pub fn notes_decrypt_many(
    app: tauri::AppHandle,
    ciphertexts: Vec<String>,
) -> Result<Vec<String>, String> {
    let dir = data_dir(&app)?;
    let key = load_or_create_notes_key(&dir)?;
    let mut out = Vec::with_capacity(ciphertexts.len());
    for ciphertext in &ciphertexts {
        let envelope = STANDARD
            .decode(ciphertext.trim())
            .map_err(|_| "cannot decrypt: invalid base64".to_string())?;
        let plaintext = decrypt_envelope(&key, &envelope)?;
        out.push(
            String::from_utf8(plaintext)
                .map_err(|_| "cannot decrypt: invalid UTF-8".to_string())?,
        );
    }
    Ok(out)
}

/// Encrypt raw bytes (a note attachment file) — base64 in, base64
/// envelope out. The caller writes the decoded envelope bytes to
/// disk.
#[tauri::command]
pub fn notes_encrypt_bytes(app: tauri::AppHandle, data: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let key = load_or_create_notes_key(&dir)?;
    let plaintext = STANDARD
        .decode(data.trim())
        .map_err(|_| "cannot encrypt: invalid base64".to_string())?;
    Ok(STANDARD.encode(encrypt_envelope(&key, &plaintext)?))
}

/// Decrypt raw envelope bytes (a cached note attachment file) —
/// base64 envelope in, base64 plaintext out.
#[tauri::command]
pub fn notes_decrypt_bytes(app: tauri::AppHandle, data: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let key = load_or_create_notes_key(&dir)?;
    let envelope = STANDARD
        .decode(data.trim())
        .map_err(|_| "cannot decrypt: invalid base64".to_string())?;
    Ok(STANDARD.encode(decrypt_envelope(&key, &envelope)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "relay-notes-crypto-test-{name}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn envelope_round_trip() {
        let key = [9u8; 32];
        let plaintext = b"Pack the boxes to put in the car!";
        let envelope = encrypt_envelope(&key, plaintext).unwrap();
        assert_eq!(envelope.len(), ENVELOPE_OVERHEAD + plaintext.len());
        assert_eq!(envelope[0], ENVELOPE_VERSION);
        assert_eq!(decrypt_envelope(&key, &envelope).unwrap(), plaintext);
        // Two encryptions of the same plaintext differ (random IV).
        let again = encrypt_envelope(&key, plaintext).unwrap();
        assert_ne!(envelope, again);
        assert_eq!(decrypt_envelope(&key, &again).unwrap(), plaintext);
    }

    #[test]
    fn envelope_rejects_tampering_and_wrong_key() {
        let key = [9u8; 32];
        let mut envelope = encrypt_envelope(&key, b"secret").unwrap();
        // Flip a ciphertext byte — the tag check fails.
        let last = envelope.len() - 1;
        envelope[last] ^= 1;
        assert!(decrypt_envelope(&key, &envelope).is_err());
        // A different key fails too.
        let envelope = encrypt_envelope(&key, b"secret").unwrap();
        assert!(decrypt_envelope(&[8u8; 32], &envelope).is_err());
        // A bad version byte fails.
        let mut bad_version = envelope.clone();
        bad_version[0] = 2;
        assert!(decrypt_envelope(&key, &bad_version).is_err());
        // A truncated envelope fails.
        assert!(decrypt_envelope(&key, &envelope[..10]).is_err());
    }

    #[test]
    fn key_file_round_trip() {
        let dir = test_dir("key-file");
        // Absent at first, then stored + stable across loads.
        assert_eq!(file_load(&dir).unwrap(), None);
        let key = [3u8; 32];
        file_store(&dir, &key).unwrap();
        assert_eq!(file_load(&dir).unwrap(), Some(key));
        let _ = fs::remove_dir_all(&dir);
    }
}
