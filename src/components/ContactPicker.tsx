/**
 * Call contact picker: the New Message dialog's contact-picking UI
 * (same search, same rows, same dialog shell classes) for starting
 * a call. Search filters as you type (name, accent-insensitive, or
 * digits of the number); rows show avatar + name + number; Enter or
 * a tap picks. A typed number calls someone who isn't in contacts.
 *
 * Picking is instant — there is no create to wait for (the call
 * starts at once; the message button creates the thread later, only
 * if the user taps it). The picker plays its exit animation while
 * the outgoing popup appears.
 *
 * Motion: like every call popup it slides DOWN from the top on
 * open and back UP on close (300ms, `CALL_SLIDE_MS`) — NOT the
 * shared dialog's fade + zoom. The shell classes stay
 * (`dialog-backdrop` / `dialog-card new-message-card`, same layout
 * as New Message), and the `call-picker-*` classes override just
 * the animation in CallPopup.css (higher specificity, so the
 * shared dialog rules — and the other dialogs — are untouched).
 */
import { useEffect, useMemo, useState } from "react";
import { CALL_SLIDE_MS } from "../lib/calls";
import type { ContactRow } from "../lib/contacts";
import { directNumberFor, filterContacts } from "../lib/contactSearch";
import { useDialogExit } from "../lib/dialogExit";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import type { AvatarSource } from "../lib/types";
import { Avatar } from "./Avatar";
import "./CallPopup.css";

export function ContactPicker({
  contacts,
  avatarFor,
  onPick,
  onClose,
}: {
  /** Every directory row, sorted by display name (one per number). */
  contacts: ContactRow[];
  /** A contact photo for a number, when one is cached. */
  avatarFor: (address: string) => AvatarSource | null;
  /**
   * Start the outgoing call for the address. `displayName` is "" for
   * a typed number (not in contacts) — the caller falls back to the
   * formatted number. The picker closes itself (with its exit
   * animation) after this returns.
   */
  onPick: (address: string, displayName: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");

  // Close requests play the exit animation first and only then call
  // `onClose` (the standard dialog exit pattern, at the call slide
  // timing — the card slides up over 300ms, not the dialog's
  // 180ms fade).
  const { closing, requestClose } = useDialogExit(onClose, CALL_SLIDE_MS);

  // Escape closes, like the shared Dialog.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [requestClose]);

  const filtered = useMemo(
    () => filterContacts(contacts, query),
    [contacts, query],
  );
  // The typed number, when the query is one (and isn't a contact).
  const direct = useMemo(
    () => directNumberFor(query, contacts),
    [contacts, query],
  );

  const handlePick = (address: string, displayName: string) => {
    onPick(address, displayName);
    requestClose();
  };

  // Enter picks the first match — the typed number first when there
  // is one, else the first contact row.
  const handleEnter = () => {
    if (direct !== null) handlePick(direct, "");
    else if (filtered.length > 0)
      handlePick(filtered[0].number, filtered[0].displayName);
  };

  return (
    <div
      className={`dialog-backdrop call-picker-backdrop${closing ? " closing" : ""}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        className={`dialog-card new-message-card call-picker-card${closing ? " closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="Call someone"
      >
        <button
          type="button"
          className="dialog-close"
          onClick={requestClose}
          aria-label="Close"
        >
          ×
        </button>
        <h2 className="dialog-title">Call someone</h2>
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
        />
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
                  onClick={() => handlePick(direct, "")}
                >
                  <Avatar
                    title={direct}
                    size={40}
                    unknown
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
                    onClick={() =>
                      handlePick(contact.number, contact.displayName)
                    }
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
