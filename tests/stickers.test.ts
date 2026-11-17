/**
 * node:test for the sticker helpers in `src/lib/stickers.ts` (pure
 * logic — the tile / download wiring is device-verified). Run with
 * plain node (no test framework in package.json):
 *
 *   node --test tests/stickers.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  isDownloadedSticker,
  isStickerAttachment,
  pngDimensions,
  stickerVerdictBySize,
} from "../src/lib/stickers.ts";
import type { SyncAttachment } from "../src/lib/types.ts";

/**
 * A minimal PNG header (signature + IHDR + bit depth / color type)
 * with the given size. Color type defaults to 2 (RGB, no alpha);
 * 6 is RGBA, 4 grey+alpha, 3 palette.
 */
function pngHeader(
  width: number,
  height: number,
  colorType = 2,
): Uint8Array {
  const bytes = new Uint8Array(26);
  // PNG signature.
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length (13) + type.
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  // Width + height, big-endian.
  bytes[16] = (width >> 24) & 0xff;
  bytes[17] = (width >> 16) & 0xff;
  bytes[18] = (width >> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >> 24) & 0xff;
  bytes[21] = (height >> 16) & 0xff;
  bytes[22] = (height >> 8) & 0xff;
  bytes[23] = height & 0xff;
  // Bit depth (8) + color type.
  bytes[24] = 8;
  bytes[25] = colorType;
  return bytes;
}

function attachment(overrides: Partial<SyncAttachment>): SyncAttachment {
  return {
    id: "a1",
    messageId: "m1",
    mimeType: "image/png",
    fileName: "photo.png",
    sizeBytes: 100,
    width: null,
    height: null,
    durationMs: null,
    localPath: null,
    ...overrides,
  };
}

describe("pngDimensions", () => {
  test("reads width and height from the IHDR chunk", () => {
    assert.deepEqual(pngDimensions(pngHeader(512, 512)), {
      width: 512,
      height: 512,
      colorType: 2,
      hasAlpha: false,
    });
    assert.deepEqual(pngDimensions(pngHeader(800, 600)), {
      width: 800,
      height: 600,
      colorType: 2,
      hasAlpha: false,
    });
  });

  test("reads the color type and alpha flag", () => {
    assert.deepEqual(pngDimensions(pngHeader(256, 256, 6)), {
      width: 256,
      height: 256,
      colorType: 6,
      hasAlpha: true,
    });
    assert.deepEqual(pngDimensions(pngHeader(256, 256, 4)), {
      width: 256,
      height: 256,
      colorType: 4,
      hasAlpha: true,
    });
    // Palette (3) can carry transparency via tRNS, but the IHDR
    // alone can't tell — it counts as no alpha.
    assert.deepEqual(pngDimensions(pngHeader(256, 256, 3)), {
      width: 256,
      height: 256,
      colorType: 3,
      hasAlpha: false,
    });
  });

  test("returns null for non-PNG bytes", () => {
    const jpeg = new Uint8Array(26);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0], 0);
    assert.equal(pngDimensions(jpeg), null);
    assert.equal(pngDimensions(new Uint8Array(26)), null);
  });

  test("returns null for a buffer too short to hold an IHDR", () => {
    assert.equal(pngDimensions(new Uint8Array(0)), null);
    assert.equal(pngDimensions(pngHeader(512, 512).slice(0, 23)), null);
    // 25 bytes hold the IHDR but not the color-type byte.
    assert.equal(pngDimensions(pngHeader(512, 512).slice(0, 25)), null);
  });

  test("returns null when the first chunk is not IHDR", () => {
    const bytes = pngHeader(512, 512);
    // Corrupt the chunk type ("IHDR" -> "IHDX").
    bytes[15] = 0x58;
    assert.equal(pngDimensions(bytes), null);
  });
});

describe("isDownloadedSticker", () => {
  test("a 512x512 PNG with no caption is a sticker", () => {
    assert.equal(
      isDownloadedSticker(pngHeader(512, 512), "image/png", ""),
      true,
    );
  });

  test("a 512x512 PNG with a caption is not a sticker", () => {
    assert.equal(
      isDownloadedSticker(pngHeader(512, 512), "image/png", "look at this"),
      false,
    );
  });

  test("a 512x512 PNG with an emoji-only body is a sticker", () => {
    assert.equal(
      isDownloadedSticker(pngHeader(512, 512), "image/png", "😀"),
      true,
    );
  });

  test("a non-512 PNG is not a sticker", () => {
    assert.equal(
      isDownloadedSticker(pngHeader(800, 600), "image/png", ""),
      false,
    );
  });

  test("a square RGBA PNG at another size is a sticker", () => {
    // A sticker set rendered at 256 (not 512): square + alpha.
    assert.equal(
      isDownloadedSticker(pngHeader(256, 256, 6), "image/png", ""),
      true,
    );
    assert.equal(
      isDownloadedSticker(pngHeader(1024, 1024, 6), "image/png", ""),
      true,
    );
  });

  test("a square RGB PNG at another size is not a sticker", () => {
    // A cropped screenshot: square, but no alpha channel.
    assert.equal(
      isDownloadedSticker(pngHeader(256, 256, 2), "image/png", ""),
      false,
    );
  });

  test("a non-square RGBA PNG is not a sticker", () => {
    assert.equal(
      isDownloadedSticker(pngHeader(800, 600, 6), "image/png", ""),
      false,
    );
  });

  test("a square RGBA PNG with a caption is not a sticker", () => {
    assert.equal(
      isDownloadedSticker(pngHeader(256, 256, 6), "image/png", "look"),
      false,
    );
  });

  test("a non-PNG is not a sticker", () => {
    assert.equal(
      isDownloadedSticker(pngHeader(512, 512), "image/jpeg", ""),
      false,
    );
  });
});

describe("isStickerAttachment", () => {
  test("a sticker- filename is a sticker", () => {
    assert.equal(
      isStickerAttachment(
        attachment({ fileName: "sticker-abc.png" }),
        "a caption",
      ),
      true,
    );
  });

  test("a 512x512 PNG with no caption is a sticker", () => {
    assert.equal(
      isStickerAttachment(attachment({ width: 512, height: 512 }), ""),
      true,
    );
  });

  test("a 512x512 PNG with a caption is not a sticker", () => {
    assert.equal(
      isStickerAttachment(attachment({ width: 512, height: 512 }), "hi"),
      false,
    );
  });

  test("unknown dimensions match no arm", () => {
    assert.equal(isStickerAttachment(attachment({}), ""), false);
  });
});

describe("stickerVerdictBySize", () => {
  test("a 512x512 PNG with no caption is a sticker outright", () => {
    assert.equal(
      stickerVerdictBySize("image/png", 512, 512, true),
      "sticker",
    );
  });

  test("any other square PNG with no caption is a candidate", () => {
    assert.equal(stickerVerdictBySize("image/png", 256, 256, true), "maybe");
    assert.equal(
      stickerVerdictBySize("image/png", 1024, 1024, true),
      "maybe",
    );
  });

  test("a non-square image is never a sticker", () => {
    assert.equal(stickerVerdictBySize("image/png", 800, 600, true), "no");
    assert.equal(stickerVerdictBySize("image/png", 512, 256, true), "no");
  });

  test("a non-PNG is never a sticker", () => {
    assert.equal(
      stickerVerdictBySize("image/jpeg", 512, 512, true),
      "no",
    );
    assert.equal(stickerVerdictBySize("image/gif", 256, 256, true), "no");
  });

  test("a captioned message is never a sticker", () => {
    assert.equal(
      stickerVerdictBySize("image/png", 512, 512, false),
      "no",
    );
    assert.equal(
      stickerVerdictBySize("image/png", 256, 256, false),
      "no",
    );
  });

  test("zero dimensions are never a sticker", () => {
    assert.equal(stickerVerdictBySize("image/png", 0, 0, true), "no");
  });
});
