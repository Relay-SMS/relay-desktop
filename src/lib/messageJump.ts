/**
 * Tap-to-jump for reply quotes (round 72): clicking the quoted
 * message inside a reply bubble jumps to the original message in
 * the thread. The thread only mounts a sliding window of rows
 * (`MAX_WINDOW`), so the jump is a plan, not a scroll: when the
 * original is already mounted it scrolls into view; when it sits
 * in the loaded list but outside the mounted window, the window
 * slides to center it and the scroll completes once it mounts
 * (the caller holds the id in a `pendingJump` ref, like the pinned
 * jump); when the original is not in the loaded list at all — older
 * than the fetched history — there is nothing to jump to, and the
 * plan is "none" (do nothing, no crash).
 *
 * Pure function, no DOM — the component executes the plan.
 */

export type JumpPlan =
  | { action: "none" }
  | { action: "scroll"; id: string }
  | { action: "slide"; id: string; start: number; end: number };

export function planJumpToMessage(
  id: string,
  visibleIds: readonly string[],
  windowStart: number,
  windowEnd: number,
  maxWindow: number,
): JumpPlan {
  if (id === "") return { action: "none" };
  const idx = visibleIds.indexOf(id);
  if (idx === -1) return { action: "none" };
  if (idx >= windowStart && idx < windowEnd) {
    return { action: "scroll", id };
  }
  const size = Math.min(maxWindow, visibleIds.length);
  const start = Math.min(
    Math.max(0, idx - Math.floor(size / 2)),
    Math.max(0, visibleIds.length - size),
  );
  return { action: "slide", id, start, end: start + size };
}
