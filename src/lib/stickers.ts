import type { SyncAttachment } from "./types.ts";
import { isEmojiOnlyMessage } from "./twemoji.ts";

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
  // Round B — a .tgs attachment is only ever a sticker.
  if (
    attachment.mimeType === "application/x-tgsticker" ||
    (attachment.fileName ?? "").toLowerCase().endsWith(".tgs")
  ) {
    return true;
  }
  const noText = body.trim() === "" || isEmojiOnlyMessage(body);
  return (
    (attachment.mimeType === "image/png" ||
      attachment.mimeType === "image/webp") &&
    attachment.width === 512 &&
    attachment.height === 512 &&
    noText
  );
}

/**
 * A WebP's header facts (canvas size, alpha + animation flags) —
 * the VP8X/VP8L/VP8 arms `stickerPacks.ts` validates packs with,
 * shared here for the download/tile sticker classification.
 * Animated WebP carries the VP8X animation flag; the thread's
 * plain `<img>` animates it natively (a device check).
 */
export function webpDimensions(bytes: Uint8Array): {
  width: number;
  height: number;
  hasAlpha: boolean;
  animated: boolean;
} | null {
  const ascii = (offset: number, text: string) =>
    bytes.length >= offset + text.length &&
    [...text].every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));
  if (bytes.length < 21 || !ascii(0, "RIFF") || !ascii(8, "WEBP")) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === "VP8X") {
    if (bytes.length < 30) return null;
    const flags = bytes[20];
    return {
      width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)),
      height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)),
      hasAlpha: (flags & 0x10) !== 0,
      animated: (flags & 0x02) !== 0,
    };
  }
  if (chunk === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const packed =
      bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return {
      width: (packed & 0x3fff) + 1,
      height: ((packed >> 14) & 0x3fff) + 1,
      hasAlpha: ((packed >> 28) & 0x01) === 1,
      animated: false,
    };
  }
  if (chunk === "VP8 ") {
    if (bytes.length < 30) return null;
    return {
      width: (bytes[26] | (bytes[27] << 8)) & 0x3fff,
      height: (bytes[28] | (bytes[29] << 8)) & 0x3fff,
      hasAlpha: false,
      animated: false,
    };
  }
  return null;
}

/** Header alpha for a PNG or WebP download (the tile "maybe" arm). */
export function imageHasAlpha(bytes: Uint8Array): boolean {
  return (
    pngDimensions(bytes)?.hasAlpha === true ||
    webpDimensions(bytes)?.hasAlpha === true
  );
}

/**
 * Reads a PNG's pixel dimensions from its IHDR chunk — bytes 16-23
 * of the file (big-endian width then height) — plus the color type
 * (byte 25) and whether the image carries any transparency. No
 * decode, no image element: safe to run on a download's bytes
 * without touching the UI thread's media pipeline. Returns null for
 * anything that is not a PNG or is too short to hold an IHDR plus
 * its color-type byte.
 *
 * Color types: 0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGBA. An
 * alpha channel (4 or 6) is the sticker signal a rendered size
 * can't give: a sticker MUST be transparent (it floats on the
 * thread background), while a photo PNG is RGB (2) and a JPEG has
 * no alpha at all. Palette (3) carries its transparency in a tRNS
 * chunk instead — and the phone's 72px sticker renders ARE paletted
 * with tRNS (the pre-round-16 send path, still the fallback when
 * the vector render fails), so this reads past the IHDR for one:
 * a palette PNG with a non-opaque tRNS entry counts as
 * transparent, and so does a grey/RGB PNG with a tRNS chunk (one
 * transparent sample value). A truncated header-only buffer has no
 * tRNS to read and falls back to the IHDR alone.
 */
export function pngDimensions(bytes: Uint8Array): {
  width: number;
  height: number;
  /** The IHDR color-type byte (0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGBA). */
  colorType: number;
  /**
   * True when the image carries transparency: an alpha channel
   * (color types 4 and 6) or a tRNS chunk with a non-opaque entry.
   */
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
  if (colorType === 4 || colorType === 6) {
    return { width, height, colorType, hasAlpha: true };
  }
  // No alpha channel in the IHDR: transparency can only come from a
  // tRNS chunk (palette, grey, RGB) — see `hasTrnsTransparency`.
  return {
    width,
    height,
    colorType,
    hasAlpha: hasTrnsTransparency(bytes, colorType),
  };
}

/**
 * True when the PNG carries transparency in a tRNS chunk: palette
 * (3) with any entry below opaque, or grey (0) / RGB (2) with a
 * tRNS chunk at all (one transparent sample value). The walk starts
 * after the IHDR chunk (offset 33: signature 8 + length 4 + type 4
 * + data 13 + CRC 4) and stops at the first IDAT — tRNS must
 * precede it — or when the buffer runs out mid-chunk (a truncated
 * header-only buffer simply has no tRNS to read). The chunk bound
 * keeps a hostile file from spinning the walk; tRNS sits right
 * after PLTE, so it is always among the first few chunks.
 */
function hasTrnsTransparency(bytes: Uint8Array, colorType: number): boolean {
  let pos = 33;
  for (let scanned = 0; scanned < 32; scanned++) {
    if (pos + 8 > bytes.length) return false;
    const length =
      (bytes[pos] << 24) |
      (bytes[pos + 1] << 16) |
      (bytes[pos + 2] << 8) |
      bytes[pos + 3];
    // A length with the top bit set reads negative (signed 32-bit)
    // — not a real chunk length, so the walk ends here.
    if (length < 0) return false;
    const isTrns =
      bytes[pos + 4] === 0x74 &&
      bytes[pos + 5] === 0x52 &&
      bytes[pos + 6] === 0x4e &&
      bytes[pos + 7] === 0x53;
    const isIdat =
      bytes[pos + 4] === 0x49 &&
      bytes[pos + 5] === 0x44 &&
      bytes[pos + 6] === 0x41 &&
      bytes[pos + 7] === 0x54;
    const isIend =
      bytes[pos + 4] === 0x49 &&
      bytes[pos + 5] === 0x45 &&
      bytes[pos + 6] === 0x4e &&
      bytes[pos + 7] === 0x44;
    if (isIdat || isIend) return false;
    if (isTrns) {
      // The data must be fully present to judge it.
      if (pos + 12 + length > bytes.length) return false;
      if (colorType === 3) {
        for (let i = 0; i < length; i++) {
          if (bytes[pos + 8 + i] < 255) return true;
        }
        return false;
      }
      // Grey / RGB: the chunk holds one transparent sample value —
      // its presence alone means the image has a transparent color.
      return length > 0;
    }
    // Skip this chunk (length + type + data + CRC); a length that
    // runs past the buffer ends the walk.
    if (pos + 12 + length > bytes.length) return false;
    pos += 12 + length;
  }
  return false;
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
  if ((mimeType !== "image/png" && mimeType !== "image/webp") || !noText) {
    return "no";
  }
  if (width <= 0 || width !== height) return "no";
  return width === 512 ? "sticker" : "maybe";
}

/**
 * The download-time sticker check: the downloaded bytes of a PNG
 * sent with no caption, whose header says exactly 512x512 — or any
 * square size with transparency (an alpha channel or a tRNS chunk).
 * Used when a PNG finishes downloading, before any tile renders it.
 */
export function isDownloadedSticker(
  bytes: Uint8Array,
  mimeType: string,
  body: string,
): boolean {
  if (mimeType !== "image/png" && mimeType !== "image/webp") return false;
  const noText = body.trim() === "" || isEmojiOnlyMessage(body);
  if (!noText) return false;
  const dims =
    mimeType === "image/webp" ? webpDimensions(bytes) : pngDimensions(bytes);
  if (dims === null) return false;
  if (dims.width === 512 && dims.height === 512) return true;
  // A square transparent PNG with no caption: a sticker rendered at
  // a size other than 512 — the 72px renders are paletted with
  // tRNS. A square RGB PNG — a cropped screenshot — is not one.
  return dims.width === dims.height && dims.hasAlpha;
}
