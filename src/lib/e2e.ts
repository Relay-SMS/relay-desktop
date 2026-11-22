import type {
  Conversation,
  E2eNoticeKind,
} from "./types";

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
