/**
 * Round 73, item 6 — viewport position for the attach (+) menu.
 *
 * The menu used to render inside the composer form (`.attach-anchor`,
 * `bottom: calc(100% + 8px)`), but the round-73 composer feather is a
 * `mask-image` on `.composer` — a mask on an ancestor applies to the
 * whole rendered subtree, so the menu (entirely above the composer's
 * border box) was masked out. The menu now portals to `#overlay-root`
 * (a direct child of `.app`, outside the masked subtree) with fixed
 * positioning, measured from the + button's rect — the composer height
 * varies with reply/staged rows, so a sibling placement inside
 * `.thread-bottom-bar` would drift; measured coordinates do not.
 *
 * This module is the pure, unit-testable half: given the + button's
 * viewport rect and the viewport size, where does the fixed menu go?
 * The component measures the rect (`getBoundingClientRect`) and feeds
 * it here. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/attachMenuPosition.test.ts
 */

export interface AttachMenuAnchorRect {
  left: number;
  top: number;
  bottom: number;
}

export interface AttachMenuViewport {
  width: number;
  height: number;
}

export interface AttachMenuPosition {
  left: number;
  top: number;
}

/** Gap between the menu and the + button — the old in-flow offset. */
export const ATTACH_MENU_GAP = 8;
/** The menu's CSS min-width (`.attach-menu`, theme.css). */
export const ATTACH_MENU_WIDTH = 150;
/**
 * Estimated menu height, for viewport clamping only — the menu itself
 * sizes to its content. Two items (~40px each: 10px padding + ~20px
 * line) + 12px menu padding ≈ 92px, rounded up.
 */
export const ATTACH_MENU_HEIGHT = 100;
/** Minimum distance from any viewport edge. */
export const ATTACH_MENU_EDGE = 8;

export function computeAttachMenuPosition(
  anchor: AttachMenuAnchorRect,
  viewport: AttachMenuViewport,
): AttachMenuPosition {
  // Left-align with the + button, clamped inside the viewport: the
  // composer sits at the pane's left edge, so the menu normally opens
  // at the anchor's left; near a narrow window's right edge it slides
  // left instead of running off-screen.
  const left = Math.max(
    ATTACH_MENU_EDGE,
    Math.min(
      anchor.left,
      viewport.width - ATTACH_MENU_WIDTH - ATTACH_MENU_EDGE,
    ),
  );
  // Prefer above the + button (the old in-flow placement: the menu
  // rose from the composer). Flip below only when there is no room
  // above (a very short window) — and clamp that below-placement
  // inside the viewport too.
  const aboveTop = anchor.top - ATTACH_MENU_GAP - ATTACH_MENU_HEIGHT;
  const belowTop = Math.min(
    anchor.bottom + ATTACH_MENU_GAP,
    viewport.height - ATTACH_MENU_HEIGHT - ATTACH_MENU_EDGE,
  );
  const top =
    aboveTop >= ATTACH_MENU_EDGE
      ? aboveTop
      : Math.max(ATTACH_MENU_EDGE, belowTop);
  return { left, top };
}
