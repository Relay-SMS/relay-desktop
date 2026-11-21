/**
 * Notes encryption, TypeScript side (round 36, §3.3): thin wrappers
 * around the Rust `notes_*` Tauri commands in
 * `src-tauri/src/notes_crypto.rs`. The key lives in Rust memory (OS
 * keychain, or a 0600 file on Linux) and is never exposed to the
 * frontend — these wrappers only ever see plaintext and ciphertext.
 *
 * Framing (shared with the phone, same byte layout even though the
 * keys differ per device): `[version:1][iv:12][ciphertext+tag]`,
 * base64 of the whole blob. The 29-byte overhead matters to the
 * downloader: an encrypted cache file is `sizeBytes + 29` bytes
 * (`NOTE_ENVELOPE_OVERHEAD_BYTES`).
 *
 * Outside the desktop app (plain browser / vite preview) there is no
 * Tauri bridge and every call rejects — the callers are all
 * desktop-only paths (the cache layer, the note thread), so a
 * rejection there is an honest failure, never a silent plaintext
 * fallback: content is never stored or rendered unencrypted.
 */
import { invoke } from "@tauri-apps/api/core";

/** Envelope overhead: 1 version byte + 12 IV bytes + 16 tag bytes. */
export const NOTE_ENVELOPE_OVERHEAD_BYTES = 29;

/** Standard base64 of bytes (the Rust side uses the STANDARD engine). */
export function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + CHUNK),
    );
  }
  return btoa(binary);
}

/** Bytes from standard base64. Throws on malformed input. */
export function base64Decode(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encrypt one plaintext string (a note title, preview, or body) —
 * returns the base64 envelope. The empty string encrypts to a
 * non-empty envelope (an empty body still decrypts back to "").
 */
export async function encryptNoteText(plaintext: string): Promise<string> {
  return invoke<string>("notes_encrypt", { plaintext });
}

/** Decrypt one base64 envelope back to its plaintext string. */
export async function decryptNoteText(ciphertext: string): Promise<string> {
  return invoke<string>("notes_decrypt", { ciphertext });
}

/**
 * Decrypt many envelopes in one call (list rendering) — the result
 * order matches the input order. An empty input returns [] without
 * touching the bridge.
 */
export async function decryptNoteTexts(
  ciphertexts: string[],
): Promise<string[]> {
  if (ciphertexts.length === 0) return [];
  return invoke<string[]>("notes_decrypt_many", { ciphertexts });
}

/**
 * Encrypt raw bytes (a note attachment file) — returns the base64
 * envelope. The caller writes the decoded envelope bytes to disk.
 */
export async function encryptNoteBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const envelope = await invoke<string>("notes_encrypt_bytes", {
    data: base64Encode(bytes),
  });
  return base64Decode(envelope);
}

/** Decrypt raw envelope bytes back to the plaintext file bytes. */
export async function decryptNoteBytes(
  envelopeBytes: Uint8Array,
): Promise<Uint8Array> {
  const plaintext = await invoke<string>("notes_decrypt_bytes", {
    data: base64Encode(envelopeBytes),
  });
  return base64Decode(plaintext);
}
