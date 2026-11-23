import type {
  Conversation,
  E2eNoticeKind,
  E2ePeer,
} from "./types";
import { samePhoneNumber } from "./contacts";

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
 * (bottom-left): a 1:1 SMS conversation whose peer is ENCRYPTED.
 * Groups are never encrypted in v1 and notes are not SMS at all —
 * the hub never sets the flag on either, and the guards here keep a
 * stray flag from rendering a badge on them.
 */
export function showEncryptedBadge(conversation: Conversation): boolean {
  return (
    conversation.encrypted === true &&
    !conversation.isGroup &&
    !conversation.isNote
  );
}

/**
 * Whether the composer shows the little lock at the end of the
 * input box: the same rule as the row badge — a 1:1 SMS
 * conversation whose peer is ENCRYPTED. Groups are never encrypted
 * in v1 and notes are not SMS at all. Delegates to
 * `showEncryptedBadge` so the two surfaces cannot drift apart.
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
 */
export function e2eNoticeText(
  kind: E2eNoticeKind,
  contactName: string,
): string {
  switch (kind) {
    case "activated":
      return "Messages are now end-to-end encrypted.";
    case "key_changed":
      return `${contactName}'s security code changed. Messages are still end-to-end encrypted.`;
    case "key_changed_verified":
      return `${contactName}'s security code changed. ${contactName} was verified — compare the safety number again to confirm it's still them.`;
    case "deactivated":
      return `Encryption ended — ${contactName} no longer uses Relay`;
    default:
      return "Messages are now end-to-end encrypted.";
  }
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
