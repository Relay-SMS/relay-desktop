/**
 * Media preparation for sends (Slice 4): a TypeScript port of the
 * phone's MMS prep rules, so the desktop prepares uploads to satisfy
 * the phone's sender — and the phone's guards stay the backstop.
 *
 * The phone's rules, restated (the desktop must mirror them exactly):
 * - Total payload cap: 280 KB, shared across the message's text + all
 *   attachments. The user-facing words are the phone's own string —
 *   the desktop refuses with them verbatim, never its own wording.
 * - Budget split (`MmsAttachmentBudget.partParImage`): the cap minus
 *   text bytes minus non-compressible attachments (video, audio, files
 *   — served first, never compressed), divided by the number of
 *   images; a share below 48 KB is a refusal.
 * - Photos are recompressed to fit: max dimension 1600 → 1024 → 800 px,
 *   JPEG quality 75 → 60 → 45 → 30, first combination fitting the
 *   budget wins; nothing fitting is a refusal, not a silent send.
 * - GIFs are never JPEG-compressed (re-encoding kills the animation):
 *   they shrink by rendition walk, not recompression.
 * - Video is never transcoded: it must fit the remaining budget as-is.
 *
 * The budget math (`partParImage`) is pure arithmetic and unit-tested
 * in node (`tests/mediaPrep.test.ts`); the canvas ladder needs a
 * browser and is device-verified.
 */
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import type { KlipyGif } from "./klipy";
import type { PreparedPhoto } from "./types";

/** The phone's carrier payload cap: 280 KB, shared by text + attachments. */
export const MMS_PAYLOAD_CAP_BYTES = 280 * 1024;
/** A per-image budget share below this is a refusal, not a send. */
export const MIN_IMAGE_BYTES = 48 * 1024;
/**
 * The phone's exact refusal words — the desktop refuses with these
 * verbatim ("only do what the phone does for now").
 */
export const MMS_CAP_MESSAGE =
  "MMS limit reached (280 KB). Remove an attachment or shorten the text.";
/** An undecodable photo (e.g. HEIC, which canvas cannot decode). */
export const PHOTO_PREPARE_FAILED_MESSAGE = "This photo couldn't be prepared.";
/** Every GIF rendition failed to download. */
export const GIF_DOWNLOAD_FAILED_MESSAGE = "This GIF couldn't be downloaded.";

const PHOTO_MAX_DIMS = [1600, 1024, 800];
const PHOTO_JPEG_QUALITIES = [0.75, 0.6, 0.45, 0.3];
const GIF_FETCH_TIMEOUT_MS = 10_000;

/**
 * The phone's `MmsAttachmentBudget.partParImage`: the per-image budget
 * share — the 280 KB cap minus text bytes minus non-compressible
 * attachments, divided by the number of images. The caller refuses
 * when the share is below `MIN_IMAGE_BYTES`. Zero images share
 * nothing (0); a negative share means the text + files alone already
 * exceed the cap.
 */
export function partParImage(
  textBytes: number,
  otherBytes: number,
  imageCount: number,
): number {
  if (imageCount <= 0) return 0;
  return Math.floor(
    (MMS_PAYLOAD_CAP_BYTES - textBytes - otherBytes) / imageCount,
  );
}

/** UTF-8 byte length of a string (what the text costs in the budget). */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** A GIF the send walk settled on: downloaded bytes + wire metadata. */
export interface PreparedGif {
  bytes: Uint8Array;
  mimeType: "image/gif";
  /** Intrinsic size — known only when the MEDIUM rendition won. */
  width: number;
  height: number;
  fileName: string;
}

export type PreparePhotoResult =
  | { ok: true; photo: PreparedPhoto }
  | { ok: false; message: string };

export type PrepareGifResult =
  | { ok: true; gif: PreparedGif }
  | { ok: false; message: string };

/**
 * Prepare one photo for its budget share. A photo already under its
 * share is sent as-is (original bytes and MIME — the phone does the
 * same); otherwise the phone's ladder runs (1600/1024/800 px × JPEG
 * 75/60/45/30, first fit wins). GIFs are never recompressed — they go
 * through as-is when they fit, and are refused when they don't.
 * Returns the cap message when nothing fits, and the prepare-failed
 * message when the file can't be decoded at all.
 */
export async function preparePhoto(
  file: File,
  budgetBytes: number,
): Promise<PreparePhotoResult> {
  const mimeType = file.type || "application/octet-stream";
  // GIFs are never JPEG-compressed: as-is when they fit, refused when
  // they don't. Dimensions come from a decode when possible; unknown
  // dimensions (0) are omitted from the wire entry.
  if (file.type === "image/gif") {
    if (file.size > budgetBytes) {
      return { ok: false, message: MMS_CAP_MESSAGE };
    }
    const dims = await decodeDimensions(file);
    return {
      ok: true,
      photo: { blob: file, mimeType, width: dims?.width ?? 0, height: dims?.height ?? 0 },
    };
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return { ok: false, message: PHOTO_PREPARE_FAILED_MESSAGE };
  }
  try {
    const width = bitmap.width;
    const height = bitmap.height;
    if (file.size <= budgetBytes) {
      return { ok: true, photo: { blob: file, mimeType, width, height } };
    }
    for (const maxDim of PHOTO_MAX_DIMS) {
      for (const quality of PHOTO_JPEG_QUALITIES) {
        const blob = await compressToJpeg(bitmap, maxDim, quality);
        if (blob && blob.size <= budgetBytes) {
          const scale = Math.min(1, maxDim / Math.max(width, height));
          return {
            ok: true,
            photo: {
              blob,
              mimeType: "image/jpeg",
              width: Math.max(1, Math.round(width * scale)),
              height: Math.max(1, Math.round(height * scale)),
            },
          };
        }
      }
    }
    return { ok: false, message: MMS_CAP_MESSAGE };
  } finally {
    bitmap.close();
  }
}

/** Intrinsic dimensions of an image file, or null when undecodable. */
async function decodeDimensions(
  file: File,
): Promise<{ width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const dims = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return dims;
  } catch {
    return null;
  }
}

/** One ladder step: the bitmap scaled to `maxDim` (never upscaled) as a JPEG blob. */
async function compressToJpeg(
  bitmap: ImageBitmap,
  maxDim: number,
  quality: number,
): Promise<Blob | null> {
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0, width, height);
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality);
  });
}

/**
 * Prepare one GIF for its budget share: download the bytes (via
 * `tauri-plugin-http` — Rust-side fetch, no CORS question; the
 * desktop is the client making the call, per Klipy's
 * direct-client-side-call rule) and walk the renditions exactly like
 * the phone's download: MEDIUM → SMALL → EXTRA-SMALL, first rendition
 * fitting the budget wins. Dimensions are known only for the MEDIUM
 * rendition (the GIF's own); smaller renditions omit them.
 */
export async function prepareGif(
  gif: KlipyGif,
  budgetBytes: number,
): Promise<PrepareGifResult> {
  const candidates: { url: string; width: number; height: number }[] = [];
  const seen = new Set<string>();
  for (const candidate of [
    { url: gif.downloadUrl, width: gif.width, height: gif.height },
    { url: gif.thumbnailUrl, width: 0, height: 0 },
    { url: gif.xsUrl, width: 0, height: 0 },
  ]) {
    if (candidate.url.length === 0 || seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    candidates.push(candidate);
  }
  let downloadedAny = false;
  for (const candidate of candidates) {
    const bytes = await fetchBytes(candidate.url);
    if (bytes === null) continue;
    downloadedAny = true;
    if (bytes.length <= budgetBytes) {
      return {
        ok: true,
        gif: {
          bytes,
          mimeType: "image/gif",
          width: candidate.width,
          height: candidate.height,
          fileName: `${gif.id}.gif`,
        },
      };
    }
  }
  return {
    ok: false,
    message: downloadedAny ? MMS_CAP_MESSAGE : GIF_DOWNLOAD_FAILED_MESSAGE,
  };
}

async function fetchBytes(url: string): Promise<Uint8Array | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(
    () => controller.abort(),
    GIF_FETCH_TIMEOUT_MS,
  );
  try {
    const response = await tauriFetch(url, {
      method: "GET",
      signal: controller.signal,
    });
    if (response.status !== 200) return null;
    return new Uint8Array(await response.arrayBuffer());
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * SHA-256 of `bytes` as lowercase hex, via `crypto.subtle`. Returns
 * null when the webview offers no `crypto.subtle` — the caller falls
 * back to size-only verification for downloads (a device check), and
 * refuses uploads (the phone requires the digest in the start frame).
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  try {
    if (
      typeof crypto === "undefined" ||
      !crypto.subtle ||
      typeof crypto.subtle.digest !== "function"
    ) {
      return null;
    }
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}
