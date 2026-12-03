import { useEffect, useRef, useState } from "react";
import {
  verifyVaultPin,
  type VaultPinVerifier,
} from "../lib/vaultPin";

/**
 * The Vault PIN gate: shown instead of the Vault list while the
 * phone-synced verifier stands and this session has not unlocked
 * yet. The entered PIN is verified locally against the salted
 * verifier (`vaultPin.ts` — PBKDF2-HMAC-SHA512, Android's
 * `VaultPinManager` parameters); it is never stored or sent.
 *
 * Failed attempts back off exactly like the phone
 * (`AppLockManager.backoffMillis`): from the 5th failure, 5s /
 * 10s / 30s / 60s / 120s / 300s. The counter is in-memory — an app
 * restart resets it (the phone's is persisted; the desktop gate is
 * a UI gate over the same local cache either way).
 */
const LOCKOUT_THRESHOLD = 5;
const BACKOFF_STEPS_MS = [5_000, 10_000, 30_000, 60_000, 120_000, 300_000];

export function VaultPinGate({
  verifier,
  onUnlock,
  onCancel,
}: {
  verifier: VaultPinVerifier;
  onUnlock: () => void;
  onCancel: () => void;
}) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [failures, setFailures] = useState(0);
  const [lockedUntil, setLockedUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement>(null);

  const lockedOut = lockedUntil > now;
  const lockSeconds = Math.ceil((lockedUntil - now) / 1000);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!lockedOut) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [lockedOut]);

  const submit = async () => {
    if (checking || lockedOut || pin === "") return;
    setChecking(true);
    setError(null);
    let ok = false;
    try {
      ok = await verifyVaultPin(pin, verifier);
    } catch {
      ok = false;
    }
    setChecking(false);
    setPin("");
    if (ok) {
      setFailures(0);
      onUnlock();
      return;
    }
    const nextFailures = failures + 1;
    setFailures(nextFailures);
    if (nextFailures >= LOCKOUT_THRESHOLD) {
      const step = Math.min(
        nextFailures - LOCKOUT_THRESHOLD,
        BACKOFF_STEPS_MS.length - 1,
      );
      setLockedUntil(Date.now() + BACKOFF_STEPS_MS[step]);
      setNow(Date.now());
      setError("Too many attempts. Wait before trying again.");
    } else {
      setError("Incorrect PIN.");
    }
    inputRef.current?.focus();
  };

  return (
    <div className="vault-pin-gate">
      <div
        className="vault-pin-card"
        role="dialog"
        aria-modal="true"
        aria-label="Vault PIN"
      >
        <h2 className="vault-pin-title">Vault</h2>
        <p className="vault-pin-body">
          Enter your Vault PIN to open the Vault.
        </p>
        <input
          ref={inputRef}
          className="vault-pin-input"
          type="password"
          autoComplete="off"
          value={pin}
          disabled={checking || lockedOut}
          onChange={(e) => setPin(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
            if (e.key === "Escape") onCancel();
          }}
          aria-label="Vault PIN"
          placeholder="PIN"
        />
        {error !== null && (
          <p className="vault-pin-error" role="alert">
            {lockedOut
              ? `Too many attempts. Try again in ${lockSeconds}s.`
              : error}
          </p>
        )}
        <div className="vault-pin-actions">
          <button
            type="button"
            className="vault-pin-cancel"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="vault-pin-unlock"
            disabled={checking || lockedOut || pin === ""}
            onClick={() => void submit()}
          >
            {checking ? "Checking…" : "Unlock"}
          </button>
        </div>
      </div>
    </div>
  );
}
