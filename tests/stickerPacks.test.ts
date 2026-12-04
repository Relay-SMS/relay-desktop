/**
 * node:test for the sticker-pack logic in `src/lib/stickerPacks.ts`
 * (pure logic — persistence, dialogs and rendering are
 * device-verified). Run with plain node:
 *
 *   node --test tests/stickerPacks.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHmac, hkdfSync } from "node:crypto";
import {
  assembleFromImages,
  assembleFromSignal,
  assembleFromZip,
  buildZip,
  classifyPackLink,
  decryptSignalAttachment,
  deriveSignalKeys,
  hexToBytes,
  hideSignalPackLink,
  manifestForPack,
  MAX_STICKERS_PER_PACK,
  mergeSyncedPacks,
  orderStickerPacks,
  packImportErrorMessage,
  parseRelayManifest,
  parseSignalManifestProto,
  parseSignalPackMessage,
  parseStickerPackFileChunk,
  parseStickerPacksFrame,
  readZipEntries,
  relayManifestBytes,
  sortStickerPacks,
  stickerImageInfo,
  stickerPackSections,
  stickerSendFileName,
  validateStickerImage,
  type StickerPackMeta,
} from "../src/lib/stickerPacks.ts";
import {
  isDownloadedSticker,
  isStickerAttachment,
  stickerVerdictBySize,
} from "../src/lib/stickers.ts";
import type { SyncAttachment } from "../src/lib/types.ts";

/** A minimal PNG: signature + IHDR (+ optional extra chunks). */
function pngBytes(
  width: number,
  height: number,
  colorType = 6,
  extraChunks: [string, number[]][] = [],
): Uint8Array {
  const chunk = (type: string, data: number[]): number[] => [
    (data.length >> 24) & 0xff,
    (data.length >> 16) & 0xff,
    (data.length >> 8) & 0xff,
    data.length & 0xff,
    ...[...type].map((c) => c.charCodeAt(0)),
    ...data,
    0, 0, 0, 0,
  ];
  const ihdr = [
    (width >> 24) & 0xff, (width >> 16) & 0xff, (width >> 8) & 0xff, width & 0xff,
    (height >> 24) & 0xff, (height >> 16) & 0xff, (height >> 8) & 0xff, height & 0xff,
    8, colorType, 0, 0, 0,
  ];
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk("IHDR", ihdr),
    ...extraChunks.flatMap(([type, data]) => chunk(type, data)),
    ...chunk("IDAT", []),
    ...chunk("IEND", []),
  ]);
}

/** A minimal VP8X WebP header with the given flags (alpha 0x10, anim 0x02). */
function webpBytes(width: number, height: number, flags: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([..."RIFF"].map((c) => c.charCodeAt(0)), 0);
  bytes.set([..."WEBP"].map((c) => c.charCodeAt(0)), 8);
  bytes.set([..."VP8X"].map((c) => c.charCodeAt(0)), 12);
  bytes[20] = flags;
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream("gzip");
  const writer = stream.writable.getWriter();
  void writer.write(bytes as BufferSource);
  void writer.close();
  const chunks: Uint8Array[] = [];
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

async function tgsBytes(width = 512, height = 512): Promise<Uint8Array> {
  const json = JSON.stringify({
    v: "5.7.4",
    fr: 60,
    ip: 0,
    op: 60,
    w: width,
    h: height,
    layers: [{ ty: 4 }],
  });
  return gzip(new TextEncoder().encode(json));
}

describe("validateStickerImage", () => {
  test("accepts a 512px transparent PNG and WebP", async () => {
    assert.equal(await validateStickerImage(pngBytes(512, 512)), null);
    assert.equal(await validateStickerImage(pngBytes(512, 300)), null);
    assert.equal(await validateStickerImage(webpBytes(512, 512, 0x10)), null);
  });

  test("accepts animated WebP, APNG and TGS", async () => {
    assert.equal(
      await validateStickerImage(webpBytes(512, 512, 0x10 | 0x02)),
      null,
    );
    const apng = pngBytes(512, 512, 6, [["acTL", [0, 0, 0, 2, 0, 0, 0, 0]]]);
    assert.equal(await validateStickerImage(apng), null);
    assert.equal((await stickerImageInfo(apng))?.animated, true);
    assert.equal(await validateStickerImage(await tgsBytes()), null);
  });

  test("rejects opaque, wrong-sized, oversized and foreign files", async () => {
    assert.equal(
      await validateStickerImage(pngBytes(512, 512, 2)),
      "not_transparent",
    );
    assert.equal(
      await validateStickerImage(webpBytes(512, 512, 0)),
      "not_transparent",
    );
    assert.equal(
      await validateStickerImage(pngBytes(256, 256)),
      "bad_dimensions",
    );
    const big = new Uint8Array(300 * 1024 + 1);
    big.set(pngBytes(512, 512));
    assert.equal(await validateStickerImage(big), "too_large");
    assert.equal(
      await validateStickerImage(new Uint8Array([0xff, 0xd8, 0xff])),
      "unsupported",
    );
    // .webm is paused — never a sticker.
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
    assert.equal(await validateStickerImage(webm), "unsupported");
  });

  test("allowOpaque waives transparency only (the Signal-link rule)", async () => {
    assert.equal(
      await validateStickerImage(pngBytes(512, 512, 2), {
        allowOpaque: true,
      }),
      null,
    );
    assert.equal(
      await validateStickerImage(webpBytes(512, 512, 0), {
        allowOpaque: true,
      }),
      null,
    );
    // Every other rule still applies to an opaque sticker.
    assert.equal(
      await validateStickerImage(pngBytes(256, 256, 2), {
        allowOpaque: true,
      }),
      "bad_dimensions",
    );
  });
});

describe("assembleFromImages / assembleFromZip", () => {
  test("loose images assemble in name order with renamed files", async () => {
    const result = await assembleFromImages(
      new Map([
        ["b.png", pngBytes(512, 512)],
        ["a.webp", webpBytes(512, 400, 0x10)],
        ["notes.txt", new Uint8Array([1, 2, 3])],
        ["clip.webm", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])],
      ]),
      "Cats",
      null,
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.title, "Cats");
      assert.deepEqual(
        result.pack.meta.items.map((i) => i.file),
        ["0.webp", "1.png"],
      );
      assert.equal(result.pack.meta.coverFile, "0.webp");
    }
  });

  test("a Relay manifest zip round-trips through buildZip", async () => {
    const meta: StickerPackMeta = {
      id: "11111111-2222-3333-4444-555555555555",
      title: "Dogs",
      author: "Sam",
      coverFile: "1.png",
      source: "imported",
      createdAt: 1,
      items: [
        { file: "0.png", emoji: "🐶", sizeBytes: 0 },
        { file: "1.png", emoji: "🐕", sizeBytes: 0 },
      ],
    };
    const zip = buildZip(
      new Map<string, Uint8Array>([
        ["manifest.json", relayManifestBytes(manifestForPack(meta))],
        ["0.png", pngBytes(512, 512)],
        ["1.png", pngBytes(512, 512)],
      ]),
    );
    const entries = await readZipEntries(zip);
    assert.equal(entries?.size, 3);
    const result = await assembleFromZip(zip, "dogs.zip");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.id, meta.id);
      assert.equal(result.pack.meta.title, "Dogs");
      assert.equal(result.pack.titleIsDerived, false);
      assert.equal(result.pack.meta.author, "Sam");
      assert.equal(result.pack.meta.coverFile, "1.png");
      assert.equal(result.pack.meta.items[1].emoji, "🐕");
    }
  });

  test("a bare-image zip takes its title from the file name", async () => {
    const zip = buildZip(
      new Map<string, Uint8Array>([["x.png", pngBytes(512, 512)]]),
    );
    const result = await assembleFromZip(zip, "my cats.zip");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.title, "my cats");
      // Nameless pack: flagged so the import UI offers the name
      // field prefilled with the derived title before installing.
      assert.equal(result.pack.titleIsDerived, true);
    }
  });

  test("a Relay zip with a blank manifest title is a nameless pack", async () => {
    const zip = buildZip(
      new Map<string, Uint8Array>([
        [
          "manifest.json",
          relayManifestBytes({
            format: "relay-sticker-pack",
            version: 1,
            title: "  ",
            stickers: [{ file: "0.png", emoji: "😂" }],
          }),
        ],
        ["0.png", pngBytes(512, 512)],
      ]),
    );
    const result = await assembleFromZip(zip, "stickers-png-1.zip");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.title, "stickers-png-1");
      assert.equal(result.pack.titleIsDerived, true);
    }
  });

  test("a bare-image zip ignores non-image files silently", async () => {
    const zip = buildZip(
      new Map<string, Uint8Array>([
        ["readme.txt", new TextEncoder().encode("thanks for downloading")],
        ["cat.webp", webpBytes(512, 512, 0x10)],
        ["LICENSE", new TextEncoder().encode("MIT")],
        [".DS_Store", new Uint8Array([0, 1, 2])],
        ["__MACOSX/._cat.webp", new Uint8Array([0, 5, 22, 7])],
        ["dog.png", pngBytes(512, 512)],
        ["notes.md", new TextEncoder().encode("# hi")],
      ]),
    );
    const result = await assembleFromZip(zip, "pets.zip");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.title, "pets");
      assert.deepEqual(
        result.pack.meta.items.map((i) => i.file),
        ["0.webp", "1.png"],
      );
    }
  });

  test("a Relay zip ignores a readme beside its manifest", async () => {
    const zip = buildZip(
      new Map<string, Uint8Array>([
        [
          "manifest.json",
          relayManifestBytes({
            format: "relay-sticker-pack",
            version: 1,
            title: "Cats",
            stickers: [{ file: "0.webp", emoji: "😂" }],
          }),
        ],
        ["readme.txt", new TextEncoder().encode("hello")],
        ["0.webp", webpBytes(512, 512, 0x10)],
      ]),
    );
    const result = await assembleFromZip(zip, "cats.zip");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.title, "Cats");
      assert.equal(result.pack.meta.items.length, 1);
    }
  });

  test("a foreign manifest beside images is ignored and the images import", async () => {
    const zip = buildZip(
      new Map<string, Uint8Array>([
        [
          "manifest.json",
          new TextEncoder().encode('{"name":"someone elses pack format"}'),
        ],
        ["readme.txt", new TextEncoder().encode("hello")],
        ["cat.webp", webpBytes(512, 512, 0x10)],
      ]),
    );
    const result = await assembleFromZip(zip, "cats.zip");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.title, "cats");
      assert.deepEqual(
        result.pack.meta.items.map((i) => i.file),
        ["0.webp"],
      );
    }
  });

  test("a zip of only non-images has no valid sticker", async () => {
    const zip = buildZip(
      new Map<string, Uint8Array>([
        ["readme.txt", new TextEncoder().encode("hello")],
        ["LICENSE", new TextEncoder().encode("MIT")],
      ]),
    );
    assert.deepEqual(await assembleFromZip(zip, "empty.zip"), {
      ok: false,
      code: "no_valid",
    });
  });

  test("extensionless sticker images in a zip import by content", async () => {
    // A Signal pack zip names stickers by id, with no extension.
    const zip = buildZip(
      new Map<string, Uint8Array>([
        ["0", webpBytes(512, 512, 0x10)],
        ["1", pngBytes(512, 512)],
        ["readme.txt", new TextEncoder().encode("hi")],
      ]),
    );
    const result = await assembleFromZip(zip, "signal.zip");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(
        result.pack.meta.items.map((i) => i.file),
        ["0.webp", "1.png"],
      );
    }
  });

  test("opaque stickers are rejected from own images and ZIPs", async () => {
    // Own images keep the transparency rule…
    assert.deepEqual(
      await assembleFromImages(
        new Map([["opaque.png", pngBytes(512, 512, 2)]]),
        "Opaque",
        null,
      ),
      { ok: false, code: "not_transparent" },
    );
    // …and so does a Relay-manifest ZIP.
    const zip = buildZip(
      new Map<string, Uint8Array>([
        [
          "manifest.json",
          relayManifestBytes({
            format: "relay-sticker-pack",
            version: 1,
            title: "Opaque",
            stickers: [{ file: "0.webp", emoji: "😀" }],
          }),
        ],
        ["0.webp", webpBytes(512, 512, 0)],
      ]),
    );
    assert.deepEqual(await assembleFromZip(zip, "opaque.zip"), {
      ok: false,
      code: "not_transparent",
    });
  });

  test("the pack limit is 200 stickers", async () => {
    assert.equal(MAX_STICKERS_PER_PACK, 200);
    assert.equal(
      packImportErrorMessage("too_many"),
      "This pack has more than 200 stickers.",
    );
    const images = (count: number): Map<string, Uint8Array> =>
      new Map(
        Array.from(
          { length: count },
          (_, i): [string, Uint8Array] => [
            `s${String(i).padStart(3, "0")}.png`,
            pngBytes(512, 512),
          ],
        ),
      );
    const atLimit = await assembleFromImages(images(200), "Full", null);
    assert.equal(atLimit.ok, true);
    if (atLimit.ok) assert.equal(atLimit.pack.meta.items.length, 200);
    assert.deepEqual(await assembleFromImages(images(201), "Over", null), {
      ok: false,
      code: "too_many",
    });
  });

  test("a manifest naming a missing file is invalid", async () => {
    const zip = buildZip(
      new Map<string, Uint8Array>([
        [
          "manifest.json",
          relayManifestBytes({
            format: "relay-sticker-pack",
            version: 1,
            title: "Broken",
            stickers: [{ file: "gone.png", emoji: "😀" }],
          }),
        ],
      ]),
    );
    const result = await assembleFromZip(zip, "broken.zip");
    assert.deepEqual(result, { ok: false, code: "invalid" });
  });

  test("the normalizer rescues a wrong-sized static sticker", async () => {
    const result = await assembleFromImages(
      new Map([["big.png", pngBytes(1024, 1024)]]),
      "Big",
      null,
      async () => ({ bytes: webpBytes(512, 512, 0x10), format: "webp" }),
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.items[0].file, "0.webp");
    }
  });

  test("an animated sticker is never normalized (flattened)", async () => {
    let called = false;
    const result = await assembleFromImages(
      new Map([["anim.webp", webpBytes(256, 256, 0x10 | 0x02)]]),
      "Anim",
      null,
      async () => {
        called = true;
        return { bytes: webpBytes(512, 512, 0x10), format: "webp" };
      },
    );
    assert.equal(called, false);
    assert.deepEqual(result, { ok: false, code: "bad_dimensions" });
  });

  test("parseRelayManifest rejects foreign shapes", () => {
    assert.equal(
      parseRelayManifest(new TextEncoder().encode('{"title":1}')),
      null,
    );
    assert.equal(parseRelayManifest(new Uint8Array([0xff, 0xfe])), null);
  });
});

describe("pack links + Signal crypto", () => {
  const packId = "0123456789abcdef0123456789abcdef";
  const packKey = "ab".repeat(32);

  test("classifies Signal, Telegram and unknown links", () => {
    assert.deepEqual(
      classifyPackLink(
        `https://signal.art/addstickers/#pack_id=${packId}&pack_key=${packKey}`,
      ),
      { kind: "signal", packId, packKeyHex: packKey },
    );
    assert.deepEqual(
      classifyPackLink(`sgnl://addstickers/?pack_id=${packId}&pack_key=${packKey}`),
      { kind: "signal", packId, packKeyHex: packKey },
    );
    assert.equal(
      classifyPackLink("https://t.me/addstickers/Cats").kind,
      "telegram",
    );
    assert.equal(classifyPackLink("https://example.com").kind, "unknown");
    assert.equal(
      classifyPackLink("https://signal.art/addstickers/#pack_id=xyz").kind,
      "unknown",
    );
  });

  test("parses Relay pack messages and hides the install link", () => {
    const link = `https://signal.art/addstickers/#pack_id=${packId}&pack_key=${packKey}`;
    assert.deepEqual(parseSignalPackMessage(`Cats and Dogs\n${link}`), {
      title: "Cats and Dogs",
      packId,
      packKeyHex: packKey,
    });
    assert.equal(
      hideSignalPackLink(`Cats and Dogs\n${link}`),
      "🏷️ Sticker pack: Cats and Dogs",
    );
    assert.deepEqual(parseSignalPackMessage(link), {
      title: null,
      packId,
      packKeyHex: packKey,
    });
    assert.equal(hideSignalPackLink(link), "🏷️ Sticker pack");
    const prose = `here is that pack ${link} enjoy`;
    assert.equal(parseSignalPackMessage(prose), null);
    assert.equal(hideSignalPackLink(prose), prose);
  });

  test("decrypts a Signal attachment blob (HKDF + AES-CBC + HMAC)", async () => {
    const keyBytes = hexToBytes(packKey);
    assert.ok(keyBytes);
    // Independent construction with node:crypto — the same scheme
    // mobile implements: HKDF-SHA256, salt 32 zero bytes, info
    // "Sticker Pack", 64 bytes out (AES key + HMAC key).
    const okm = new Uint8Array(
      hkdfSync("sha256", keyBytes, new Uint8Array(32), "Sticker Pack", 64),
    );
    const iv = new Uint8Array(16).fill(7);
    const plaintext = new TextEncoder().encode("manifest bytes here");
    const cipher = createCipheriv("aes-256-cbc", okm.subarray(0, 32), iv);
    const ciphertext = new Uint8Array(
      Buffer.concat([cipher.update(plaintext), cipher.final()]),
    );
    const signed = new Uint8Array(iv.length + ciphertext.length);
    signed.set(iv);
    signed.set(ciphertext, iv.length);
    const mac = new Uint8Array(
      createHmac("sha256", okm.subarray(32, 64)).update(signed).digest(),
    );
    const blob = new Uint8Array(signed.length + mac.length);
    blob.set(signed);
    blob.set(mac, signed.length);

    const keys = await deriveSignalKeys(keyBytes);
    assert.ok(keys);
    assert.deepEqual(await decryptSignalAttachment(blob, keys), plaintext);
    const tampered = new Uint8Array(blob);
    tampered[20] ^= 0xff;
    assert.equal(await decryptSignalAttachment(tampered, keys), null);
  });

  test("parses the Signal manifest protobuf and assembles", async () => {
    const varint = (n: number): number[] => {
      const out: number[] = [];
      let value = n;
      do {
        let byte = value & 0x7f;
        value >>= 7;
        if (value > 0) byte |= 0x80;
        out.push(byte);
      } while (value > 0);
      return out;
    };
    const field = (num: number, data: Uint8Array): number[] => [
      ...varint(num * 8 + 2),
      ...varint(data.length),
      ...data,
    ];
    const sticker = (id: number, emoji: string): Uint8Array =>
      new Uint8Array([
        ...varint(1 * 8),
        ...varint(id),
        ...field(2, new TextEncoder().encode(emoji)),
      ]);
    const proto = new Uint8Array([
      ...field(1, new TextEncoder().encode("Signal Cats")),
      ...field(2, new TextEncoder().encode("Ann")),
      ...field(3, sticker(2, "🐱")),
      ...field(4, sticker(1, "😺")),
      ...field(4, sticker(2, "🐱")),
    ]);
    const manifest = parseSignalManifestProto(proto);
    assert.ok(manifest);
    assert.equal(manifest.title, "Signal Cats");
    assert.equal(manifest.author, "Ann");
    assert.equal(manifest.coverId, 2);
    assert.deepEqual(manifest.stickerIds, [1, 2]);

    const result = await assembleFromSignal(
      packId,
      manifest,
      new Map([
        [1, webpBytes(512, 512, 0x10)],
        [2, pngBytes(512, 512)],
      ]),
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.pack.meta.id, packId);
      assert.equal(result.pack.meta.coverFile, "2.png");
      assert.equal(result.pack.meta.items[0].emoji, "😺");
    }
  });

  test("a Signal pack may carry opaque stickers", async () => {
    const result = await assembleFromSignal(
      packId,
      {
        title: "Opaque Cats",
        author: null,
        stickerIds: [1, 2],
        emojiById: new Map([
          [1, "😺"],
          [2, "🐱"],
        ]),
        coverId: 1,
      },
      new Map([
        [1, pngBytes(512, 512, 2)],
        [2, webpBytes(512, 512, 0)],
      ]),
    );
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.pack.meta.items.length, 2);
  });
});

describe("pack sync wire + merge", () => {
  const synced = {
    id: "pack-1",
    title: "Synced",
    author: "Phone",
    cover_file: "0.webp",
    created_at: 5,
    stickers: [
      { file: "0.webp", emoji: "😀", size_bytes: 10, sha256: "aa" },
      { file: "../evil.webp", emoji: "😀", size_bytes: 10 },
      { file: "clip.webm", emoji: "😀", size_bytes: 10 },
    ],
  };

  test("parses a snapshot, dropping hostile/unsupported entries", () => {
    const packs = parseStickerPacksFrame({ packs: [synced] });
    assert.equal(packs?.length, 1);
    assert.equal(packs?.[0].items.length, 1);
    assert.equal(packs?.[0].coverFile, "0.webp");
    assert.equal(parseStickerPacksFrame({}), null);
  });

  test("parses a file chunk and rejects bad components", () => {
    assert.deepEqual(
      parseStickerPackFileChunk({
        pack_id: "pack-1",
        file: "0.webp",
        offset: 0,
        data_base64url: "AA",
        final: true,
        sha256: "aa",
        size_bytes: 1,
      }),
      {
        packId: "pack-1",
        file: "0.webp",
        offset: 0,
        dataBase64url: "AA",
        final: true,
        sha256: "aa",
        sizeBytes: 1,
      },
    );
    assert.equal(
      parseStickerPackFileChunk({
        pack_id: "../x",
        file: "0.webp",
        offset: 0,
        data_base64url: "AA",
      }),
      null,
    );
  });

  test("merge: tombstones hold, phone removals leave, locals stay", () => {
    const local: StickerPackMeta[] = [
      {
        id: "mine",
        title: "Mine",
        author: null,
        coverFile: "0.png",
        source: "imported",
        createdAt: 1,
        items: [{ file: "0.png", emoji: "😀", sizeBytes: 1 }],
      },
      {
        id: "gone",
        title: "Gone",
        author: null,
        coverFile: "0.png",
        source: "phone",
        createdAt: 1,
        items: [{ file: "0.png", emoji: "😀", sizeBytes: 1 }],
      },
    ];
    const snapshot = parseStickerPacksFrame({ packs: [synced] }) ?? [];
    const merged = mergeSyncedPacks(local, [], snapshot);
    assert.deepEqual(
      merged.packs.map((p) => p.id).sort(),
      ["mine", "pack-1"],
    );
    assert.deepEqual(merged.removedPackIds, ["gone"]);
    const tombstoned = mergeSyncedPacks(local, ["pack-1"], snapshot);
    assert.deepEqual(
      tombstoned.packs.map((p) => p.id),
      ["mine"],
    );
  });

  test("packs sort alphabetically, case-insensitive", () => {
    assert.deepEqual(
      sortStickerPacks([{ title: "banana" }, { title: "Apple" }, { title: "cherry" }]).map(
        (p) => p.title,
      ),
      ["Apple", "banana", "cherry"],
    );
  });

  test("sections sort Relay in among installed packs, not pinned first", () => {
    const sections = stickerPackSections([
      { title: "Zebra" },
      { title: "Custom" },
      { title: "apple" },
    ]);
    // Mobile's order: "Custom" above "Relay".
    assert.deepEqual(
      sections.map((s) => s.title),
      ["apple", "Custom", "Relay", "Zebra"],
    );
    assert.deepEqual(
      sections.map((s) => s.kind),
      ["pack", "pack", "built-in", "pack"],
    );
    // Search filtering Relay out leaves just the installed packs.
    assert.deepEqual(
      stickerPackSections([{ title: "Custom" }], false).map((s) => s.title),
      ["Custom"],
    );
  });

  test("a synced pack is truncated at the 200-sticker limit", () => {
    const packs = parseStickerPacksFrame({
      packs: [
        {
          ...synced,
          stickers: Array.from({ length: 205 }, (_, i) => ({
            file: `${i}.webp`,
            emoji: "😀",
            size_bytes: 10,
          })),
        },
      ],
    });
    assert.equal(packs?.[0].items.length, 200);
  });
});

describe("thread sticker classification (animated)", () => {
  const attachment = (overrides: Partial<SyncAttachment>): SyncAttachment => ({
    id: "a1",
    messageId: "m1",
    mimeType: "image/webp",
    fileName: "photo.webp",
    sizeBytes: 100,
    width: null,
    height: null,
    durationMs: null,
    localPath: null,
    ...overrides,
  });

  test("a 512 WebP with no caption is a sticker; a .tgs always is", () => {
    assert.equal(
      isStickerAttachment(attachment({ width: 512, height: 512 }), ""),
      true,
    );
    assert.equal(
      isStickerAttachment(
        attachment({ mimeType: "application/x-tgsticker", fileName: "x.tgs" }),
        "caption",
      ),
      true,
    );
    assert.equal(stickerVerdictBySize("image/webp", 512, 512, true), "sticker");
    assert.equal(stickerVerdictBySize("image/webp", 256, 256, true), "maybe");
  });

  test("a downloaded animated WebP sticker is classified", () => {
    assert.equal(
      isDownloadedSticker(webpBytes(512, 512, 0x10 | 0x02), "image/webp", ""),
      true,
    );
    assert.equal(
      isDownloadedSticker(webpBytes(256, 256, 0x10), "image/webp", ""),
      true,
    );
    assert.equal(
      isDownloadedSticker(webpBytes(256, 256, 0), "image/webp", ""),
      false,
    );
  });

  test("send file names keep one sticker- prefix", () => {
    assert.equal(stickerSendFileName("0.webp"), "sticker-0.webp");
    assert.equal(stickerSendFileName("sticker-0.webp", true), "sticker-0.png");
    assert.equal(stickerSendFileName("a/b/2.tgs", true), "sticker-2.png");
  });
});

describe("manual pack order", () => {
  const packs = [
    { id: "a", title: "Alpha" },
    { id: "b", title: "Beta" },
    { id: "c", title: "Cats" },
  ];
  test("manual order overrides alphabetical, new packs follow", () => {
    assert.deepEqual(
      orderStickerPacks(packs, ["c", "a"]).map((p) => p.id),
      ["c", "a", "b"],
    );
    assert.deepEqual(
      orderStickerPacks(packs, []).map((p) => p.id),
      ["a", "b", "c"],
    );
  });
  test("sections keep manual order, Relay slots by title", () => {
    const ordered = orderStickerPacks(packs, ["c", "a", "b"]);
    assert.deepEqual(
      stickerPackSections(ordered, true, true).map((s) => s.title),
      ["Cats", "Alpha", "Beta", "Relay"],
    );
    assert.deepEqual(
      stickerPackSections(packs, true).map((s) => s.title),
      ["Alpha", "Beta", "Cats", "Relay"],
    );
  });
});
