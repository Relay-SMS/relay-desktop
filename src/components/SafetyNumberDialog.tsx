import { useEffect } from "react";
import { EncryptedLockIcon } from "./icons";

interface SafetyNumberDialogProps {
  /** The peer's display name (resolved locally — no name crosses the wire). */
  contactName: string;
  /**
   * The formatted safety number (12 groups of 5 digits), verbatim
   * from the phone — displayed exactly as stored, never derived or
   * reformatted here. Null when the peer has no number yet.
   */
  safetyNumber: string | null;
  /** Whether the user has manually verified this number. */
  verified: boolean;
  /** Toggle the verification (App owns the optimistic flip + the phone round-trip). */
  onToggleVerified: () => void;
  onClose: () => void;
}

/**
 * Round 42 — the safety-number view (Signal's desktop Verify Safety
 * Number dialog is the reference): the number in groups, the
 * verified state, and the mark-verified / clear-verification
 * action. Follows `Dialog.tsx` patterns (backdrop click + Escape
 * close, the shared `dialog-*` classes) but keeps its own actions:
 * the verify toggle does NOT close the dialog, so the user sees
 * the state flip. Verification is manual only — there is no server
 * to compare against, and checking over the message channel itself
 * would prove nothing — and it is OPTIONAL: messaging works
 * encrypted whether or not a peer is verified.
 */
export function SafetyNumberDialog({
  contactName,
  safetyNumber,
  verified,
  onToggleVerified,
  onClose,
}: SafetyNumberDialogProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dialog-card safety-number-card"
        role="dialog"
        aria-modal="true"
        aria-label="Verify safety number"
      >
        {/* Round 49 — the shared top-right X (`.dialog-close`, like
            New group / New message): the bottom Close button stays,
            this is the second way out. No closing animation here, so
            it calls `onClose` directly. */}
        <button
          type="button"
          className="dialog-close"
          onClick={onClose}
          aria-label="Close"
        >
          ×
        </button>
        <h2 className="dialog-title">Verify safety number</h2>
        <p className="dialog-body">
          This number identifies {contactName}&rsquo;s device. Compare it
          with them in person, on a call, or over another channel — if
          it matches, mark it verified.
        </p>
        {safetyNumber !== null ? (
          <div className="safety-number-display">{safetyNumber}</div>
        ) : (
          <div className="safety-number-missing">
            No safety number yet — it appears once encryption is set up
            with {contactName}.
          </div>
        )}
        {verified && (
          <div className="safety-number-verified">
            <EncryptedLockIcon size={13} />
            <span>Verified</span>
          </div>
        )}
        <div className="dialog-actions">
          <button
            type="button"
            className="dialog-button secondary"
            onClick={onClose}
          >
            Close
          </button>
          <button
            type="button"
            className="dialog-button primary"
            disabled={safetyNumber === null}
            onClick={onToggleVerified}
          >
            {verified ? "Clear verification" : "Mark as verified"}
          </button>
        </div>
      </div>
    </div>
  );
}
