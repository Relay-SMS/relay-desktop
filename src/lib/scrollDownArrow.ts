/**
 * Round 62, item 10 — the thread scroll-down arrow: a floating
 * circular button above the composer that appears when the user has
 * scrolled up in a thread and jumps to the latest message on tap.
 *
 * Behavior studied from a reference messaging app's README
 * feature descriptions (a scroll-down button with a new-message
 * count badge): the button shows only while scrolled up, sits
 * bottom-right above the text field, and carries a badge with the
 * count of new messages that arrived below the viewport while
 * scrolled up. Re-implemented from scratch in Relay's own code
 * and design language — no source from the reference was read or
 * used. The state lives in ThreadView; this module holds only
 * the pure decisions, covered by `tests/scrollDownArrow.test.ts`.
 */

/**
 * The distance from the bottom that still counts as "at the
 * bottom" — the same 40px the thread's pin logic uses, so the
 * arrow and the auto-scroll agree on where the bottom is.
 */
export const SCROLL_DOWN_PINNED_PX = 40;

/** True while the scroll position is at (within 40px of) the bottom. */
export function isPinnedToBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= SCROLL_DOWN_PINNED_PX;
}

/**
 * Whether the arrow shows: scrolled up in a thread that has
 * messages to scroll to. An empty thread has nowhere to go, so the
 * arrow stays hidden even when the (empty) list reports unpinned.
 */
export function shouldShowScrollDownArrow(input: {
  pinnedToBottom: boolean;
  messageCount: number;
}): boolean {
  return !input.pinnedToBottom && input.messageCount > 0;
}

/**
 * The new-below count after `newIncoming` incoming messages land:
 * they add to the badge while scrolled up, and the count resets
 * the moment the user is back at the bottom (the messages are no
 * longer below the viewport).
 */
export function nextNewBelowCount(
  current: number,
  pinnedToBottom: boolean,
  newIncoming: number,
): number {
  if (pinnedToBottom) return 0;
  return current + Math.max(0, newIncoming);
}

/** The arrow's accessible label — the count rides along when any. */
export function scrollDownArrowLabel(newBelowCount: number): string {
  return newBelowCount > 0
    ? `${newBelowCount} new ${newBelowCount === 1 ? "message" : "messages"} — scroll to latest`
    : "Scroll to latest";
}

/** The badge text — capped at 99+, like the list's unread badges. */
export function formatNewBelowCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}
