/**
 * node:test for the Vault PIN verifier (`src/lib/vaultPin.ts`):
 * the exact `vault_pin` wire contract — strict malformed-frame
 * rejection (never half-apply) and PBKDF2-HMAC-SHA512 verify
 * against a known vector. Run:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/vaultPin.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";

const {
  parseVaultPinSettings,
  vaultPinGateActive,
  vaultPinVerifierKey,
  verifyVaultPin,
} = await import("../src/lib/vaultPin.ts");

const salt = Buffer.from(Array.from({ length: 16 }, (_, i) => i));
const iterations = 210_000;
const hash = pbkdf2Sync("1234", salt, iterations, 32, "sha512");
const verifier = {
  algorithm: "PBKDF2-HMAC-SHA512",
  salt_base64: salt.toString("base64"),
  hash_base64: hash.toString("base64"),
  iterations,
};

describe("parseVaultPinSettings — exact vault_pin contract", () => {
  test("enabled with a valid verifier parses and gates", () => {
    const parsed = parseVaultPinSettings({
      vault_pin_enabled: true,
      vault_pin_verifier: verifier,
    });
    assert.equal(parsed?.enabled, true);
    assert.equal(parsed?.verifier?.iterations, iterations);
    assert.equal(vaultPinGateActive(parsed), true);
  });

  test("disabled with null verifier parses, no gate", () => {
    const parsed = parseVaultPinSettings({
      vault_pin_enabled: false,
      vault_pin_verifier: null,
    });
    assert.deepEqual(parsed, { enabled: false, verifier: null });
    assert.equal(vaultPinGateActive(parsed), false);
    assert.equal(vaultPinGateActive(null), false);
  });

  test("malformed frames drop whole (null), never half-apply", () => {
    const malformed: Record<string, unknown>[] = [
      // verifier present while disabled
      { vault_pin_enabled: false, vault_pin_verifier: verifier },
      // verifier absent/null while enabled
      { vault_pin_enabled: true, vault_pin_verifier: null },
      { vault_pin_enabled: true },
      { vault_pin_verifier: null },
      {},
      { vault_pin_enabled: "yes", vault_pin_verifier: null },
      // wrong algorithm
      {
        vault_pin_enabled: true,
        vault_pin_verifier: { ...verifier, algorithm: "PBKDF2-HMAC-SHA256" },
      },
      // salt/hash wrong byte lengths
      {
        vault_pin_enabled: true,
        vault_pin_verifier: {
          ...verifier,
          salt_base64: Buffer.alloc(8).toString("base64"),
        },
      },
      {
        vault_pin_enabled: true,
        vault_pin_verifier: {
          ...verifier,
          hash_base64: Buffer.alloc(16).toString("base64"),
        },
      },
      // not standard base64 (url-safe / hex)
      {
        vault_pin_enabled: true,
        vault_pin_verifier: { ...verifier, salt_base64: salt.toString("hex") },
      },
      // iterations out of range / non-integer
      {
        vault_pin_enabled: true,
        vault_pin_verifier: { ...verifier, iterations: 209_999 },
      },
      {
        vault_pin_enabled: true,
        vault_pin_verifier: { ...verifier, iterations: 4_000_001 },
      },
      {
        vault_pin_enabled: true,
        vault_pin_verifier: { ...verifier, iterations: 210_000.5 },
      },
    ];
    for (const frame of malformed) {
      assert.equal(parseVaultPinSettings(frame), null, JSON.stringify(frame));
    }
  });

  test("verifier key is stable for unchanged, differs on change", () => {
    const a = parseVaultPinSettings({
      vault_pin_enabled: true,
      vault_pin_verifier: verifier,
    });
    const b = parseVaultPinSettings({
      vault_pin_enabled: true,
      vault_pin_verifier: { ...verifier },
    });
    assert.equal(
      vaultPinVerifierKey(a?.verifier ?? null),
      vaultPinVerifierKey(b?.verifier ?? null),
    );
    const changed = parseVaultPinSettings({
      vault_pin_enabled: true,
      vault_pin_verifier: { ...verifier, iterations: iterations + 1 },
    });
    assert.notEqual(
      vaultPinVerifierKey(a?.verifier ?? null),
      vaultPinVerifierKey(changed?.verifier ?? null),
    );
  });
});

describe("verifyVaultPin", () => {
  test("correct PIN verifies, wrong PIN does not", async () => {
    const parsed = parseVaultPinSettings({
      vault_pin_enabled: true,
      vault_pin_verifier: verifier,
    });
    assert.ok(parsed?.verifier);
    assert.equal(await verifyVaultPin("1234", parsed.verifier), true);
    assert.equal(await verifyVaultPin("1235", parsed.verifier), false);
    assert.equal(await verifyVaultPin("", parsed.verifier), false);
  });
});
