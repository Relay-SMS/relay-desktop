/**
 * Contact-photo preparation (round 3, item 9): the image a user picks
 * for a contact (the camera badge on the detail pane's avatar) is
 * auto-cropped to a centered square and recompressed to a 512 px
 * JPEG — the same size the phone renders for a contact photo, small
 * enough to ride to the phone in a single `set_contact_photo` frame.
 *
 * No editing UI: no tools, no adjustments, no preview step — the
 * crop is always the centered square. A tiny image is upscaled to
 * 512 px by the canvas draw (the simpler robust behavior — a 48 px
 * photo still becomes a usable avatar); a non-image file fails with
 * a visible message, never a crash.
 *
 * The crop math (`centerSquareCrop`) is pure arithmetic and
 * unit-tested in node (`tests/contactPhoto.test.ts`); the canvas
 * step needs a browser and is device-verified.
 */

/** The contact photo's size: a 512 px square JPEG. */
export const CONTACT_PHOTO_SIZE = 512;

/** JPEG quality for the prepared photo (a 512 px square at 0.85 is typically 20–80 KB). */
export const CONTACT_PHOTO_JPEG_QUALITY = 0.85;

/** The picked file couldn't be decoded as an image (not an image, or a format canvas can't read). */
export const CONTACT_PHOTO_NOT_AN_IMAGE_MESSAGE =
  "That file doesn't look like a photo — pick an image file.";

/** The decode worked but the canvas step failed (a broken webview surface, or an empty blob). */
export const CONTACT_PHOTO_PREPARE_FAILED_MESSAGE =
  "That photo couldn't be prepared — try another image.";

export type PrepareContactPhotoResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; message: string };

/**
 * The centered square crop of a `width` × `height` image: the largest
 * square that fits, centered — the sides are trimmed equally (a
 * landscape photo loses its left/right edges, a portrait photo its
 * top/bottom). Integer coordinates: a 1 px odd-dimension remainder
 * lands on the right/bottom side.
 */
export function centerSquareCrop(
  width: number,
  height: number,
): { x: number; y: number; size: number } {
  const size = Math.max(1, Math.min(width, height));
  return {
    x: Math.floor((width - size) / 2),
    y: Math.floor((height - size) / 2),
    size,
  };
}

/**
 * Prepare a picked file as a contact photo: decode it (honoring EXIF
 * orientation, like the send path), draw the centered square into a
 * 512 px canvas, and return the JPEG bytes. Tiny images upscale —
 * `drawImage` scales the crop to the full canvas, so a small photo
 * still fills the avatar circle.
 */
export async function prepareContactPhoto(
  source: Blob,
): Promise<PrepareContactPhotoResult> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(source, { imageOrientation: "from-image" });
  } catch {
    return { ok: false, message: CONTACT_PHOTO_NOT_AN_IMAGE_MESSAGE };
  }
  try {
    const crop = centerSquareCrop(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = CONTACT_PHOTO_SIZE;
    canvas.height = CONTACT_PHOTO_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { ok: false, message: CONTACT_PHOTO_PREPARE_FAILED_MESSAGE };
    ctx.drawImage(
      bitmap,
      crop.x,
      crop.y,
      crop.size,
      crop.size,
      0,
      0,
      CONTACT_PHOTO_SIZE,
      CONTACT_PHOTO_SIZE,
    );
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(
        (b) => resolve(b),
        "image/jpeg",
        CONTACT_PHOTO_JPEG_QUALITY,
      );
    });
    if (!blob) return { ok: false, message: CONTACT_PHOTO_PREPARE_FAILED_MESSAGE };
    return { ok: true, bytes: new Uint8Array(await blob.arrayBuffer()) };
  } finally {
    bitmap.close();
  }
}
