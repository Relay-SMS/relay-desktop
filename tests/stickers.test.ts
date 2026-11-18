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

/** One PNG chunk: length + type + data + CRC (zero — the parser never checks it). */
function chunk(type: string, data: number[]): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  out[0] = (data.length >> 24) & 0xff;
  out[1] = (data.length >> 16) & 0xff;
  out[2] = (data.length >> 8) & 0xff;
  out[3] = data.length & 0xff;
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  return out;
}

/**
 * A complete minimal PNG: signature + IHDR + the given extra chunks
 * (PLTE / tRNS / IDAT / IEND). `pngHeader` stops at the color-type
 * byte (26 bytes); a real file carries 3 more IHDR data bytes
 * (compression, filter, interlace) + the 4-byte CRC before the next
 * chunk starts at offset 33.
 */
function pngFile(
  width: number,
  height: number,
  colorType: number,
  extra: Uint8Array[],
): Uint8Array {
  const parts = [pngHeader(width, height, colorType), new Uint8Array(7), ...extra];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The phone's 72px sticker shape: palette PNG with a tRNS chunk. */
function paletteStickerPng(
  width: number,
  height: number,
  trns: number[] | null,
): Uint8Array {
  const extra = [chunk("PLTE", [0xff, 0xd9, 0x00])];
  if (trns !== null) extra.push(chunk("tRNS", trns));
  extra.push(chunk("IDAT", []), chunk("IEND", []));
  return pngFile(width, height, 3, extra);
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
    // Palette (3) carries transparency via tRNS — but this buffer
    // is header-only, so there is no tRNS to read and it counts as
    // no alpha. (A full file with a tRNS chunk is tested below.)
    assert.deepEqual(pngDimensions(pngHeader(256, 256, 3)), {
      width: 256,
      height: 256,
      colorType: 3,
      hasAlpha: false,
    });
  });

  test("a palette PNG with a transparent tRNS entry has alpha", () => {
    // The phone's 72px sticker shape: palette + tRNS with a fully
    // transparent entry (the bundled 1f602/1f917 PNGs carry one).
    assert.deepEqual(pngDimensions(paletteStickerPng(72, 72, [0, 255])), {
      width: 72,
      height: 72,
      colorType: 3,
      hasAlpha: true,
    });
    // A partly transparent entry counts too.
    assert.deepEqual(pngDimensions(paletteStickerPng(72, 72, [128])), {
      width: 72,
      height: 72,
      colorType: 3,
      hasAlpha: true,
    });
  });

  test("a palette PNG with an all-opaque tRNS has no alpha", () => {
    assert.deepEqual(pngDimensions(paletteStickerPng(72, 72, [255, 255])), {
      width: 72,
      height: 72,
      colorType: 3,
      hasAlpha: false,
    });
  });

  test("a palette PNG without tRNS has no alpha", () => {
    assert.deepEqual(pngDimensions(paletteStickerPng(72, 72, null)), {
      width: 72,
      height: 72,
      colorType: 3,
      hasAlpha: false,
    });
  });

  test("an RGB PNG with a tRNS chunk has alpha", () => {
    // Grey/RGB tRNS holds one transparent sample value — presence
    // alone means the image has a transparent color.
    const bytes = pngFile(256, 256, 2, [
      chunk("tRNS", [0, 0, 0, 0, 0, 0]),
      chunk("IDAT", []),
      chunk("IEND", []),
    ]);
    assert.deepEqual(pngDimensions(bytes), {
      width: 256,
      height: 256,
      colorType: 2,
      hasAlpha: true,
    });
  });

  test("a tRNS chunk after IDAT is ignored", () => {
    // tRNS must precede IDAT — a late one is not a real chunk.
    const bytes = pngFile(72, 72, 3, [
      chunk("PLTE", [0xff, 0xd9, 0x00]),
      chunk("IDAT", []),
      chunk("tRNS", [0]),
      chunk("IEND", []),
    ]);
    assert.deepEqual(pngDimensions(bytes), {
      width: 72,
      height: 72,
      colorType: 3,
      hasAlpha: false,
    });
  });

  test("a truncated file still reads the IHDR", () => {
    // The buffer ends right after the tRNS chunk header (33 bytes
    // of signature + IHDR, 15 of PLTE chunk, 8 of tRNS length +
    // type) — the tRNS data itself is missing, so the walk stops,
    // the IHDR values still come back, and no alpha is claimed.
    const full = paletteStickerPng(72, 72, [0, 255]);
    const cut = full.slice(0, 56);
    assert.deepEqual(pngDimensions(cut), {
      width: 72,
      height: 72,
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

  test("a 72x72 palette PNG with tRNS transparency is a sticker", () => {
    // The days-old stickers: the phone's 72px renders are paletted
    // with tRNS (the pre-round-16 send path, still the fallback) —
    // square, transparent, no caption.
    assert.equal(
      isDownloadedSticker(paletteStickerPng(72, 72, [0, 255]), "image/png", ""),
      true,
    );
  });

  test("a 72x72 palette PNG without tRNS is not a sticker", () => {
    // An opaque palette PNG: square, but nothing transparent.
    assert.equal(
      isDownloadedSticker(paletteStickerPng(72, 72, null), "image/png", ""),
      false,
    );
  });

  test("a 72x72 palette PNG with tRNS and a caption is not a sticker", () => {
    assert.equal(
      isDownloadedSticker(
        paletteStickerPng(72, 72, [0, 255]),
        "image/png",
        "look at this",
      ),
      false,
    );
  });

  test("a square RGB PNG with tRNS transparency is a sticker", () => {
    const bytes = pngFile(256, 256, 2, [
      chunk("tRNS", [0, 0, 0, 0, 0, 0]),
      chunk("IDAT", []),
      chunk("IEND", []),
    ]);
    assert.equal(isDownloadedSticker(bytes, "image/png", ""), true);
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
