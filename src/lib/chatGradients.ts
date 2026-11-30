/**
 * Subtle chat gradients (round 71, item 14 — pure, covered by
 * `tests/chatGradients.test.ts`).
 *
 * A gradient is NOT per-bubble: it spans the VISIBLE thread, so the
 * bubbles at the top are darker and the ones at the bottom are
 * lighter, as the gradient goes down the screen. As the user scrolls
 * the gradient re-applies to the newly visible bubbles (ThreadView
 * samples it per bubble — see `gradientSliceColors` below).
 *
 * Both ends of every gradient are close in the same family (a small
 * lightness step — subtle, not drastic) and BOTH ends keep white
 * bubble text readable (contrast vs #FFFFFF ≥ 4.5:1, verified — see
 * the tests). The top is always the darker end.
 *
 * A gradient is stored as a single accent VALUE, `gradient:<id>`
 * (see `parseAccentValue` in accent.ts), so it rides the same
 * storage as a solid hex — the per-chat override
 * (`relay.chatColor.<id>`) and the app accent (`relay.accent`).
 * The phone's gradient model has NOT landed yet (Android item 14);
 * until it does, a gradient pick stays desktop-local — the popup
 * does not send it through `set_chat_color` (the phone answers
 * `invalid_request` for a non-hex value today, and the desktop
 * would revert the pick). The `gradient:<id>` shape is the
 * wire-compatible representation the phone should accept later.
 */

/** One gradient preset: the two ends, top (darker) → bottom (lighter). */
export interface ChatGradient {
  /** Stable id — the `gradient:<id>` value stores this. */
  id: string;
  /** Display name for the picker (not user-facing yet — the swatch
   * itself is the label; kept for a future tooltip). */
  name: string;
  /** Top (darker) end, uppercase `#RRGGBB`. */
  top: string;
  /** Bottom (lighter) end, uppercase `#RRGGBB`. */
  bottom: string;
}

/** Prefix for a gradient accent value (`gradient:olive`). */
export const GRADIENT_VALUE_PREFIX = "gradient:";

/**
 * The gradient presets. Four families, each anchored on an existing
 * solid preset as its darker end (except olive, whose lighter end IS
 * the olive solid — no lighter olive passes 4.5:1, so the gradient
 * runs darker-olive → olive).
 *
 * Contrast vs white (both ends ≥ 4.5:1):
 * - Olive:  #5D594A 7.02 → #6F6A59 5.41
 * - Blue:   #1E4FD8 6.63 → #3560DD 5.43
 * - Violet: #7C3AED 5.70 → #8353ED 4.75
 * - Teal:   #0F766E 5.47 → #128075 4.81
 */
export const GRADIENT_PRESETS: readonly ChatGradient[] = [
  { id: "olive", name: "Olive gradient", top: "#5D594A", bottom: "#6F6A59" },
  { id: "blue", name: "Blue gradient", top: "#1E4FD8", bottom: "#3560DD" },
  {
    id: "violet",
    name: "Violet gradient",
    top: "#7C3AED",
    bottom: "#8353ED",
  },
  { id: "teal", name: "Teal gradient", top: "#0F766E", bottom: "#128075" },
];

/** The gradient for an id, or null when the id is not a preset. */
export function gradientById(id: string): ChatGradient | null {
  return GRADIENT_PRESETS.find((g) => g.id === id) ?? null;
}

/** The stored accent value for a gradient (`gradient:<id>`). */
export function gradientValue(id: string): string {
  return `${GRADIENT_VALUE_PREFIX}${id}`;
}

/**
 * Parse a stored accent value as a gradient: `gradient:<id>` with a
 * known id returns the gradient, anything else returns null.
 */
export function parseGradientValue(value: unknown): ChatGradient | null {
  if (typeof value !== "string") return null;
  if (!value.startsWith(GRADIENT_VALUE_PREFIX)) return null;
  return gradientById(value.slice(GRADIENT_VALUE_PREFIX.length));
}

/** True when the stored accent value is a gradient (any id). */
export function isGradientValue(value: unknown): boolean {
  return parseGradientValue(value) !== null;
}

/**
 * Resolve a stored accent value (solid hex, `gradient:<id>`, or
 * null) to its gradient, or null when it is not a gradient.
 */
export function resolveAccentGradient(
  value: string | null,
): ChatGradient | null {
  return value === null ? null : parseGradientValue(value);
}

/** One channel of an `#RRGGBB` color, as a number. */
function channel(hex: string, at: number): number {
  return parseInt(hex.slice(at, at + 2), 16);
}

/** A channel as a two-digit uppercase hex pair. */
function channelHex(channelValue: number): string {
  return Math.round(channelValue)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();
}

/**
 * Linear interpolation between two `#RRGGBB` colors: t = 0 is the
 * top color, t = 1 the bottom color. t is clamped to [0, 1], so a
 * bubble partly outside the viewport still gets an end color.
 */
export function interpolateColor(
  top: string,
  bottom: string,
  t: number,
): string {
  const clamped = Math.min(1, Math.max(0, t));
  const mix = (at: number): string =>
    channelHex(
      channel(top, at) + (channel(bottom, at) - channel(top, at)) * clamped,
    );
  return `#${mix(1)}${mix(3)}${mix(5)}`;
}

/**
 * The gradient slice for one bubble: the colors at the bubble's top
 * and bottom edges, sampled from the viewport gradient. `bubbleTop`
 * / `bubbleBottom` are the bubble's edges in viewport coordinates
 * (e.g. from getBoundingClientRect), `viewportTop` / `viewportHeight`
 * the visible list area's. A bubble at the very top of the viewport
 * gets the top color at both edges; one at the very bottom gets the
 * bottom color; a tall bubble spans the range between its own edges
 * — so the thread reads as one continuous gradient down the screen,
 * and scrolling re-applies it to the newly visible bubbles.
 */
export function gradientSliceColors(
  gradient: ChatGradient,
  bubbleTop: number,
  bubbleBottom: number,
  viewportTop: number,
  viewportHeight: number,
): { top: string; bottom: string } {
  if (viewportHeight <= 0) {
    return { top: gradient.top, bottom: gradient.top };
  }
  const tTop = (bubbleTop - viewportTop) / viewportHeight;
  const tBottom = (bubbleBottom - viewportTop) / viewportHeight;
  return {
    top: interpolateColor(gradient.top, gradient.bottom, tTop),
    bottom: interpolateColor(gradient.top, gradient.bottom, tBottom),
  };
}
