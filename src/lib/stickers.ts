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
 * of the file (big-endian width then height). No decode, no image
 * element: safe to run on a download's bytes without touching the
 * UI thread's media pipeline. Returns null for anything that is not
 * a PNG or is too short to hold an IHDR.
 */
export function pngDimensions(bytes: Uint8Array): {
  width: number;
  height: number;
} | null {
  if (bytes.length < 24) return null;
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
  return { width, height };
}

/**
 * The download-time sticker check: the downloaded bytes of a PNG
 * sent with no caption, whose header says exactly 512x512. Used
 * when a PNG finishes downloading, before any tile renders it.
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
  return dims !== null && dims.width === 512 && dims.height === 512;
}
