import type {
  Conversation,
  E2eNotice,
  E2eNoticeKind,
  E2ePeer,
} from "./types";
import { samePhoneNumber } from "./contacts";
import { formatPhoneNumberForDisplay } from "./phoneFormat";

/**
 * E2E phase 2 (§9.3) — the rendering rules driven by the synced
 * `encrypted` / `decrypt_failed` flags. Pure functions, unit-tested
 * (`tests/e2eFlags.test.ts`); the components call these rather than
 * re-deriving the rules inline, so the list, the thread, and the
 * detail pane cannot drift apart.
 */

/**
 * The undecryptable-message placeholder row: one notice-style row
 * per message the hub could not decrypt. Tapping it does nothing
 * (the hub already re-probed automatically).
 */
export const DECRYPT_FAILED_TEXT = "This message couldn't be decrypted.";

/**
 * Whether the conversation row shows the lock badge on its avatar
 * (bottom-left): an SMS conversation whose peer — or, for a group
 * (round 49, design §13), whose EVERY member — is ENCRYPTED. The
 * hub computes the flag: a 1:1 thread from its peer state, a group
 * from the group state. Notes are not SMS at all — the hub never
 * sets the flag on them, and the guard here keeps a stray flag
 * from rendering a badge on one.
 */
export function showEncryptedBadge(conversation: Conversation): boolean {
  return conversation.encrypted === true && !conversation.isNote;
}

/**
 * Whether the composer shows the little lock at the end of the
 * input box: the same rule as the row badge — an SMS conversation
 * whose peer (or, for a group, every member) is ENCRYPTED. Notes
 * are not SMS at all. Delegates to `showEncryptedBadge` so the
 * two surfaces cannot drift apart.
 */
export function showComposerLock(conversation: Conversation): boolean {
  return showEncryptedBadge(conversation);
}

/**
 * The composer placeholder for the open conversation: "Relay
 * message" when the peer is ENCRYPTED, "Message" otherwise. The
 * caller applies the connection/disabled placeholders first — this
 * is only the ready-state switch.
 */
export function composerPlaceholderForConversation(
  conversation: Conversation,
): string {
  return conversation.encrypted === true ? "Relay message" : "Message";
}

/**
 * Round 42 — the in-thread E2E notice text for one notice kind.
 * Wordings match mobile's English strings exactly (`%1$s` is the
 * contact name, resolved locally — no name crosses the wire).
 * Unknown kinds render as ACTIVATED (mobile's fallback rule); the
 * parser maps them there too, so this is defense in depth.
 *
 * Round 49 — the group kinds: `name` is the subject member's
 * display name (see `e2eNoticeName`). A null name — a group
 * notice whose subject is missing (an old cache row, an old phone
 * build) — renders subject-less wording ("Encryption ended in
 * this group."), never a blank name. GROUP_ACTIVATED names
 * nobody, so its name is ignored.
 */
export function e2eNoticeText(
  kind: E2eNoticeKind,
  name: string | null,
): string {
  switch (kind) {
    case "activated":
      return "Messages are now end-to-end encrypted.";
    case "key_changed":
      return `${name}'s security code changed. Messages are still end-to-end encrypted.`;
    case "key_changed_verified":
      return `${name}'s security code changed. ${name} was verified — compare the safety number again to confirm it's still them.`;
    case "deactivated":
      return `Encryption ended — ${name} no longer uses Relay`;
    case "group_activated":
      return "Messages in this group are now end-to-end encrypted.";
    case "group_deactivated":
      return name == null
        ? "Encryption ended in this group."
        : `Encryption ended in this group — ${name} no longer uses Relay`;
    case "group_key_changed":
      return name == null
        ? "A member's security code changed. Messages in this group are still end-to-end encrypted."
        : `${name}'s security code changed. Messages in this group are still end-to-end encrypted.`;
    case "group_key_changed_verified":
      return name == null
        ? "A member's security code changed. They were verified — compare the safety number again to confirm it's still them."
        : `${name}'s security code changed. ${name} was verified — compare the safety number again to confirm it's still them.`;
    default:
      return "Messages are now end-to-end encrypted.";
  }
}

/**
 * Round 49 — the name an E2E notice's wording uses, resolved from
 * the notice. A group notice names its subject member: the contact
 * name when the subject is a known contact, the formatted number
 * otherwise. A 1:1 notice uses the thread's contact name (the
 * caller passes it — the notice carries no subject). Null when a
 * group notice has no subject at all: the wording renders
 * subject-less (see `e2eNoticeText`), never a blank name.
 */
export function e2eNoticeName(
  notice: E2eNotice,
  contactName: string,
  resolveContactName?: (address: string) => string | null,
): string | null {
  const subject = notice.subject;
  if (subject == null || subject === "") {
    return isGroupNoticeKind(notice.kind) ? null : contactName;
  }
  return (
    resolveContactName?.(subject) ?? formatPhoneNumberForDisplay(subject)
  );
}

/** Whether this notice kind is one of the round-49 group kinds. */
export function isGroupNoticeKind(kind: E2eNoticeKind): boolean {
  return (
    kind === "group_activated" ||
    kind === "group_deactivated" ||
    kind === "group_key_changed" ||
    kind === "group_key_changed_verified"
  );
}

/**
 * Round 48 — the selected 1:1 peer's safety-number row, resolved
 * from the peer map by the conversation's address. Returns the
 * peer map's key, or null when nothing matches.
 *
 * The exact key wins. On a miss the normalized / NANP comparison
 * (`samePhoneNumber`) falls back — and when several keys match (a
 * legacy pre-round-46 row under the +1 form plus the canonical
 * row), the match WITH a safety number wins over the first match,
 * so a keyless legacy row can never hide the number the phone
 * synced (device-proven 2026-11-23: the partner showed "No safety
 * number yet" while the phone showed the number). The phone
 * dedupes at the sync boundary too (`RepositoryE2eSyncSource`);
 * this is belt-and-braces for any duplicate it misses. When no
 * match holds a number, the first match wins, as before.
 */
export function resolveE2ePeerAddress(
  selectedAddress: string,
  peers: Record<string, E2ePeer>,
): string | null {
  if (selectedAddress in peers) return selectedAddress;
  const matches = Object.keys(peers).filter((address) =>
    samePhoneNumber(selectedAddress, address),
  );
  return (
    matches.find((address) => peers[address]?.safetyNumber != null) ??
    matches[0] ??
    null
  );
}
