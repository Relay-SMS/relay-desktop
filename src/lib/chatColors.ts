/**
 * Per-chat accent overrides (pure — covered by
 * `tests/chatColors.test.ts`): one localStorage entry per
 * conversation, mirroring the app accent's `relay.accent` key (a raw
 * hex string, absent = no override). Null / absent / invalid all
 * mean the same thing — no override, the thread uses the app accent
 * — so a corrupt stored value can never break the theme.
 *
 * The override applies to the thread's accent surfaces (own bubbles
 * etc.) via `deriveAccentVars` on the ThreadView wrapper in App.tsx;
 * the popup (ChatColorsPopup) is the only writer, and App re-reads
 * the store on render (bumped by the detail pane after a pick).
 */
import { parseAccentColor } from "./accent";

/** Storage-key prefix — one key per conversation (see below). */
export const CHAT_COLOR_KEY_PREFIX = "relay.chatColor.";

/** The localStorage key for one conversation's accent override. */
export function chatColorStorageKey(conversationId: string): string {
  return `${CHAT_COLOR_KEY_PREFIX}${conversationId}`;
}

/** Fail-soft read: missing storage (or a throw) reads as absent. */
function readStored(key: string): string | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * The conversation's accent override as a normalized uppercase
 * `#RRGGBB`, or null when there is none (absent, or an invalid
 * stored value — the caller falls back to the app accent).
 */
export function getChatColor(conversationId: string): string | null {
  return parseAccentColor(readStored(chatColorStorageKey(conversationId)));
}

/**
 * Store an accent override for one conversation. The color is
 * normalized (lowercase and `#RGB` are accepted, like the app
 * accent); null — or an invalid color — clears the override
 * instead, so anything that isn't a valid color means "no
 * override". Fail-soft: an unavailable store just doesn't persist.
 */
export function setChatColor(
  conversationId: string,
  color: string | null,
): void {
  const key = chatColorStorageKey(conversationId);
  const parsed = color === null ? null : parseAccentColor(color);
  try {
    if (typeof window === "undefined") return;
    if (parsed === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, parsed);
  } catch {
    // Storage unavailable — the choice just doesn't persist.
  }
}

/** Clear one conversation's accent override (back to the app accent). */
export function clearChatColor(conversationId: string): void {
  setChatColor(conversationId, null);
}
