/**
 * Per-chat accent overrides (pure — covered by
 * `tests/chatColors.test.ts`): one localStorage entry per
 * conversation, mirroring the app accent's `relay.accent` key. The
 * stored value is an ACCENT VALUE (see `parseAccentValue` in
 * accent.ts): a solid `#RRGGBB` or a gradient `gradient:<id>`.
 * Absent = no override. Null / absent / invalid all mean the same
 * thing — no override, the thread uses the app accent — so a corrupt
 * stored value can never break the theme.
 *
 * The override applies to the thread's accent surfaces (own bubbles
 * etc.) via `deriveAccentVars` on the ThreadView wrapper in App.tsx
 * (a gradient derives its brand surfaces from its top color there,
 * and ThreadView samples the viewport gradient for the bubbles
 * themselves); the popup (ChatColorsPopup) is the only writer, and
 * App re-reads the store on render (bumped by the detail pane after
 * a pick).
 *
 * A gradient pick stays desktop-local for now: the phone's gradient
 * model has NOT landed (Android item 14), and the phone answers
 * `invalid_request` for a non-hex `set_chat_color` today — so the
 * popup does NOT send a gradient through the sync (see
 * ChatColorsPopup). The `gradient:<id>` shape is the
 * wire-compatible representation the phone should accept later, and
 * `sync.ts` already parses it on the `chat_color` field.
 */
import {
  accentValueString,
  parseAccentValue,
} from "./accent";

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
 * The conversation's accent override as its stored string — a
 * normalized uppercase `#RRGGBB` for a solid, or `gradient:<id>`
 * for a gradient — or null when there is none (absent, or an
 * invalid stored value — the caller falls back to the app accent).
 */
export function getChatColor(conversationId: string): string | null {
  const parsed = parseAccentValue(
    readStored(chatColorStorageKey(conversationId)),
  );
  return parsed === null ? null : accentValueString(parsed);
}

/**
 * Store an accent override for one conversation: a solid color
 * (`#RRGGBB`, normalized — lowercase and `#RGB` are accepted, like
 * the app accent) or a gradient (`gradient:<id>`). Null — or an
 * invalid value — clears the override instead, so anything that
 * isn't a valid accent value means "no override". Fail-soft: an
 * unavailable store just doesn't persist.
 */
export function setChatColor(
  conversationId: string,
  color: string | null,
): void {
  const key = chatColorStorageKey(conversationId);
  const parsed = color === null ? null : parseAccentValue(color);
  try {
    if (typeof window === "undefined") return;
    if (parsed === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, accentValueString(parsed));
  } catch {
    // Storage unavailable — the choice just doesn't persist.
  }
}

/** Clear one conversation's accent override (back to the app accent). */
export function clearChatColor(conversationId: string): void {
  setChatColor(conversationId, null);
}
