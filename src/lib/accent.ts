/**
 * Custom accent color (pure — covered by `tests/accent.test.ts`):
 * parsing a stored accent value and deriving the brand CSS
 * variables an accent overrides on `.app`.
 *
 * The default accent applies NO overrides at all — when nothing is
 * stored, the values in theme.css stand and default users see zero
 * change. Derivation only runs for a non-default accent, so the
 * derived shades need to be close to the theme's, not exact
 * reproductions of them.
 *
 * The text color on the accent is derived from the accent's
 * luminance (dark accent → light text, light accent → dark text),
 * mirroring how the phone app derives its on-primary color — for
 * buttons, badges and other brand surfaces. Message text is the
 * exception: text on a colored bubble is always white, whatever
 * the accent (see `ON_BUBBLE` below).
 */

import {
  gradientById,
  GRADIENT_VALUE_PREFIX,
  parseGradientValue,
} from "./chatGradients";

/** The default accent: Relay blue. Stored as null = no override. */
export const DEFAULT_ACCENT = "#1E4FD8";

/**
 * Curated preset accents. Saturated mid-tones that all work in both
 * light and dark themes — the luminance-derived `--on-brand` keeps
 * their text readable either way. Near-white and near-black are
 * deliberately absent (a near-white accent would read as washed
 * out; a near-black one would vanish in the dark theme).
 */
export const ACCENT_PRESETS: readonly string[] = [
  DEFAULT_ACCENT, // Relay blue
  "#0F766E", // Teal
  "#15803D", // Green
  "#7C3AED", // Violet
  "#BE185D", // Pink
  "#D97706", // Amber
  "#DC2626", // Red
  "#6F6A59", // Olive
  // Round 71, item 14 — extra solids in Signal's hue families,
  // Relay's own values (NOT Signal's exact hexes). Every one keeps
  // white bubble text readable (contrast vs #FFFFFF ≥ 4.5:1):
  // Forest 5.48, Dusty rose 6.17, Warm gold 5.02, Grey 5.74,
  // Crimson 6.29.
  "#047857", // Forest
  "#9D4459", // Dusty rose
  "#B45309", // Warm gold
  "#6B6560", // Grey
  "#BE123C", // Crimson
];

/**
 * Text on a light accent: near-black, hue-neutral so it reads on
 * any light accent (a tinted dark color could clash with an accent
 * of a different hue).
 */
export const ON_LIGHT_ACCENT = "#111827";

/**
 * Text on a colored message bubble: ALWAYS white, whatever the
 * accent (Kristin's call, round 69 — a light chat color used to
 * flip bubble text dark through the luminance-derived `--on-brand`,
 * so "prompt" read dark-on-amber). `--on-brand` keeps its
 * luminance derivation for buttons, badges and other brand
 * surfaces, where dark-on-light stays the readable choice; only
 * message text is pinned to white. Applies to the app accent and
 * the per-chat color alike — both go through `deriveAccentVars`.
 */
export const ON_BUBBLE = "#FFFFFF";

/**
 * Text on the light brand tint: the existing theme value. The tint
 * is always light, so this dark text always reads.
 */
export const ON_BRAND_TINT = "#001C40";

/**
 * Relative-luminance threshold for choosing the text color on the
 * accent: 0.179 is the point where white and black text have equal
 * WCAG contrast against the background (contrast(white) =
 * 1.05 / (L + 0.05), contrast(black) = (L + 0.05) / 0.05 — equal
 * when L = 0.179). Below it white wins, above it dark wins, so the
 * choice is always the more readable of the two.
 */
const LUMINANCE_THRESHOLD = 0.179;

/** `#RRGGBB` or `#RGB`, case-insensitive, `#` required. */
const HEX_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * Validates a stored accent value (e.g. from localStorage) and
 * normalizes it to uppercase `#RRGGBB`, expanding `#RGB` by
 * doubling each digit. Anything else — null, undefined, a
 * non-string, a missing `#`, the wrong length, non-hex characters —
 * returns null, and the caller falls back to the default accent
 * (no overrides).
 */
export function parseAccentColor(value: unknown): string | null {
  if (typeof value !== "string" || !HEX_PATTERN.test(value)) return null;
  const hex = value.slice(1);
  const full =
    hex.length === 3
      ? hex
          .split("")
          .map((digit) => digit + digit)
          .join("")
      : hex;
  return `#${full.toUpperCase()}`;
}

/**
 * An accent VALUE (round 71, item 14): either a solid hex color or
 * a gradient (`gradient:<id>` — see chatGradients.ts). Stored as one
 * string in `relay.accent` (the app accent) and
 * `relay.chatColor.<id>` (the per-chat override); null = no
 * override (the default accent).
 */
export type AccentValue =
  | { kind: "solid"; hex: string }
  | { kind: "gradient"; id: string };

/**
 * Validates a stored accent value and normalizes it: a hex color
 * becomes `{ kind: "solid", hex }` (uppercase `#RRGGBB`), a
 * `gradient:<id>` with a known id becomes `{ kind: "gradient",
 * id }`. Anything else — null, undefined, a non-string, a bad hex,
 * an unknown gradient id — returns null, and the caller falls back
 * to the default accent.
 */
export function parseAccentValue(value: unknown): AccentValue | null {
  if (typeof value !== "string") return null;
  const hex = parseAccentColor(value);
  if (hex !== null) return { kind: "solid", hex };
  if (value.startsWith(GRADIENT_VALUE_PREFIX)) {
    const gradient = parseGradientValue(value);
    if (gradient !== null) {
      return { kind: "gradient", id: gradient.id };
    }
  }
  return null;
}

/**
 * The stored string for an accent value: the hex itself for a
 * solid, `gradient:<id>` for a gradient. The inverse of
 * `parseAccentValue` (for a parsed value).
 */
export function accentValueString(value: AccentValue): string {
  return value.kind === "solid"
    ? value.hex
    : `${GRADIENT_VALUE_PREFIX}${value.id}`;
}

/**
 * The solid color an accent value reduces to for brand surfaces
 * (buttons, badges, the plain-outgoing bubble): the hex itself for
 * a solid, the gradient's TOP (darker) color for a gradient. A
 * gradient's viewport shading only applies to the thread's own
 * bubbles (ThreadView) — every other surface takes the solid top
 * color, so a gradient accent never makes a button unreadable.
 */
export function accentValueSolidColor(value: AccentValue): string {
  if (value.kind === "solid") return value.hex;
  return gradientById(value.id)?.top ?? DEFAULT_ACCENT;
}

/** The sRGB channel (0–255) linearized for luminance math. */
function linearize(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** Relative luminance (0–1) of an `#RRGGBB` color, WCAG formula. */
function relativeLuminance(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (
    0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
  );
}

/** One channel as a two-digit uppercase hex pair. */
function channelHex(channel: number): string {
  return Math.round(channel).toString(16).padStart(2, "0").toUpperCase();
}

/** The accent darkened for pressed states (each channel × 0.8). */
function pressedShade(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16) * 0.8;
  const g = parseInt(hex.slice(3, 5), 16) * 0.8;
  const b = parseInt(hex.slice(5, 7), 16) * 0.8;
  return `#${channelHex(r)}${channelHex(g)}${channelHex(b)}`;
}

/**
 * The accent mixed 88% toward white: light enough for dark text,
 * still visibly tinted with the accent.
 */
function lightTint(hex: string): string {
  const mix = (channel: number): number => channel + (255 - channel) * 0.88;
  const r = mix(parseInt(hex.slice(1, 3), 16));
  const g = mix(parseInt(hex.slice(3, 5), 16));
  const b = mix(parseInt(hex.slice(5, 7), 16));
  return `#${channelHex(r)}${channelHex(g)}${channelHex(b)}`;
}

/**
 * The CSS variable overrides for the `.app` element for one accent
 * value. `hex` is a stored accent value — a solid `#RRGGBB` or a
 * `gradient:<id>`; a gradient derives from its TOP (darker) color,
 * so brand surfaces stay a solid readable color (the gradient's
 * viewport shading applies only to the thread's own bubbles, in
 * ThreadView). An invalid value falls back to deriving from
 * `DEFAULT_ACCENT` rather than throwing, so a corrupt stored value
 * can never break the theme.
 *
 * Only the brand family is overridden — every other variable keeps
 * its theme.css value, so the accent works identically in light
 * and dark themes. The plain-outgoing pair (`--brand-plain`,
 * round 48) follows the accent as well, so a custom color replaces
 * the plain green too: custom still overrides green/blue.
 */
export function deriveAccentVars(hex: string): Record<string, string> {
  const parsed = parseAccentValue(hex);
  const accent =
    parsed === null ? DEFAULT_ACCENT : accentValueSolidColor(parsed);
  const onBrand =
    relativeLuminance(accent) < LUMINANCE_THRESHOLD
      ? "#FFFFFF"
      : ON_LIGHT_ACCENT;
  return {
    "--brand": accent,
    "--brand-pressed": pressedShade(accent),
    "--brand-tint": lightTint(accent),
    "--on-brand": onBrand,
    "--on-brand-tint": ON_BRAND_TINT,
    "--on-bubble": ON_BUBBLE,
    "--pill-blue": accent,
    "--brand-plain": accent,
    "--brand-plain-pressed": pressedShade(accent),
  };
}
