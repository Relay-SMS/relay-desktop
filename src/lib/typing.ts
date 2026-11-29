/**
 * Round 66 — typing-indicator display (hub → desktop only).
 *
 * The hub forwards each peer's typing state as a `typing` frame
 * (see `SyncEngine.onTyping` in `src/lib/sync.ts`); the engine owns
 * the live per-conversation sender sets and hands them to the app
 * as a plain snapshot. This module holds the pure display half:
 * resolving sender addresses to names and wording the indicator
 * exactly like the phone ("Alice is typing" / "Alice, Bob are
 * typing"). No Tauri imports, no state — covered by the engine
 * tests in `tests/syncTyping.test.ts` for the state half and by
 * render-time props for the names.
 */
import type { Conversation } from "./types";

/**
 * The engine's typing snapshot: conversation id → the sender
 * addresses currently typing there, in first-seen order. Only
 * conversations with at least one live typist appear.
 */
export type TypingSendersByConversation = Record<string, string[]>;

/**
 * Resolve a conversation's live typists to display names.
 *
 * 1:1 — the conversation's own display name: the sender IS the
 * peer, so the peer's name is the conversation's name
 * (`displayName`, else the title the phone gave the row).
 *
 * Group — each sender's name from the contact directory
 * (`resolveContactName` already matches across +1/no-+1 forms via
 * the NANP-suffix fallback, mirroring the phone's
 * `canonicalPhone()` rule); a sender with no contact name falls
 * back to the raw address, like the phone.
 */
export function resolveTypingNames(
  conversation: Conversation,
  senderAddresses: string[],
  resolveContactName?: (address: string) => string | null,
): string[] {
  if (senderAddresses.length === 0) return [];
  if (!conversation.isGroup) {
    return [conversation.displayName ?? conversation.title];
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const address of senderAddresses) {
    if (seen.has(address)) continue;
    seen.add(address);
    names.push(resolveContactName?.(address) ?? address);
  }
  return names;
}

/**
 * The indicator text for a list of typist names, matching the
 * phone's wording exactly: "Alice is typing" for one sender,
 * "Alice, Bob are typing" for several. Null when nobody is typing.
 */
export function formatTypingText(names: string[]): string | null {
  if (names.length === 0) return null;
  if (names.length === 1) return `${names[0]} is typing`;
  return `${names.join(", ")} are typing`;
}
