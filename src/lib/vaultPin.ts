/**
 * Vault PIN gate (desktop half). The phone owns the Vault PIN
 * (`VaultPinManager`): PBKDF2-HMAC-SHA512, 16-byte salt, 32-byte
 * derived key, calibrated iterations (floor 210,000). The phone
 * syncs a salted VERIFIER over the encrypted device link — never
 * the raw PIN — and the desktop verifies the entered PIN against
 * it locally with the same KDF. No write-back; the phone is the
 * sole source.
 *
 * Wire contract (exact): frame
 *   {"type":"vault_pin",
 *    "vault_pin_enabled": bool,
 *    "vault_pin_verifier": null | {
 *      "algorithm": "PBKDF2-HMAC-SHA512",
 *      "salt_base64": std b64, 16 bytes,
 *      "hash_base64": std b64, 32 bytes,
 *      "iterations": 210000..4000000 }}
 * sent after every snapshot and live on change/disable.
 *
 * Malformed = drop the frame, never half-apply: verifier present
 * while disabled, verifier absent/null while enabled, wrong
 * algorithm, salt/hash not 16/32 bytes of standard base64, or
 * iterations out of range all yield null and the caller keeps the
 * last-known state.
 */

export interface VaultPinVerifier {
  algorithm: "PBKDF2-HMAC-SHA512";
  saltBase64: string;
  hashBase64: string;
  iterations: number;
}

export interface VaultPinSettings {
  enabled: boolean;
  verifier: VaultPinVerifier | null;
}

/** Android `PasswordKdf` constants — the verifier must match. */
export const VAULT_PIN_SALT_BYTES = 16;
export const VAULT_PIN_HASH_BYTES = 32;
export const VAULT_PIN_MIN_ITERATIONS = 210_000;
export const VAULT_PIN_MAX_ITERATIONS = 4_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decode STANDARD base64 only (canonical, padded): anything else
 * (url-safe, unpadded, hex, whitespace) is malformed on this wire.
 */
export function decodeVerifierBytes(value: string): Uint8Array | null {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return null;
  }
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    // Canonical form only: re-encoding must reproduce the input
    // (rejects non-zero pad bits atob tolerates).
    let roundTrip = "";
    for (const byte of bytes) roundTrip += String.fromCharCode(byte);
    if (btoa(roundTrip) !== value) return null;
    return bytes;
  } catch {
    return null;
  }
}

/** Parse one verifier value, strictly per the wire contract. */
export function parseVaultPinVerifier(
  value: unknown,
): VaultPinVerifier | null {
  if (!isRecord(value)) return null;
  if (value["algorithm"] !== "PBKDF2-HMAC-SHA512") return null;
  const saltRaw = value["salt_base64"];
  const hashRaw = value["hash_base64"];
  const iterations = value["iterations"];
  if (typeof saltRaw !== "string" || typeof hashRaw !== "string") {
    return null;
  }
  const salt = decodeVerifierBytes(saltRaw);
  const hash = decodeVerifierBytes(hashRaw);
  if (salt === null || salt.length !== VAULT_PIN_SALT_BYTES) return null;
  if (hash === null || hash.length !== VAULT_PIN_HASH_BYTES) return null;
  if (
    typeof iterations !== "number" ||
    !Number.isInteger(iterations) ||
    iterations < VAULT_PIN_MIN_ITERATIONS ||
    iterations > VAULT_PIN_MAX_ITERATIONS
  ) {
    return null;
  }
  return {
    algorithm: "PBKDF2-HMAC-SHA512",
    saltBase64: saltRaw,
    hashBase64: hashRaw,
    iterations,
  };
}

/**
 * Parse a `vault_pin` frame payload, strictly: both keys present,
 * `vault_pin_enabled` a boolean, and the verifier null exactly
 * when disabled / a valid verifier exactly when enabled. Any
 * deviation is malformed and yields null — the caller drops the
 * frame and keeps the last-known state (never half-apply).
 */
export function parseVaultPinSettings(
  payload: Record<string, unknown>,
): VaultPinSettings | null {
  if (!("vault_pin_enabled" in payload)) return null;
  if (!("vault_pin_verifier" in payload)) return null;
  const enabled = payload["vault_pin_enabled"];
  if (typeof enabled !== "boolean") return null;
  const verifierRaw = payload["vault_pin_verifier"];
  if (!enabled) {
    // Verifier present while disabled is malformed.
    if (verifierRaw !== null) return null;
    return { enabled: false, verifier: null };
  }
  const verifier = parseVaultPinVerifier(verifierRaw);
  if (verifier === null) return null;
  return { enabled: true, verifier };
}

/** The gate stands only with enabled + a parseable verifier. */
export function vaultPinGateActive(
  settings: VaultPinSettings | null,
): boolean {
  return settings?.enabled === true && settings.verifier !== null;
}

/** Identity of a verifier, for lockout-reset keying. */
export function vaultPinVerifierKey(
  verifier: VaultPinVerifier | null,
): string {
  if (verifier === null) return "none";
  return `${verifier.saltBase64}.${verifier.hashBase64}.${verifier.iterations}`;
}

/**
 * Verify an entered PIN against the synced verifier:
 * PBKDF2-HMAC-SHA512 over the PIN's UTF-8 bytes via WebCrypto,
 * 32-byte output, constant-time compare.
 */
export async function verifyVaultPin(
  pin: string,
  verifier: VaultPinVerifier,
): Promise<boolean> {
  const salt = decodeVerifierBytes(verifier.saltBase64);
  const expected = decodeVerifierBytes(verifier.hashBase64);
  if (salt === null || expected === null) return false;
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pin),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        hash: "SHA-512",
        salt: salt as BufferSource,
        iterations: verifier.iterations,
      },
      keyMaterial,
      VAULT_PIN_HASH_BYTES * 8,
    ),
  );
  if (derived.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < derived.length; i++) diff |= derived[i] ^ expected[i];
  return diff === 0;
}
