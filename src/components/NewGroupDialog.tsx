import { useEffect, useMemo, useState } from "react";
import type { ContactRow } from "../lib/contacts";
import { useDialogExit } from "../lib/dialogExit";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import type { AvatarSource } from "../lib/types";
import { Avatar } from "./Avatar";
import { GroupAvatar } from "./GroupAvatar";
import { CheckmarkIcon } from "./icons";

/**
 * New Group popup, mirroring the phone's compose flow — TWO screens,
 * like mobile: (1) search contacts + select, with the picked members
 * as removable chips above the list; (2) name the group (optional)
 * + the member list, each with an X to remove them. One row per
 * contact number with a selection circle; Create needs at least TWO
 * members (this is a group flow; the wire accepts one, the UI does
 * not). The thread is created immediately — no message needed — and
 * a blank name leaves the group unnamed (it shows member names).
 *
 * While the create is in flight the button shows "Creating…" and the
 * picker is disabled; a failure — the phone unreachable, or the
 * phone refusing — shows the message here and the dialog stays open,
 * so the picks survive a retry. On success the app closes the dialog
 * and opens the group.
 *
 * Own dialog shell (not the shared Dialog): its confirm button always
 * closes, and this dialog must stay open on failure. Same classes
 * (`dialog-backdrop`, `dialog-card`, `dialog-actions`,
 * `dialog-button`), same Escape + backdrop-click close.
 */
export function NewGroupDialog({
  contacts,
  avatarFor,
  error,
  onCreate,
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
   * ends the creating state. Null when there is no refusal.
   */
  error: string | null;
  /**
   * Send the create to the phone. Resolves `{ok: true}` when the
   * frame left (the answer arrives later, via the callbacks) or
   * `{ok: false}` with a human message when it never left (offline).
   */
  onCreate: (
    addresses: string[],
    customName?: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  onClose: () => void;
  /**
   * Parent-driven exit: the app sets this when the create succeeds,
   * so the dialog plays its exit animation before the app unmounts
   * it (a plain conditional unmount would vanish instantly).
   */
  closing?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [groupName, setGroupName] = useState("");
  const [creating, setCreating] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  // Two screens, like mobile: pick members, then name the group.
  // Back keeps the selection and the name.
  const [screen, setScreen] = useState<"pick" | "name">("pick");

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
  // stays open with the picks intact, so the user can retry.
  useEffect(() => {
    if (error !== null) setCreating(false);
  }, [error]);

  const byNumber = useMemo(
    () => new Map(contacts.map((c) => [c.number, c])),
    [contacts],
  );

  // The phone's search, ported: case- and accent-insensitive on the
  // name (NFD fold, like `foldForSearch`), digits against the number.
  // The fold runs once per list change, not per keystroke.
  const indexed = useMemo(
    () =>
      contacts.map((contact) => ({
        contact,
        foldedName: foldForSearch(contact.displayName),
        digits: contact.number.replace(/\D/g, ""),
      })),
    [contacts],
  );

  const filtered = useMemo(() => {
    const q = query.trim();
    if (q === "") return indexed.map((i) => i.contact);
    const needle = foldForSearch(q);
    const digits = q.replace(/\D/g, "");
    return indexed
      .filter(
        (i) =>
          i.foldedName.includes(needle) ||
          (digits !== "" && i.digits.includes(digits)),
      )
      .map((i) => i.contact);
  }, [indexed, query]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const toggle = (number: string) => {
    // Adding from a search clears the search box, so the next name
    // can be typed straight away (removing leaves it alone).
    if (!selectedSet.has(number)) setQuery("");
    setSelected((prev) =>
      prev.includes(number)
        ? prev.filter((n) => n !== number)
        : [...prev, number],
    );
  };

  const canCreate = selected.length >= 2 && !creating;
  const canContinue = selected.length >= 2 && !creating;
  const displayedError = error ?? localError;

  const handleCreate = async () => {
    if (!canCreate) return;
    setCreating(true);
    setLocalError(null);
    const result = await onCreate(
      selected,
      groupName.trim() !== "" ? groupName.trim() : undefined,
    );
    if (!result.ok) {
      // The frame never left (offline): show it here, stay open.
      setLocalError(result.message);
      setCreating(false);
    }
    // `{ok: true}` only says the frame left — the creating state ends
    // when the phone answers: success closes the dialog (the app
    // opens the group), a refusal arrives as the `error` prop.
  };

  return (
    <div
      className={`dialog-backdrop${closing ? " closing" : ""}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        className={`dialog-card new-group-card${closing ? " closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="New group"
      >
        <button
          type="button"
          className="dialog-close"
          onClick={requestClose}
          aria-label="Close"
        >
          ×
        </button>
        <h2 className="dialog-title">New group</h2>
        {screen === "pick" ? (
          <>
        <input
          className="new-group-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          placeholder="Search contacts"
          aria-label="Search contacts"
          autoFocus
          disabled={creating}
        />
        {selected.length > 0 && (
          <div className="new-group-chips">
            {selected.map((number) => {
              const contact = byNumber.get(number);
              const label =
                contact !== undefined && contact.displayName !== ""
                  ? contact.displayName
                  : formatPhoneNumberForDisplay(number);
              return (
                <span className="new-group-chip" key={number}>
                  {label}
                  <button
                    type="button"
                    className="new-group-chip-remove"
                    aria-label={`Remove ${label}`}
                    disabled={creating}
                    onClick={() => toggle(number)}
                  >
                    ×
                  </button>
                </span>
              );
            })}
          </div>
        )}
        <div className="new-group-list" role="listbox" aria-label="Contacts">
          {contacts.length === 0 ? (
            <p className="new-group-empty">
              No contacts synced yet — contacts sync from your phone.
            </p>
          ) : filtered.length === 0 ? (
            <p className="new-group-empty">No contacts match your search.</p>
          ) : (
            filtered.map((contact) => {
              const isSelected = selectedSet.has(contact.number);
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
                  role="option"
                  aria-selected={isSelected}
                  className={`new-group-row${isSelected ? " selected" : ""}`}
                  disabled={creating}
                  onClick={() => toggle(contact.number)}
                >
                  <Avatar
                    title={contact.displayName || contact.number}
                    size={40}
                    photoSrc={photo?.src ?? null}
                    photoPath={photo?.path ?? null}
                    photoVersion={photo?.version ?? null}
                  />
                  <span className="new-group-row-text">
                    <span className="new-group-row-name">
                      {contact.displayName || formattedNumber}
                    </span>
                    {contact.displayName !== "" && (
                      <span className="new-group-row-number">
                        {formattedNumber}
                      </span>
                    )}
                  </span>
                  <span
                    className={`selection-circle${isSelected ? " selected" : ""}`}
                    aria-hidden="true"
                  >
                    {isSelected && <CheckmarkIcon size={14} strokeWidth={2} />}
                  </span>
                </button>
              );
            })
          )}
        </div>
        <div className="dialog-actions">
          <button
            type="button"
            className="dialog-button secondary"
            onClick={requestClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="dialog-button primary"
            disabled={!canContinue}
            onClick={() => setScreen("name")}
          >
            Continue
          </button>
        </div>
          </>
        ) : (
          <>
        <div className="new-group-name-row">
          {selected.length >= 2 && (
            <GroupAvatar
              members={selected.slice(0, 2).map((number) => ({
                label:
                  byNumber.get(number)?.displayName ||
                  formatPhoneNumberForDisplay(number),
                photo: avatarFor(number),
              }))}
              size={40}
            />
          )}
          <input
            className="new-group-name-input"
            type="text"
            value={groupName}
            onChange={(e) => setGroupName(e.currentTarget.value)}
            placeholder="Name your group (optional)"
            aria-label="Name your group"
            disabled={creating}
          />
        </div>
        <div className="new-group-members" role="list" aria-label="Members">
          {selected.map((number) => {
            const contact = byNumber.get(number);
            const hasName =
              contact !== undefined && contact.displayName !== "";
            const formattedNumber = formatPhoneNumberForDisplay(number);
            const label =
              contact !== undefined && contact.displayName !== ""
                ? contact.displayName
                : formattedNumber;
            const photo = avatarFor(number);
            return (
              <div className="new-group-member-row" key={number} role="listitem">
                <Avatar
                  title={label}
                  size={40}
                  photoSrc={photo?.src ?? null}
                  photoPath={photo?.path ?? null}
                  photoVersion={photo?.version ?? null}
                />
                <span className="new-group-row-text">
                  <span className="new-group-row-name">{label}</span>
                  {hasName && (
                    <span className="new-group-row-number">
                      {formattedNumber}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className="new-group-member-remove"
                  aria-label={`Remove ${label}`}
                  disabled={creating}
                  onClick={() => toggle(number)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
        {displayedError !== null && (
          <p className="new-group-error" role="alert">
            {displayedError}
          </p>
        )}
        <div className="dialog-actions">
          <button
            type="button"
            className="dialog-button secondary"
            disabled={creating}
            onClick={() => setScreen("pick")}
          >
            Back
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
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The phone's `foldForSearch`: NFD decompose, strip the combining
 * marks (accents), lowercase — so "maite" finds "Maïté".
 */
function foldForSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}
