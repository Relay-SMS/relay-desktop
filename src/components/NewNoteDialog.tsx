import { useEffect, useState } from "react";
import { useDialogExit } from "../lib/dialogExit";

/**
 * New Note popup (round 36): mirrors NewGroupDialog's shell but is
 * name-only — one name input, the explainer text, Create. No contact
 * search, no member list. The name is REQUIRED (a note with no title
 * has no identity in the list) — unlike a group, which may stay
 * unnamed.
 *
 * While the create is in flight the button shows "Creating…" and the
 * input is disabled; a failure — the phone unreachable, or the phone
 * refusing — shows the message here and the dialog stays open, so
 * the name survives a retry. On success the app closes the dialog
 * and opens the note.
 *
 * The explainer is the phone's `note_explainer` string, verbatim —
 * the backup it names lives on the phone (the desktop has no backup
 * UI; notes back up from the phone's Settings → Backups).
 *
 * Own dialog shell (not the shared Dialog): its confirm button always
 * closes, and this dialog must stay open on failure. Same classes
 * (`dialog-backdrop`, `dialog-card`, `dialog-actions`,
 * `dialog-button`), same Escape + backdrop-click close.
 */
export function NewNoteDialog({
  error,
  onCreate,
  onClose,
  closing: closingProp = false,
}: {
  /**
   * The phone's refusal for the in-flight create (from the app, via
   * the engine's `onNoteCreateFailed`) — shown here, and it ends the
   * creating state. Null when there is no refusal.
   */
  error: string | null;
  /**
   * Send the create to the phone. Resolves `{ok: true}` when the
   * frame left (the answer arrives later, via the callbacks) or
   * `{ok: false}` with a human message when it never left (offline).
   */
  onCreate: (
    title: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  onClose: () => void;
  /**
   * Parent-driven exit: the app sets this when the create succeeds,
   * so the dialog plays its exit animation before the app unmounts
   * it (a plain conditional unmount would vanish instantly).
   */
  closing?: boolean;
}) {
  const [noteName, setNoteName] = useState("");
  const [creating, setCreating] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  // Close requests play the exit animation first and only then call
  // `onClose` (the standard dialog exit pattern). The parent-driven
  // `closing` prop covers the success path, where the app unmounts
  // the dialog — either way the exit plays.
  const { closing: internalClosing, requestClose } = useDialogExit(onClose);
  const closing = internalClosing || closingProp;

  // Escape closes, like the shared Dialog.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [requestClose]);

  // A refusal from the phone ends the creating state — the dialog
  // stays open with the name intact, so the user can retry.
  useEffect(() => {
    if (error !== null) setCreating(false);
  }, [error]);

  const canCreate = noteName.trim() !== "" && !creating;
  const displayedError = error ?? localError;

  const handleCreate = async () => {
    if (!canCreate) return;
    setCreating(true);
    setLocalError(null);
    const result = await onCreate(noteName.trim());
    if (!result.ok) {
      // The frame never left (offline): show it here, stay open.
      setLocalError(result.message);
      setCreating(false);
    }
    // `{ok: true}` only says the frame left — the creating state ends
    // when the phone answers: success closes the dialog (the app
    // opens the note), a refusal arrives as the `error` prop.
  };

  return (
    <div
      className={`dialog-backdrop${closing ? " closing" : ""}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        className={`dialog-card new-note-card${closing ? " closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="New note"
      >
        <button
          type="button"
          className="dialog-close"
          onClick={requestClose}
          aria-label="Close"
        >
          ×
        </button>
        <h2 className="dialog-title">New note</h2>
        <input
          className="new-note-name-input"
          type="text"
          value={noteName}
          onChange={(e) => setNoteName(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleCreate();
          }}
          placeholder="Note name"
          aria-label="Note name"
          autoFocus
          disabled={creating}
        />
        <p className="new-note-explainer">
          Notes stay on this device and are never sent over the
          internet. They are encrypted, and they live in Relay — if
          you remove the app, your notes go with it. Back them up
          anytime from Settings → Backups.
        </p>
        {displayedError !== null && (
          <p className="new-note-error" role="alert">
            {displayedError}
          </p>
        )}
        <div className="dialog-actions">
          <button
            type="button"
            className="dialog-button secondary"
            disabled={creating}
            onClick={requestClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="dialog-button primary"
            disabled={!canCreate}
            onClick={() => void handleCreate()}
          >
            {creating ? "Creating…" : "Create"}
          </button>
        </div>
      </div>
    </div>
  );
}
