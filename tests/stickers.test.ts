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
} from "../src/lib/stickers.ts";
import type { SyncAttachment } from "../src/lib/types.ts";

/** A minimal PNG header (signature + IHDR) with the given size. */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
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
    });
    assert.deepEqual(pngDimensions(pngHeader(800, 600)), {
      width: 800,
      height: 600,
    });
  });

  test("returns null for non-PNG bytes", () => {
    const jpeg = new Uint8Array(24);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0], 0);
    assert.equal(pngDimensions(jpeg), null);
    assert.equal(pngDimensions(new Uint8Array(24)), null);
  });

  test("returns null for a buffer too short to hold an IHDR", () => {
    assert.equal(pngDimensions(new Uint8Array(0)), null);
    assert.equal(pngDimensions(pngHeader(512, 512).slice(0, 23)), null);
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
