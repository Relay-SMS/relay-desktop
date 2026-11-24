//! Backup envelope (round 50, part 5): the `.smsbk` / `.notebk` file
//! format, byte-identical to the phone's `BackupService` /
//! `NotesBackupService`, so a backup written on one device restores on
//! the other.
//!
//! ```text
//! "SMBK" (or "NTBK") || version(1) || salt(16) || iter(4 BE) || aeadBlob
//! ```
//!
//! `aeadBlob` is the phone's `AeadCipher` output layout:
//! `[version:1][iv:12][ciphertext+tag]` — AES-256-GCM, 128-bit tag,
//! one random 12-byte IV per encryption. The key is
//! PBKDF2-HMAC-SHA512(password, salt, iter, 32 bytes), and the whole
//! header (`magic || version || salt || iter`) is bound to the
//! ciphertext as AAD, so flipping any header byte fails decryption
//! (fail-closed).
//!
//! Password encoding: the passphrase's UTF-8 bytes, matching the
//! phone's documented contract (`PBEKeySpec` handles the char array
//! as UTF-8). ASCII passphrases are byte-identical under any
//! reading; a non-ASCII passphrase relies on the phone's UTF-8
//! claim holding on its `SecretKeyFactory`.
//!
//! This module is pure crypto + bytes: no Tauri, no filesystem, no
//! database. The Tauri commands (`backup_write_file` /
//! `backup_read_file` in `lib.rs`) own the file IO and call into
//! here. The unit tests embed golden vectors produced by Node's own
//! crypto (`tests/generate-backup-vectors.mjs`) — an implementation
//! independent of both the phone's Java crypto and this module — so
//! the cross-compat proof is three implementations agreeing on the
//! same bytes.

use std::num::NonZeroU32;
use std::time::Instant;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use ring::pbkdf2;

/// The `.smsbk` magic: an SMS/MMS backup.
pub const MAGIC_SMSBK: &[u8; 4] = b"SMBK";
/// The `.notebk` magic: a notes backup.
pub const MAGIC_NOTBK: &[u8; 4] = b"NTBK";
/// The only envelope version so far (both formats).
pub const VERSION: u8 = 1;

/// Salt length in bytes (16), both formats.
const SALT_LEN: usize = 16;
/// Iteration-count field length in bytes (4, big-endian).
const ITER_LEN: usize = 4;
/// Header length: 4 magic + 1 version + 16 salt + 4 iter.
const HEADER_LEN: usize = 4 + 1 + SALT_LEN + ITER_LEN;
/// AEAD blob overhead: 1 version byte + 12 IV bytes + 16 tag bytes.
const AEAD_OVERHEAD: usize = 29;

/// OWASP Mobile 2024 floor for PBKDF2-HMAC-SHA512 (same constant as
/// the phone's `PasswordKdf.MIN_ITERATIONS`).
pub const KDF_ITER_MIN: u32 = 210_000;
/// Calibration cap (same constant as `PasswordKdf.MAX_ITERATIONS`).
pub const KDF_ITER_MAX: u32 = 4_000_000;
/// Calibration target: ~300 ms of KDF work on this machine.
const TARGET_CALIBRATION_MS: u128 = 300;

/// Reader byte cap for `.smsbk` (50 MB — same as the phone).
pub const MAX_RESTORE_BYTES_SMSBK: usize = 50 * 1024 * 1024;
/// Reader byte cap for `.notebk` (100 MB — note backups carry photo
/// bytes inline as base64, so the cap is larger than `.smsbk`'s).
pub const MAX_RESTORE_BYTES_NOTBK: usize = 100 * 1024 * 1024;

/// The reader byte cap for a magic, or `None` for an unknown magic.
pub fn max_restore_bytes(magic: &[u8]) -> Option<usize> {
    if magic == MAGIC_SMSBK {
        Some(MAX_RESTORE_BYTES_SMSBK)
    } else if magic == MAGIC_NOTBK {
        Some(MAX_RESTORE_BYTES_NOTBK)
    } else {
        None
    }
}

/// Overwrite a derived key in place. A plain `fill(0)` can be elided
/// as a dead store, so the wipe goes through volatile writes — the
/// same intent as the phone's `ByteArray.wipe()`.
fn wipe_key(key: &mut [u8; 32]) {
    for byte in key.iter_mut() {
        // SAFETY: `byte` is a valid, aligned, live stack address.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
}

/// PBKDF2-HMAC-SHA512(password, salt, iterations) → 32 bytes.
/// Mirrors the phone's `PasswordKdf.derive` (same bounds: the salt
/// must be 16 bytes, iterations within `KDF_ITER_MIN..=KDF_ITER_MAX`).
fn derive_key(password: &str, salt: &[u8; SALT_LEN], iterations: u32) -> Result<[u8; 32], String> {
    let iterations = NonZeroU32::new(iterations)
        .filter(|i| i.get() >= KDF_ITER_MIN && i.get() <= KDF_ITER_MAX)
        .ok_or_else(|| {
            format!(
                "invalid KDF iteration count {iterations} (out of {KDF_ITER_MIN}..{KDF_ITER_MAX})"
            )
        })?;
    let mut key = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA512,
        iterations,
        salt,
        password.as_bytes(),
        &mut key,
    );
    Ok(key)
}

/// Calibrate the iteration count for ~300 ms of KDF work on this
/// machine, mirroring the phone's `PasswordKdf.calibrate` (start at
/// the floor, grow by x1.7 while under target, cap at the max). The
/// dummy password is 16 `x`s, like the phone's.
fn calibrate_iterations() -> u32 {
    let mut salt = [0u8; SALT_LEN];
    if getrandom::fill(&mut salt).is_err() {
        return KDF_ITER_MIN;
    }
    let mut iter = KDF_ITER_MIN;
    loop {
        let start = Instant::now();
        // A failed derive here can only mean the RNG salt above was
        // fine and the count is in range — unreachable in practice;
        // fall back to the floor rather than looping forever.
        if derive_key("xxxxxxxxxxxxxxxx", &salt, iter).is_err() {
            return KDF_ITER_MIN;
        }
        let elapsed = start.elapsed().as_millis();
        if elapsed >= TARGET_CALIBRATION_MS {
            break;
        }
        // x1.7 in integer math (matches the phone's `(iter * 1.7).toInt()`).
        iter = iter.saturating_mul(17) / 10;
        if iter >= KDF_ITER_MAX {
            iter = KDF_ITER_MAX;
            break;
        }
    }
    iter.clamp(KDF_ITER_MIN, KDF_ITER_MAX)
}

/// Encrypt `plaintext` into a full backup file for `magic` (random
/// salt, calibrated iterations, random IV). The password must be
/// non-empty — encryption is mandatory, like on the phone.
pub fn encrypt_backup(
    magic: &[u8; 4],
    plaintext: &[u8],
    password: &str,
) -> Result<Vec<u8>, String> {
    if password.is_empty() {
        return Err("password is required".to_string());
    }
    let mut salt = [0u8; SALT_LEN];
    getrandom::fill(&mut salt).map_err(|e| format!("cannot generate salt: {e}"))?;
    let iter = calibrate_iterations();
    let mut iv = [0u8; 12];
    getrandom::fill(&mut iv).map_err(|e| format!("cannot generate nonce: {e}"))?;
    encrypt_with_params(magic, plaintext, password, &salt, iter, &iv)
}

/// Deterministic encryption with fixed KDF + IV parameters — the
/// golden-vector tests pin exact bytes through this, and production
/// goes through [`encrypt_backup`].
fn encrypt_with_params(
    magic: &[u8; 4],
    plaintext: &[u8],
    password: &str,
    salt: &[u8; SALT_LEN],
    iter: u32,
    iv: &[u8; 12],
) -> Result<Vec<u8>, String> {
    let mut header = Vec::with_capacity(HEADER_LEN);
    header.extend_from_slice(magic);
    header.push(VERSION);
    header.extend_from_slice(salt);
    header.extend_from_slice(&iter.to_be_bytes());
    let mut key = derive_key(password, salt, iter)?;
    let blob: Result<Vec<u8>, String> = (|| {
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|e| format!("cannot create cipher: {e}"))?;
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(iv),
                Payload {
                    msg: plaintext,
                    aad: &header,
                },
            )
            .map_err(|e| format!("encrypt failed: {e}"))?;
        let mut blob = Vec::with_capacity(1 + iv.len() + ciphertext.len());
        blob.push(VERSION);
        blob.extend_from_slice(iv);
        blob.extend_from_slice(&ciphertext);
        Ok(blob)
    })();
    wipe_key(&mut key);
    let blob = blob?;
    header.extend_from_slice(&blob);
    Ok(header)
}

/// Decrypt a full backup file for `magic` back to its JSON plaintext.
/// Any failure — short input, bad magic, unknown version, out-of-range
/// iterations, wrong passphrase, tampered bytes — is an error; the
/// AEAD failures are deliberately undifferentiated ("decrypt failed"),
/// like the phone's, so a wrong passphrase and a corrupt file read the
/// same. Error strings mirror the phone's, so the frontend can map
/// them to the same Validation vs Storage split.
pub fn decrypt_backup(
    magic: &[u8; 4],
    bytes: &[u8],
    password: &str,
) -> Result<Vec<u8>, String> {
    if password.is_empty() {
        return Err("password is required".to_string());
    }
    if bytes.len() < HEADER_LEN {
        return Err("invalid backup: too short for header".to_string());
    }
    if &bytes[..4] != magic {
        let kind = if magic == MAGIC_NOTBK {
            "notes backup"
        } else {
            "backup"
        };
        return Err(format!("invalid magic — not a Relay {kind}"));
    }
    let version = bytes[4];
    if version != VERSION {
        return Err(format!(
            "unsupported version {version} (expected {VERSION})"
        ));
    }
    let mut salt = [0u8; SALT_LEN];
    salt.copy_from_slice(&bytes[5..5 + SALT_LEN]);
    let iter = u32::from_be_bytes(
        bytes[5 + SALT_LEN..HEADER_LEN]
            .try_into()
            .map_err(|_| "invalid backup: too short for header".to_string())?,
    );
    if iter < KDF_ITER_MIN || iter > KDF_ITER_MAX {
        return Err(format!(
            "invalid KDF iteration count {iter} (out of {KDF_ITER_MIN}..{KDF_ITER_MAX})"
        ));
    }
    let aad = &bytes[..HEADER_LEN];
    let blob = &bytes[HEADER_LEN..];
    if blob.len() < AEAD_OVERHEAD || blob[0] != VERSION {
        return Err("decrypt failed — wrong passphrase or corrupted file".to_string());
    }
    let mut key = derive_key(password, &salt, iter)?;
    let plain: Result<Vec<u8>, String> = (|| {
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|e| format!("cannot create cipher: {e}"))?;
        cipher
            .decrypt(
                Nonce::from_slice(&blob[1..13]),
                Payload {
                    msg: &blob[13..],
                    aad,
                },
            )
            .map_err(|_| "decrypt failed — wrong passphrase or corrupted file".to_string())
    })();
    wipe_key(&mut key);
    plain
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The golden-vector password (ASCII — see the module docs).
    const GOLDEN_PASSWORD: &str = "correct-horse-battery-staple";
    const GOLDEN_SALT: [u8; SALT_LEN] = [
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ];
    const GOLDEN_ITER: u32 = 210_000;
    const GOLDEN_IV: [u8; 12] = [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27];
    /// PBKDF2-HMAC-SHA512(golden password, golden salt, 210000) —
    /// Node and Python agree on these bytes.
    const GOLDEN_KEY_HEX: &str =
        "48f29739cdace0d205decfbe9b7c1763ccc5c41e6d2f134c1f77fd8b53ed1690";

    /// The golden `.smsbk` plaintext (a realistic mini-payload in the
    /// exact mobile schema — see `tests/generate-backup-vectors.mjs`).
    const GOLDEN_SMS_PLAINTEXT: &str = concat!(
        r#"{"header":{"createdAt":1795197000000,"app":"Relay","version":1,"sourceDeviceId":null},"#,
        r#""conversations":[{"id":7,"threadId":3,"addressesCsv":"+16108423232","displayName":"Marie","#,
        r#""lastMessageAt":1795197000000,"lastMessagePreview":"Hello","unreadCount":0,"pinned":false,"#,
        r#""archived":false,"muted":false,"inVault":false,"draft":null,"notificationChannelId":null,"#,
        r#""bubbleColorArgb":null,"avatarUri":null,"customName":null,"pinnedMessageId":null,"pinnedMessageAt":null}],"#,
        r#""messages":[{"id":42,"conversationId":7,"telephonyUri":null,"address":"+16108423232","body":"Hello","#,
        r#""type":0,"direction":0,"date":1795197000000,"dateSent":1795196999000,"read":false,"starred":false,"#,
        r#""status":4,"errorCode":null,"subId":null,"scheduledAt":null,"attachmentsCount":0,"replyToMessageId":null,"#,
        r#""mmsSystemId":null,"reactionEmoji":null,"sendAttempt":0,"hidden":false}]}"#,
    );

    /// The golden `.notebk` plaintext.
    const GOLDEN_NOTES_PLAINTEXT: &str = concat!(
        r#"{"header":{"createdAt":1795197000000,"app":"Relay","version":1},"#,
        r#""notes":[{"uuid":"123e4567-e89b-12d3-a456-426614174000","title":"Shopping","createdAt":1795196900000,"#,
        r#""updatedAt":1795197000000,"pinned":false,"archived":false,"bubbleColorArgb":null}],"#,
        r#""messages":[{"uuid":"123e4567-e89b-12d3-a456-426614174001","noteUuid":"123e4567-e89b-12d3-a456-426614174000","#,
        r#""body":"Milk, eggs","date":1795197000000}],"attachments":[]}"#,
    );

    /// The golden `.smsbk` file bytes, as written by Node's crypto
    /// (see `tests/generate-backup-vectors.mjs`).
    const GOLDEN_SMSBK_HEX: &str = concat!(
        "534d424b01000102030405060708090a0b0c0d0e0f00033450",
        "01101112131415161718191a1b",
        "df387fdad41c3e617f3875a1f563674e70bb7ea218042c82ef48c83b38f175829512ecf3da56fd5d226f955885e8588057e66f580ffb2ff96cf683489c5a974bd3c81efc1ed00566ddf7b58be0c1ef71337284996c5268b3cd732d208ecbaeb31ef4fb17d153ad4cf493a6c59691c61376de274d1a8cccd4b51b066f462b9614b7d1024e2d21872960800fc10886d0820f9c695bb2384c3db0ff9d4598d76f816935e1aba5a1c8839bfab8b9b903e3b65c3234a9324f7ab478035bcd39db32eedf068c31dc4058cba0e90cbe824799ada9994466a352fc0b77ce4adb826d0c21d8ff039ae2df9153cf7ae45ae149eef6175ab54b488e8dd9265e1b23fdbc10e93a6222311c854bd8b47cf57faabb759c4ec804401588ef6b9d5014a95510854e32dcaab7014df0068509656e6e73040ba3a84d22aa6118374c2069004a85f858a98e5b958705502b9b4aab38d68bedc42f64f97112db83050c41a44b23af6cab2b5a22959ce2dd6d9ca5394ecd17f4aa8f70ccb0adb0ce3176b4a7ea4bd99caecbe9cf87494edc4233a1930dc463fbe96ee88f88b8368a677d5dbec1ae3a7a6b6ad036aae1444b638e0ea290df18a644f9053342bd6b477be5c43c808d70e51c70a844fba79aacb92fcaa0a74d19b58395575b6ea66ef63ac7b5315b5f3640dcfce05c99b661bfdc8a626aaed3747af9f89cc3fc22e49071bd5c10be0a67ab7ba5ecc8bd5930307b6f4a7acdbe695c599dd0ce5d774613e83c1a07d2a27458c98592c3f281e1d8b153079f854f2f501449e03cf04c54055d0c44c63155985d9c715ce077dfaeffdd0dff538be331c59b17f9702c21dddce2197044bb45c1ec366d5ba622c1aa485afdc83079ceea19b611fb13e519cef7837183cda84e4b04a1de5bde9ed908d196e7461e25542989dba5587cac3de11717984d487a5d92cebb70105ebf0e6fd7a9e8a912e02950f8de5b958b0203eeec1814c575d2cd6eba2ace3188b9b5c298ed9529513e5b86c654e1689a44bf54bff2d46d65f07f10d3fcb9725ec48af7838605f31015f8a797a9ea707365e3691f1f9d1ef461a60267b0edcfddea2fe3cf1d7f280443a9e3c1c1290c2779813f456c9e0ef81f5e6905a7cb0ea59c238fdf9dc85034a9a79737be3e3064c7d441e104c57bc780c55e63507d3de4ff0b3c7af4b23215b1921e7d95854671cb51",
    );

    /// The golden `.notebk` file bytes, as written by Node's crypto.
    const GOLDEN_NOTBK_HEX: &str = concat!(
        "4e54424b01000102030405060708090a0b0c0d0e0f00033450",
        "01101112131415161718191a1b",
        "df387fdad41c3e617f3875a1f563674e70bb7ea218042c82ef48c83b38f175829512ecf3da56fd5d226f955885e8588057e66f580ffb2ff96cf683489c5ac64582c904fa18c66339f0e5f49bdccca9696725d9c7221b7ee5942a7620c481adea46a9f157de08c202e0d7f6d59a90db05338161184bd8a79cb5555c37082fd04ae7e719523822ad34718019c140c583d24bc13928f528453ea5ea8a10c89226dd387c9ffae4e69fc9ddd6adaeb427b5b8446f62e3733326f03b520c98489f3cf69e58db6a881d4dc1f6b850fdd74799a0ba895842b044eb482acd7bc5947e4966cda85bdac6dfbe50cc37ba39e640feb14c508348519da4d73e035272feb419e22c243a5001c652deb834f524fae92fc65d99555418c3eb3fd75715ba0a01c20637caa5e74d15b1559f1a38310f264157e6a85b66a5621f373577641609d9ae4ba1d34bcdde1f45689106fb3c92d9bed47526f6064f8cc05f5b1bdb1e35a435ea77063e95d2b5dd6094b9581b8335ef87963b8ef7f0b9c87f36bae1ea49ddcaf5888b84db5a4d85076ffd8f1f976bd5b123e4b59db430c0307646a6dea022515f79a085e0179aca66ca6d53f3c164c442f9",
    );

    /// Minimal hex decoder (no `hex` crate in the tree — test-only).
    fn hex_decode(hex: &str) -> Vec<u8> {
        assert_eq!(hex.len() % 2, 0, "odd-length hex");
        let nibble = |c: u8| -> u8 {
            match c {
                b'0'..=b'9' => c - b'0',
                b'a'..=b'f' => c - b'a' + 10,
                _ => panic!("bad hex digit {c}"),
            }
        };
        hex.as_bytes()
            .chunks_exact(2)
            .map(|pair| (nibble(pair[0]) << 4) | nibble(pair[1]))
            .collect()
    }

    #[test]
    fn kdf_matches_published_vector() {
        // PBKDF2-HMAC-SHA512("password", "salt", c=1, 64 bytes) — the
        // published vector; Node and Python agree on it too.
        let mut out = [0u8; 64];
        pbkdf2::derive(
            pbkdf2::PBKDF2_HMAC_SHA512,
            NonZeroU32::new(1).unwrap(),
            b"salt",
            b"password",
            &mut out,
        );
        assert_eq!(
            hex_decode(
                "867f70cf1ade02cff3752599a3a53dc4af34c7a669815ae5d513554e1c8cf252c02d470a285a0501bad999bfe943c08f050235d7d68b1da55e63f73b60a57fce"
            ),
            out
        );
    }

    #[test]
    fn kdf_derives_golden_key() {
        let key = derive_key(GOLDEN_PASSWORD, &GOLDEN_SALT, GOLDEN_ITER).unwrap();
        assert_eq!(hex_decode(GOLDEN_KEY_HEX), key);
    }

    #[test]
    fn kdf_rejects_out_of_range_iterations() {
        assert!(derive_key("pw", &GOLDEN_SALT, KDF_ITER_MIN - 1).is_err());
        assert!(derive_key("pw", &GOLDEN_SALT, KDF_ITER_MAX + 1).is_err());
        assert!(derive_key("pw", &GOLDEN_SALT, 0).is_err());
    }

    #[test]
    fn header_layout_is_mobile_shape() {
        let file = encrypt_backup(MAGIC_SMSBK, b"{}", "pw").unwrap();
        assert_eq!(&file[..4], b"SMBK");
        assert_eq!(file[4], VERSION);
        // Salt is random — only its length is pinned here; the
        // golden tests pin exact bytes.
        let iter = u32::from_be_bytes(file[21..25].try_into().unwrap());
        assert!((KDF_ITER_MIN..=KDF_ITER_MAX).contains(&iter));
        // AEAD blob: version byte, then the 12-byte IV.
        assert_eq!(file[HEADER_LEN], VERSION);
        assert_eq!(file.len(), HEADER_LEN + AEAD_OVERHEAD + 2);
    }

    #[test]
    fn golden_smsbk_decrypts() {
        let file = hex_decode(GOLDEN_SMSBK_HEX);
        let plain = decrypt_backup(MAGIC_SMSBK, &file, GOLDEN_PASSWORD).unwrap();
        assert_eq!(plain, GOLDEN_SMS_PLAINTEXT.as_bytes());
    }

    #[test]
    fn golden_notbk_decrypts() {
        let file = hex_decode(GOLDEN_NOTBK_HEX);
        let plain = decrypt_backup(MAGIC_NOTBK, &file, GOLDEN_PASSWORD).unwrap();
        assert_eq!(plain, GOLDEN_NOTES_PLAINTEXT.as_bytes());
    }

    #[test]
    fn golden_encrypt_matches_node_bytes() {
        // Encryption with the golden fixed params reproduces Node's
        // file byte-for-byte (both directions of the cross-check).
        let file = encrypt_with_params(
            MAGIC_SMSBK,
            GOLDEN_SMS_PLAINTEXT.as_bytes(),
            GOLDEN_PASSWORD,
            &GOLDEN_SALT,
            GOLDEN_ITER,
            &GOLDEN_IV,
        )
        .unwrap();
        assert_eq!(file, hex_decode(GOLDEN_SMSBK_HEX));
        let file = encrypt_with_params(
            MAGIC_NOTBK,
            GOLDEN_NOTES_PLAINTEXT.as_bytes(),
            GOLDEN_PASSWORD,
            &GOLDEN_SALT,
            GOLDEN_ITER,
            &GOLDEN_IV,
        )
        .unwrap();
        assert_eq!(file, hex_decode(GOLDEN_NOTBK_HEX));
    }

    #[test]
    fn round_trip_both_magics() {
        // Fixed params (no calibration — the production path with its
        // calibration is covered once by `header_layout_is_mobile_shape`;
        // calibrating here too would just burn seconds per run).
        for magic in [MAGIC_SMSBK, MAGIC_NOTBK] {
            let plaintext = b"round-trip payload with unicode: caf\xc3\xa9 \xf0\x9f\x91\x8d";
            let file = encrypt_with_params(
                magic,
                plaintext,
                "s3cret pass",
                &GOLDEN_SALT,
                GOLDEN_ITER,
                &GOLDEN_IV,
            )
            .unwrap();
            let back = decrypt_backup(magic, &file, "s3cret pass").unwrap();
            assert_eq!(back, plaintext);
            // A different IV gives different bytes that still decrypt.
            let mut other_iv = GOLDEN_IV;
            other_iv[0] ^= 1;
            let again = encrypt_with_params(
                magic,
                plaintext,
                "s3cret pass",
                &GOLDEN_SALT,
                GOLDEN_ITER,
                &other_iv,
            )
            .unwrap();
            assert_ne!(file, again);
            assert_eq!(decrypt_backup(magic, &again, "s3cret pass").unwrap(), plaintext);
        }
    }

    #[test]
    fn wrong_password_fails() {
        let file = hex_decode(GOLDEN_SMSBK_HEX);
        let err = decrypt_backup(MAGIC_SMSBK, &file, "wrong password").unwrap_err();
        assert!(err.contains("decrypt failed"), "{err}");
    }

    #[test]
    fn wrong_magic_fails() {
        let file = hex_decode(GOLDEN_SMSBK_HEX);
        let err = decrypt_backup(MAGIC_NOTBK, &file, GOLDEN_PASSWORD).unwrap_err();
        assert!(err.contains("invalid magic"), "{err}");
    }

    #[test]
    fn tampered_ciphertext_fails() {
        let mut file = hex_decode(GOLDEN_SMSBK_HEX);
        let last = file.len() - 1;
        file[last] ^= 1;
        let err = decrypt_backup(MAGIC_SMSBK, &file, GOLDEN_PASSWORD).unwrap_err();
        assert!(err.contains("decrypt failed"), "{err}");
    }

    #[test]
    fn tampered_header_fails() {
        // The header is AAD-bound: flipping a salt byte fails the
        // tag check (the KDF would derive a different key too, but
        // the AAD binding is what fails closed even if it did not).
        let mut file = hex_decode(GOLDEN_SMSBK_HEX);
        file[10] ^= 1;
        let err = decrypt_backup(MAGIC_SMSBK, &file, GOLDEN_PASSWORD).unwrap_err();
        assert!(err.contains("decrypt failed"), "{err}");
        // Flipping an iteration-count byte fails the same way.
        let mut file = hex_decode(GOLDEN_SMSBK_HEX);
        file[24] ^= 1;
        let err = decrypt_backup(MAGIC_SMSBK, &file, GOLDEN_PASSWORD).unwrap_err();
        assert!(err.contains("decrypt failed"), "{err}");
    }

    #[test]
    fn version_check_fails() {
        let mut file = hex_decode(GOLDEN_SMSBK_HEX);
        file[4] = 2;
        let err = decrypt_backup(MAGIC_SMSBK, &file, GOLDEN_PASSWORD).unwrap_err();
        assert!(err.contains("unsupported version"), "{err}");
        // The AEAD blob's own version byte fails as a decrypt error.
        let mut file = hex_decode(GOLDEN_SMSBK_HEX);
        file[HEADER_LEN] = 2;
        let err = decrypt_backup(MAGIC_SMSBK, &file, GOLDEN_PASSWORD).unwrap_err();
        assert!(err.contains("decrypt failed"), "{err}");
    }

    #[test]
    fn short_and_truncated_inputs_fail() {
        assert!(decrypt_backup(MAGIC_SMSBK, b"", GOLDEN_PASSWORD).is_err());
        assert!(decrypt_backup(MAGIC_SMSBK, b"SMBK", GOLDEN_PASSWORD).is_err());
        let file = hex_decode(GOLDEN_SMSBK_HEX);
        // Header only, no blob.
        assert!(
            decrypt_backup(MAGIC_SMSBK, &file[..HEADER_LEN], GOLDEN_PASSWORD).is_err()
        );
        // Blob cut mid-ciphertext.
        assert!(
            decrypt_backup(MAGIC_SMSBK, &file[..file.len() - 10], GOLDEN_PASSWORD).is_err()
        );
    }

    #[test]
    fn iteration_bounds_checked_on_read() {
        // A header claiming 1 iteration is rejected before any KDF work.
        let mut file = hex_decode(GOLDEN_SMSBK_HEX);
        file[21..25].copy_from_slice(&1u32.to_be_bytes());
        let err = decrypt_backup(MAGIC_SMSBK, &file, GOLDEN_PASSWORD).unwrap_err();
        assert!(err.contains("invalid KDF iteration count"), "{err}");
    }

    #[test]
    fn empty_password_rejected() {
        assert!(encrypt_backup(MAGIC_SMSBK, b"{}", "").is_err());
        let file = hex_decode(GOLDEN_SMSBK_HEX);
        assert!(decrypt_backup(MAGIC_SMSBK, &file, "").is_err());
    }

    #[test]
    fn caps_match_mobile() {
        assert_eq!(max_restore_bytes(MAGIC_SMSBK), Some(50 * 1024 * 1024));
        assert_eq!(max_restore_bytes(MAGIC_NOTBK), Some(100 * 1024 * 1024));
        assert_eq!(max_restore_bytes(b"XXXX"), None);
    }
}
