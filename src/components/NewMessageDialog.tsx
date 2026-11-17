import { useEffect, useMemo, useState } from "react";
import type { ContactRow } from "../lib/contacts";
import { directNumberFor, filterContacts } from "../lib/contactSearch";
import { useDialogExit } from "../lib/dialogExit";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import type { AvatarSource } from "../lib/types";
import { Avatar } from "./Avatar";
import { PersonIcon } from "./icons";

/**
 * New Message popup: a search box over the synced directory, plus a
 * typed phone number for someone who isn't in contacts. Search
 * filters as you type (name, accent-insensitive, or digits of the
 * number); rows show avatar + name + number; Enter or a tap
 * selects. Selecting opens the 1:1 — an existing one opens at once,
 * otherwise the app creates it via `create_conversation` (the
 * phone's findOrCreate semantics mean no duplicate) and opens it
 * when the phone answers.
 *
 * While the create is in flight the picker is disabled and shows
 * "Opening…"; a failure — the phone unreachable, or the phone
 * refusing — shows the message here and the dialog stays open, so
 * the search survives a retry. On success the app closes the dialog
 * and opens the conversation.
 *
 * Own dialog shell (not the shared Dialog): like the group dialog,
 * it must stay open on failure. Same classes (`dialog-backdrop`,
 * `dialog-card`), same Escape + backdrop-click close, same entry
 * animation. No action row — selecting IS the action; the X,
 * Escape, and backdrop-click all close.
 */
export function NewMessageDialog({
  contacts,
  avatarFor,
  error,
  onSelect,
  onClose,
  closing: closingProp = false,
}: {
  /** Every directory row, sorted by display name (one per number). */
  contacts: ContactRow[];
  /** A contact photo for a number, when one is cached. */
  avatarFor: (address: string) => AvatarSource | null;
  /**
   * The phone's refusal for the in-flight create (from the app, via
   * the engine's `onConversationCreateFailed`) — shown here, and it
   * ends the opening state. Null when there is no refusal.
   */
  error: string | null;
  /**
   * Open the 1:1 for the address. Resolves `{ok: true, opened}` —
   * `opened` when an existing conversation opened at once (the
   * dialog is already closed), false when the create frame left
   * (the answer arrives later, via the callbacks) — or
   * `{ok: false}` with a human message when the frame never left
   * (offline).
   */
  onSelect: (
    address: string,
  ) => Promise<
    | { ok: true; opened: boolean }
    | { ok: false; message: string }
  >;
  onClose: () => void;
  /**
   * Parent-driven exit: the app sets this when the conversation
   * opens (existing 1:1, or the phone's create answer), so the
   * dialog plays its exit animation before the app unmounts it (a
   * plain conditional unmount would vanish instantly).
   */
  closing?: boolean;
}) {
  const [query, setQuery] = useState("");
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

  // A refusal from the phone ends the opening state — the dialog
  // stays open with the search intact, so the user can retry.
  useEffect(() => {
    if (error !== null) setCreating(false);
  }, [error]);

  const filtered = useMemo(
    () => filterContacts(contacts, query),
    [contacts, query],
  );
  // The typed number, when the query is one (and isn't a contact).
  const direct = useMemo(
    () => directNumberFor(query, contacts),
    [contacts, query],
  );

  const displayedError = error ?? localError;

  const handleSelect = async (address: string) => {
    if (creating) return;
    setCreating(true);
    setLocalError(null);
    const result = await onSelect(address);
    if (!result.ok) {
      // The frame never left (offline): show it here, stay open.
      setLocalError(result.message);
      setCreating(false);
    }
    // `{ok: true}` with `opened` means the app already closed this
    // dialog and opened the thread. Without `opened` the frame left
    // and the opening state ends when the phone answers: success
    // closes the dialog (the app opens the conversation), a refusal
    // arrives as the `error` prop.
  };

  // Enter selects the first match — the typed number first when
  // there is one, else the first contact row.
  const handleEnter = () => {
    if (creating) return;
    if (direct !== null) void handleSelect(direct);
    else if (filtered.length > 0)
      void handleSelect(filtered[0].number);
  };

  return (
    <div
      className={`dialog-backdrop${closing ? " closing" : ""}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        className={`dialog-card new-message-card${closing ? " closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="New message"
      >
        <button
          type="button"
          className="dialog-close"
          onClick={requestClose}
          aria-label="Close"
        >
          ×
        </button>
        <h2 className="dialog-title">New message</h2>
        <input
          className="new-message-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleEnter();
          }}
          placeholder="Search contacts or enter a number"
          aria-label="Search contacts or enter a number"
          autoFocus
          disabled={creating}
        />
        {displayedError !== null && (
          <p className="new-message-error" role="alert">
            {displayedError}
          </p>
        )}
        {creating && (
          <p className="new-message-status" role="status">
            Opening…
          </p>
        )}
        <div className="new-message-list" role="list" aria-label="Contacts">
          {contacts.length === 0 && direct === null ? (
            <p className="new-message-empty">
              No contacts synced yet — contacts sync from your phone.
            </p>
          ) : filtered.length === 0 && direct === null ? (
            <p className="new-message-empty">No contacts match your search.</p>
          ) : (
            <>
              {direct !== null && (
                <button
                  key={`direct:${direct}`}
                  type="button"
                  className="new-message-row"
                  disabled={creating}
                  onClick={() => void handleSelect(direct)}
                >
                  <Avatar
                    title={direct}
                    size={40}
                    glyph={<PersonIcon size={20} />}
                  />
                  <span className="new-message-row-text">
                    <span className="new-message-row-name">{direct}</span>
                    <span className="new-message-row-number">
                      Not in your contacts
                    </span>
                  </span>
                </button>
              )}
              {filtered.map((contact) => {
                const photo = avatarFor(contact.number);
                // An unnamed contact's row is the formatted number
                // alone (no second line — it would repeat the name);
                // a named contact keeps name + formatted number.
                const formattedNumber = formatPhoneNumberForDisplay(
                  contact.number,
                );
                return (
                  <button
                    key={contact.number}
                    type="button"
                    className="new-message-row"
                    disabled={creating}
                    onClick={() => void handleSelect(contact.number)}
                  >
                    <Avatar
                      title={contact.displayName || contact.number}
                      size={40}
                      photoSrc={photo?.src ?? null}
                      photoPath={photo?.path ?? null}
                      photoVersion={photo?.version ?? null}
                    />
                    <span className="new-message-row-text">
                      <span className="new-message-row-name">
                        {contact.displayName || formattedNumber}
                      </span>
                      {contact.displayName !== "" && (
                        <span className="new-message-row-number">
                          {formattedNumber}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
