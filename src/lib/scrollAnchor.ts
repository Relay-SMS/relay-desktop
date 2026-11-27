/**
 * Scroll anchoring for the thread list (round 60, item t): the pure
 * math plus the small DOM helpers behind ThreadView's anchoring
 * polyfill. WebKitGTK has no native `overflow-anchor`, so the
 * thread keeps its own anchor: the topmost visible message row.
 *
 * Why a row anchor, not a blind height delta: content can grow
 * BELOW the viewport too (a new message landing, a card below
 * resolving), and shifting the view for that growth would yank a
 * user who is reading history. The anchor row's position inside
 * the scroll content only moves when content ABOVE it grows (or
 * shrinks), so compensating by the anchor's movement holds exactly
 * the content under the viewport still and ignores growth below
 * it. Growth inside the anchor row itself — a preview card in the
 * row straddling the viewport top resolving its image — does not
 * move the row's top, so that sliver is not compensated; the
 * reserved image box in LinkPreviewCard removes the biggest such
 * growth instead.
 *
 * The anchor is a row's distance from the top of the scroll
 * CONTENT (viewport offset + scrollTop), not from the viewport:
 * scrolling does not change it, so a stale anchor left by a scroll
 * gesture cannot yank the view back — only the row actually
 * moving does.
 */

/** One snapshot of the list geometry, for the anchor computation. */
export interface ScrollAnchorSnapshot {
  /** `scrollHeight` of the list at the snapshot. */
  scrollHeight: number;
  /**
   * `scrollTop` of the list at the snapshot — for `next`, the
   * current (pre-adjustment) value.
   */
  scrollTop: number;
  /**
   * The anchor row's distance from the top of the scroll content,
   * or `null` when no row was anchored (empty list, or the row
   * unmounted since the previous snapshot).
   */
  anchorContentTop: number | null;
}

/**
 * The `scrollTop` the list should have after the `prev` → `next`
 * commit, or `null` when the view must not move.
 *
 * Pinned to the bottom: shift by exactly the `scrollHeight` delta,
 * so the distance to the bottom is preserved (the pre-round-60
 * behavior, unchanged). Unpinned: shift by exactly the anchor
 * row's movement inside the content — growth above the viewport
 * moves the row down and the view follows it; growth below the
 * viewport leaves the row (and the view) alone. A shrink above
 * the viewport moves the row up and the view follows it back, so
 * a failed preview image dropping its reserved box does not jump
 * either. The first paint (`prev.scrollHeight === 0`) never
 * adjusts — the pin effect owns it.
 */
export function computeAnchoredScrollTop(
  prev: ScrollAnchorSnapshot,
  next: ScrollAnchorSnapshot,
  pinnedToBottom: boolean,
): number | null {
  if (prev.scrollHeight === 0) return null;
  if (pinnedToBottom) {
    const delta = next.scrollHeight - prev.scrollHeight;
    return delta === 0 ? null : next.scrollTop + delta;
  }
  if (prev.anchorContentTop === null || next.anchorContentTop === null) {
    return null;
  }
  const shift = next.anchorContentTop - prev.anchorContentTop;
  return shift === 0 ? null : next.scrollTop + shift;
}

/**
 * The anchor row: the first `.message-row` whose bottom is below
 * the container's top (the row straddling the viewport top, or the
 * first fully visible one). Same selector + tolerance as the
 * floating-date-pill lookup, so the two can never disagree about
 * which row is on top. `null` when the list has no rows.
 */
export function findAnchorRow(container: HTMLElement): Element | null {
  const containerRect = container.getBoundingClientRect();
  const rows = container.querySelectorAll(".message-row[data-timestamp]");
  for (const row of rows) {
    if (row.getBoundingClientRect().bottom > containerRect.top + 1) {
      return row;
    }
  }
  return null;
}

/**
 * A row's distance from the top of the scroll content: its
 * viewport offset plus the container's scrollTop. Scrolling does
 * not change it — only content growth/shrinkage above the row
 * does — which is what makes it a usable anchor baseline across
 * scroll gestures.
 */
export function anchorContentTop(
  container: HTMLElement,
  row: Element,
): number {
  return (
    row.getBoundingClientRect().top -
    container.getBoundingClientRect().top +
    container.scrollTop
  );
}
