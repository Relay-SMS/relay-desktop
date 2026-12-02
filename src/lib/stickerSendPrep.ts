/**
 * Pack-sticker send preparation, Round B (desktop) — resolve one
 * staged pack sticker to the bytes + wire metadata the media send
 * uploads through the phone.
 *
 * The decision mirrors mobile's `StickerSendPlan`:
 * - Plain MMS: carriers expect `image/png` and non-Relay apps may
 *   not render WebP/APNG/TGS — a WebP (static or animated) and a
 *   `.tgs` are rendered to a first-frame PNG here; a PNG/APNG goes
 *   as-is (an APNG is a PNG to every other app, animated in Relay).
 * - E2E (Relay-to-Relay): the ORIGINAL file goes untouched — WebP,
 *   APNG or TGS — so the animation survives; the phone's E2E media
 *   path encrypts it per-file.
 * Either way the file name keeps the `sticker-` prefix, and the
 * wire entry additionally carries `sticker_pack_id` /
 * `sticker_file` / `sticker_emoji` so the phone can apply its own
 * sticker send plan (first-frame conversion, pack offer) — see
 * the contract note in `sync.ts`. A sticker is never
 * JPEG-compressed: that would destroy its transparency.
 */
import {
  parseTgs,
  stickerImageInfo,
  stickerMimeType,
  stickerSendFileName,
} from "./stickerPacks";
import { readStickerBytes } from "./stickerPackStore";
import type { PackStickerRef } from "./types";

export type PreparedPackSticker =
  | {
      ok: true;
      bytes: Uint8Array;
      mimeType: string;
      fileName: string;
      width: number;
      height: number;
    }
  | { ok: false; message: string };

const SEND_FAILED = "This sticker couldn't be prepared to send.";

export async function preparePackSticker(
  ref: PackStickerRef,
  encrypted: boolean,
): Promise<PreparedPackSticker> {
  const bytes = await readStickerBytes(ref.packId, ref.file);
  if (bytes === null || bytes.length === 0) {
    return { ok: false, message: SEND_FAILED };
  }
  const info = await stickerImageInfo(bytes);
  if (info === null) return { ok: false, message: SEND_FAILED };
  if (encrypted || info.format === "png") {
    return {
      ok: true,
      bytes,
      mimeType: stickerMimeType(ref.file),
      fileName: stickerSendFileName(ref.file),
      width: info.width,
      height: info.height,
    };
  }
  // Plain MMS, WebP or TGS: first frame as PNG.
  const png =
    info.format === "tgs"
      ? await tgsFirstFramePng(bytes)
      : await rasterFirstFramePng(bytes);
  if (png === null) return { ok: false, message: SEND_FAILED };
  return {
    ok: true,
    bytes: png,
    mimeType: "image/png",
    fileName: stickerSendFileName(ref.file, true),
    width: info.width,
    height: info.height,
  };
}

/** Decode a WebP (first frame when animated) and re-encode as PNG. */
async function rasterFirstFramePng(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart]));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return null;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/png");
    });
    return blob === null ? null : new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Render a `.tgs` first frame to PNG through lottie-web's canvas
 * renderer (loaded on demand — the player is a large bundle the
 * sticker tab also loads lazily). The animation data is the
 * gunzipped Lottie JSON; nothing is fetched.
 */
async function tgsFirstFramePng(bytes: Uint8Array): Promise<Uint8Array | null> {
  const parsed = await parseTgs(bytes);
  if (parsed === null) return null;
  try {
    const lottie = (await import("lottie-web")).default;
    const canvas = document.createElement("canvas");
    canvas.width = parsed.width;
    canvas.height = parsed.height;
    const animation = lottie.loadAnimation({
      container: canvas,
      renderer: "canvas",
      loop: false,
      autoplay: false,
      animationData: parsed.animation,
      rendererSettings: { context: canvas.getContext("2d") ?? undefined },
    });
    animation.goToAndStop(0, true);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/png");
    });
    animation.destroy();
    return blob === null ? null : new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}
