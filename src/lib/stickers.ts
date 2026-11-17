import type { SyncAttachment } from "./types";
import { isEmojiOnlyMessage } from "./twemoji";

/**
 * The Photos tab is real photos only — no GIFs, no stickers (Kristin,
 * 2026-11-15). GIFs are excluded exactly by MIME type; stickers have
 * no marker in the sync metadata, so they are caught by a heuristic:
 * the phone renders every sticker as a 512px PNG, and stickers are
 * sent with an empty (or emoji-only) message body. A real 512x512
 * square PNG with no caption is also hidden — rare, and accepted.
 *
 * The phone stores width/height NULL for every synced attachment, so
 * the dimensions arm only fires once the file's real dimensions are
 * known — either from the synced metadata (when present) or from the
 * downloaded file (the tile reports dimensions on load, and the
 * download path parses the PNG header). Until then an un-downloaded
 * sticker passes this check; the caller keeps a `stickerIds` set of
 * attachments classified after download and excludes those too.
 */
export function isStickerAttachment(
  attachment: SyncAttachment,
  body: string,
): boolean {
  if ((attachment.fileName ?? "").startsWith("sticker-")) return true;
  const noText = body.trim() === "" || isEmojiOnlyMessage(body);
  return (
    attachment.mimeType === "image/png" &&
    attachment.width === 512 &&
    attachment.height === 512 &&
    noText
  );
}

/**
 * Reads a PNG's pixel dimensions from its IHDR chunk — bytes 16-23
 * of the file (big-endian width then height) — plus the color type
 * (byte 25) and whether the image carries an alpha channel. No
 * decode, no image element: safe to run on a download's bytes
 * without touching the UI thread's media pipeline. Returns null for
 * anything that is not a PNG or is too short to hold an IHDR plus
 * its color-type byte.
 *
 * Color types: 0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGBA. An
 * alpha channel (4 or 6) is the sticker signal a rendered size
 * can't give: a sticker MUST be transparent (it floats on the
 * thread background), while a photo PNG is RGB (2) and a JPEG has
 * no alpha at all. Palette (3) can carry transparency via a tRNS
 * chunk, but the IHDR alone can't tell — it counts as no alpha
 * here (sticker renders are RGBA, not paletted).
 */
export function pngDimensions(bytes: Uint8Array): {
  width: number;
  height: number;
  /** The IHDR color-type byte (0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGBA). */
  colorType: number;
  /** True for color types 4 and 6 (an alpha channel in the IHDR). */
  hasAlpha: boolean;
} | null {
  if (bytes.length < 26) return null;
  // PNG signature.
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  // The first chunk must be IHDR (length 13, type "IHDR").
  if (
    bytes[8] !== 0 ||
    bytes[9] !== 0 ||
    bytes[10] !== 0 ||
    bytes[11] !== 13 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width =
    (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];
  const height =
    (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23];
  const colorType = bytes[25];
  return {
    width,
    height,
    colorType,
    hasAlpha: colorType === 4 || colorType === 6,
  };
}

/**
 * A rendered image's sticker verdict from its dimensions alone (the
 * tile / thread / lightbox `onLoad` path — no bytes in hand yet):
 * a square PNG with no caption is a sticker outright at exactly
 * 512×512, a candidate at any other square size (the byte-level
 * alpha check decides — see `isDownloadedSticker`), and never a
 * sticker otherwise (a non-square image, a non-PNG, or a captioned
 * message). The 512 rule alone missed sticker sets rendered at
 * other sizes; the alpha check catches those without hiding square
 * RGB photos (screenshots are RGB — no alpha).
 */
export function stickerVerdictBySize(
  mimeType: string,
  width: number,
  height: number,
  noText: boolean,
): "sticker" | "maybe" | "no" {
  if (mimeType !== "image/png" || !noText) return "no";
  if (width <= 0 || width !== height) return "no";
  return width === 512 ? "sticker" : "maybe";
}

/**
 * The download-time sticker check: the downloaded bytes of a PNG
 * sent with no caption, whose header says exactly 512x512 — or any
 * square size with an alpha channel. Used when a PNG finishes
 * downloading, before any tile renders it.
 */
export function isDownloadedSticker(
  bytes: Uint8Array,
  mimeType: string,
  body: string,
): boolean {
  if (mimeType !== "image/png") return false;
  const noText = body.trim() === "" || isEmojiOnlyMessage(body);
  if (!noText) return false;
  const dims = pngDimensions(bytes);
  if (dims === null) return false;
  if (dims.width === 512 && dims.height === 512) return true;
  // A square transparent PNG with no caption: a sticker rendered at
  // a size other than 512 (the phone's sticker sets vary). A square
  // RGB PNG — a cropped screenshot — is not one.
  return dims.width === dims.height && dims.hasAlpha;
}
