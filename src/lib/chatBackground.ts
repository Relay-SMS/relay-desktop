/**
 * Custom backgrounds per chat (round 71, item 15 — pure, covered
 * by `tests/chatBackground.test.ts`).
 *
 * One localStorage entry per conversation, mirroring `chatColors.ts`
 * (a raw value, absent = no custom background). Two kinds:
 *
 * - Solid color: the stored value IS the color (`#RRGGBB`) — the
 *   same presets the accent picker offers. Rendered as-is, no
 *   overlay (a flat color needs no dimming).
 * - Image: the stored value is `file:<relative path>` — the image
 *   file lives in the app data dir (`chat_backgrounds/<id>.jpg`,
 *   downscaled to max ~1080px on the long edge when picked — see
 *   `chatBackgroundFiles.ts`); localStorage holds only the
 *   reference, never the bytes. Rendered behind the messages with a
 *   dimming overlay over it but under the bubbles (the WhatsApp /
 *   Telegram / Signal standard — the bubbles are opaque so message
 *   text is fine either way; the overlay is for the date separators
 *   and system text that sit directly on the background, and to tame
 *   a busy photo).
 *
 * Brightness: a per-conversation number 0–100 (higher = brighter
 * image = less dimming), stored under its own key next to the
 * background. Absent = the per-theme default (dark 50, light 70 —
 * i.e. a black 50% overlay in dark mode, a white 30% overlay in
 * light mode). Picking a new background resets it to the default;
 * clearing the background clears it too. Only an image background
 * uses it — a solid color ignores it, and the slider is hidden
 * then (and when there is no background).
 *
 * SYNC: local-only per device, like a wallpaper — each device picks
 * its own background for a chat. The per-chat accent syncs; a
 * background image would need an attachment-style transfer plus a
 * new frame, and the phone has not landed a background model
 * (Android item 15 is deciding the same question). The stored
 * representation (`#RRGGBB` / `file:<path>`, brightness 0–100,
 * defaults dark 50 / light 70) is the shape a future sync can map
 * onto. The brightness follows the same local-only decision.
 */
import { parseAccentColor } from "./accent";

/** Storage-key prefix — one key per conversation (see below). */
export const CHAT_BACKGROUND_KEY_PREFIX = "relay.chatBackground.";

/** Storage-key prefix for the per-conversation brightness 0–100. */
export const CHAT_BACKGROUND_BRIGHTNESS_KEY_PREFIX =
  "relay.chatBackgroundBrightness.";

/** Directory (under the app data dir) holding background images. */
export const CHAT_BACKGROUND_DIR = "chat_backgrounds";

/** A background image file, as stored (`file:<relative path>`). */
export const CHAT_BACKGROUND_FILE_PREFIX = "file:";

/** Brightness 0–100: 100 = full brightness (no dimming), 0 = fully
 * dimmed (image nearly invisible). */
export const BRIGHTNESS_MIN = 0;
export const BRIGHTNESS_MAX = 100;

/** Default brightness when nothing is stored: dark mode (a black
 * 50% overlay). */
export const DEFAULT_BRIGHTNESS_DARK = 50;
/** Default brightness when nothing is stored: light mode (a white
 * 30% overlay — a lighter dim than dark mode). */
export const DEFAULT_BRIGHTNESS_LIGHT = 70;

/** The per-theme default brightness for a stored-absent value. */
export function defaultBrightness(dark: boolean): number {
  return dark ? DEFAULT_BRIGHTNESS_DARK : DEFAULT_BRIGHTNESS_LIGHT;
}

/** A parsed background value. */
export type ChatBackground =
  | { kind: "color"; color: string }
  | { kind: "image"; file: string };

/** The localStorage key for one conversation's background. */
export function chatBackgroundStorageKey(conversationId: string): string {
  return `${CHAT_BACKGROUND_KEY_PREFIX}${conversationId}`;
}

/** The localStorage key for one conversation's brightness. */
export function chatBackgroundBrightnessStorageKey(
  conversationId: string,
): string {
  return `${CHAT_BACKGROUND_BRIGHTNESS_KEY_PREFIX}${conversationId}`;
}

/** The relative app-data path for one conversation's image file. */
export function chatBackgroundRelativePath(conversationId: string): string {
  return `${CHAT_BACKGROUND_DIR}/${conversationId}.jpg`;
}

/** The stored value for an image background (`file:<path>`). */
export function chatBackgroundFileValue(relativePath: string): string {
  return `${CHAT_BACKGROUND_FILE_PREFIX}${relativePath}`;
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
 * Parse a stored background value: a `#RRGGBB` is a solid color; a
 * `file:<relative path>` (under `chat_backgrounds/`, no `..`, no
 * absolute path) is an image; anything else is no background.
 */
export function parseChatBackground(value: unknown): ChatBackground | null {
  if (typeof value !== "string" || value === "") return null;
  const color = parseAccentColor(value);
  if (color !== null) return { kind: "color", color };
  if (!value.startsWith(CHAT_BACKGROUND_FILE_PREFIX)) return null;
  const file = value.slice(CHAT_BACKGROUND_FILE_PREFIX.length);
  if (
    !file.startsWith(`${CHAT_BACKGROUND_DIR}/`) ||
    file.includes("..") ||
    file.includes("\\")
  ) {
    return null;
  }
  return { kind: "image", file };
}

/**
 * The conversation's custom background, or null when there is none
 * (absent, or an invalid stored value — the caller falls back to the
 * theme background).
 */
export function getChatBackground(
  conversationId: string,
): ChatBackground | null {
  return parseChatBackground(readStored(chatBackgroundStorageKey(conversationId)));
}

/**
 * Store a background for one conversation: a solid color (`#RRGGBB`)
 * or an image reference (`file:<path>`); null clears it. Picking a
 * background resets the brightness to the per-theme default (the
 * stored brightness is dropped); clearing removes the brightness
 * too. Fail-soft: an unavailable store just doesn't persist.
 */
export function setChatBackground(
  conversationId: string,
  value: string | null,
): void {
  const parsed = value === null ? null : parseChatBackground(value);
  try {
    if (typeof window === "undefined") return;
    const key = chatBackgroundStorageKey(conversationId);
    if (parsed === null) {
      window.localStorage.removeItem(key);
    } else if (parsed.kind === "color") {
      window.localStorage.setItem(key, parsed.color);
    } else {
      window.localStorage.setItem(key, chatBackgroundFileValue(parsed.file));
    }
    // A new (or cleared) background resets the brightness to the
    // per-theme default — the stored override goes away with it.
    window.localStorage.removeItem(
      chatBackgroundBrightnessStorageKey(conversationId),
    );
  } catch {
    // Storage unavailable — the choice just doesn't persist.
  }
}

/** Clear one conversation's custom background (and its brightness). */
export function clearChatBackground(conversationId: string): void {
  setChatBackground(conversationId, null);
}

/**
 * Parse a stored brightness value: an integer 0–100, clamped.
 * Anything unparsable reads as absent (null = the per-theme
 * default applies).
 */
export function parseBrightness(value: unknown): number | null {
  if (typeof value !== "string" || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(
    BRIGHTNESS_MAX,
    Math.max(BRIGHTNESS_MIN, Math.round(n)),
  );
}

/**
 * The conversation's stored brightness override (0–100), or null
 * when none is stored (the per-theme default applies).
 */
export function getChatBrightness(conversationId: string): number | null {
  return parseBrightness(
    readStored(chatBackgroundBrightnessStorageKey(conversationId)),
  );
}

/**
 * Store a brightness override for one conversation (0–100, clamped
 * to an integer). Only meaningful for an image background — the
 * caller hides the slider otherwise. Fail-soft like the rest.
 */
export function setChatBrightness(
  conversationId: string,
  brightness: number,
): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      chatBackgroundBrightnessStorageKey(conversationId),
      String(
        Math.min(
          BRIGHTNESS_MAX,
          Math.max(BRIGHTNESS_MIN, Math.round(brightness)),
        ),
      ),
    );
  } catch {
    // Storage unavailable — the choice just doesn't persist.
  }
}

/** The effective brightness: the stored override, or the per-theme
 * default when none is stored. */
export function effectiveBrightness(
  stored: number | null,
  dark: boolean,
): number {
  return stored ?? defaultBrightness(dark);
}

/**
 * The dimming overlay's opacity (0–1) for a brightness value:
 * brightness 100 = no dimming, 0 = fully dimmed. The overlay color
 * is theme-dependent (black in dark mode, white in light mode) —
 * see `chatBackgroundStyle`.
 */
export function dimOpacity(brightness: number): number {
  return (
    (BRIGHTNESS_MAX - Math.min(BRIGHTNESS_MAX, Math.max(BRIGHTNESS_MIN, brightness))) /
    BRIGHTNESS_MAX
  );
}

/**
 * The CSS for the message-list background for a background value.
 * `imageUrl` is the resolved display URL for an image background
 * (an `asset://` URL — see `chatBackgroundFiles.ts`); it is ignored
 * for a solid color. `brightness` is the stored override (null =
 * per-theme default). Returns undefined when there is no background
 * (the theme background stands).
 *
 * - Image: the image (cover, centered) with the dimming overlay
 *   over it — `linear-gradient(overlay, overlay), url(...)` stacks
 *   the overlay above the image. The overlay sits under the bubbles
 *   (they are children of the list, painted above its own
 *   background), so opaque bubbles and their text are unaffected.
 * - Solid color: the flat color as-is, no overlay.
 */
export function chatBackgroundStyle(
  background: ChatBackground | null,
  imageUrl: string | null,
  brightness: number | null,
  dark: boolean,
): Record<string, string> | undefined {
  if (background === null) return undefined;
  if (background.kind === "color") {
    return { backgroundColor: background.color };
  }
  if (imageUrl === null) return undefined;
  const opacity = dimOpacity(effectiveBrightness(brightness, dark));
  const overlay = dark
    ? `rgba(0, 0, 0, ${opacity})`
    : `rgba(255, 255, 255, ${opacity})`;
  return {
    backgroundImage: `linear-gradient(${overlay}, ${overlay}), url("${imageUrl}")`,
    backgroundSize: "cover",
    backgroundPosition: "center",
  };
}

/**
 * Downscale an image file for use as a background: at most ~1080px
 * on the long edge, JPEG. Returns the bytes, or null when the file
 * cannot be read or decoded (the caller keeps the old background
 * then). DOM-only (canvas) — not covered by the node tests.
 */
export async function downscaleBackgroundImage(
  file: File,
): Promise<Uint8Array | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const longEdge = Math.max(bitmap.width, bitmap.height);
    const scale = longEdge > 1080 ? 1080 / longEdge : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85),
    );
    if (blob === null) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}
