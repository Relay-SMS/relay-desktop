/**
 * node:test for the detail pane's media-tab collection in
 * `src/lib/detailMedia.ts` (pure logic — the component itself needs
 * React and is device-verified). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/detailMedia.test.ts
 *
 * Round 59 — the Files tab hid every attachment with `sizeBytes <= 0`
 * ("a 0-byte file has no bytes to open"), but a size of 0 in synced
 * metadata means "unknown", not empty: the phone's MMS import stores
 * `sizeBytes = 0` for every imported part, so every RECEIVED file —
 * voice messages included — synced with size 0 and the Files tab
 * showed its empty state while the thread played the voice messages
 * fine. The tests below pin that unknown-size files (voice messages
 * especially) ARE listed, and that the extraction kept the
 * Photos/Videos membership rules intact.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { collectDetailMediaItems } from "../src/lib/detailMedia.ts";
import type { Message, SyncAttachment } from "../src/lib/types.ts";

function attachment(
  id: string,
  mimeType: string,
  opts: Partial<SyncAttachment> = {},
): SyncAttachment {
  return {
    id,
    messageId: "m1",
    mimeType,
    fileName: `${id}.bin`,
    sizeBytes: 100,
    width: null,
    height: null,
    durationMs: null,
    localPath: null,
    ...opts,
  };
}

function message(
  id: string,
  attachments: SyncAttachment[],
  timestamp = 0,
  body = "",
): Message {
  return {
    id,
    conversationId: "c1",
    body,
    isOutgoing: false,
    timestamp,
    status: "sent",
    syncAttachments: attachments,
  };
}

const EMPTY_STICKERS = new Set<string>();

describe("collectDetailMediaItems — files tab (round 59)", () => {
  test("a voice message with unknown size (0) IS listed", () => {
    // Her report: two 0:02 voice messages in the thread, Files tab
    // empty. They sync with size_bytes 0 (phone MMS import) and a
    // 2s duration — the old filter hid them for the size alone.
    const items = collectDetailMediaItems(
      [
        message("m1", [
          attachment("a1", "audio/amr", { sizeBytes: 0, durationMs: 2000 }),
          attachment("a2", "audio/amr", { sizeBytes: 0, durationMs: 2000 }),
        ]),
      ],
      "files",
      EMPTY_STICKERS,
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a1", "a2"],
    );
  });

  test("any other unknown-size file IS listed, and size is not a filter", () => {
    const items = collectDetailMediaItems(
      [
        message("m1", [
          attachment("a1", "application/pdf", { sizeBytes: 0 }),
          attachment("a2", "text/vcard", { sizeBytes: 0 }),
          attachment("a3", "application/pdf", { sizeBytes: 84000 }),
        ]),
      ],
      "files",
      EMPTY_STICKERS,
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a1", "a2", "a3"],
    );
  });

  test("files excludes photos and videos, newest first", () => {
    const items = collectDetailMediaItems(
      [
        message("m1", [attachment("a1", "image/jpeg")], 1000),
        message("m2", [attachment("a2", "video/mp4")], 2000),
        message("m3", [attachment("a3", "application/pdf")], 3000),
        message("m4", [attachment("a4", "audio/ogg", { sizeBytes: 0 })], 4000),
      ],
      "files",
      EMPTY_STICKERS,
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a4", "a3"],
    );
  });
});

describe("collectDetailMediaItems — photos/videos membership unchanged", () => {
  test("photos keeps images except GIFs, videos keeps videos only", () => {
    const messages = [
      message("m1", [
        attachment("a1", "image/jpeg"),
        attachment("a2", "image/gif"),
        attachment("a3", "video/mp4"),
        attachment("a4", "audio/amr", { sizeBytes: 0 }),
      ]),
    ];
    assert.deepEqual(
      collectDetailMediaItems(messages, "photos", EMPTY_STICKERS).map(
        (i) => i.attachment.id,
      ),
      ["a1"],
    );
    assert.deepEqual(
      collectDetailMediaItems(messages, "videos", EMPTY_STICKERS).map(
        (i) => i.attachment.id,
      ),
      ["a3"],
    );
  });

  test("photos still excludes a 512x512 PNG sticker with no caption", () => {
    const items = collectDetailMediaItems(
      [
        message("m1", [
          { ...attachment("a1", "image/png"), width: 512, height: 512 },
          attachment("a2", "image/jpeg"),
        ]),
      ],
      "photos",
      EMPTY_STICKERS,
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a2"],
    );
  });

  test("photos still excludes an id in stickerIds", () => {
    const items = collectDetailMediaItems(
      [message("m1", [attachment("a1", "image/png")])],
      "photos",
      new Set(["a1"]),
    );
    assert.deepEqual(items, []);
  });
});

describe("collectDetailMediaItems — undecryptable relay-media rows (round 60)", () => {
  const CIPHER = "relay-media-0123456789abcdef.bin";
  test("a relay-media ciphertext row hides from the files tab", () => {
    const items = collectDetailMediaItems(
      [
        message("m1", [
          attachment("a1", "application/octet-stream", {
            fileName: CIPHER,
            sizeBytes: 0,
          }),
          attachment("a2", "application/pdf", {
            fileName: "report.pdf",
          }),
        ]),
      ],
      "files",
      EMPTY_STICKERS,
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a2"],
    );
  });

  test("the hide is by exact name, and only for the ciphertext name", () => {
    // Same 16-hex stem with a real extension, a short hex stem, an
    // uppercase stem, and a longer stem all stay listed — only the
    // exact `relay-media-<16 lower hex>.bin` name hides.
    const items = collectDetailMediaItems(
      [
        message("m1", [
          attachment("a1", "application/octet-stream", {
            fileName: "relay-media-0123456789abcdef.jpg",
          }),
          attachment("a2", "application/octet-stream", {
            fileName: "relay-media-0123456789ab.bin",
          }),
          attachment("a3", "application/octet-stream", {
            fileName: "relay-media-0123456789ABCDEF.bin",
          }),
          attachment("a4", "application/octet-stream", {
            fileName: "relay-media-0123456789abcdef00.bin",
          }),
          attachment("a5", "application/octet-stream", {
            fileName: "relay-media-notes.bin",
          }),
        ]),
      ],
      "files",
      EMPTY_STICKERS,
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a1", "a2", "a3", "a4", "a5"],
    );
  });

  test("a null file name never hides", () => {
    const items = collectDetailMediaItems(
      [
        message("m1", [
          attachment("a1", "application/octet-stream", { fileName: null }),
        ]),
      ],
      "files",
      EMPTY_STICKERS,
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a1"],
    );
  });
});

describe("collectDetailMediaItems — note attachments, every type", () => {
  // A note entry's attachments (isNote) follow the same tab rules
  // as a conversation's, whatever device added them: files and
  // audio in Files, images in Photos, videos in Videos. The
  // mobile-added .vcf that never reached the desktop Files tab
  // was lost before this collection (the live push predated the
  // attachment row) — membership itself must never filter it out.
  const noteMessages = [
    message(
      "n1",
      [
        attachment("v1", "text/x-vcard", {
          fileName: "ada.vcf",
          isNote: true,
        }),
        attachment("a1", "audio/ogg", { isNote: true, durationMs: 3000 }),
        attachment("f1", "application/pdf", { isNote: true }),
        attachment("p1", "image/png", { isNote: true, width: 512, height: 512 }),
        attachment("m1", "video/mp4", { isNote: true }),
      ],
      5000,
    ),
  ];

  test("vcf, audio, and files list in the note Files tab", () => {
    assert.deepEqual(
      collectDetailMediaItems(noteMessages, "files", EMPTY_STICKERS).map(
        (i) => i.attachment.id,
      ),
      ["v1", "a1", "f1"],
    );
  });

  test("a note photo lists in Photos even at sticker dimensions; a note video in Videos", () => {
    assert.deepEqual(
      collectDetailMediaItems(noteMessages, "photos", new Set(["p1"])).map(
        (i) => i.attachment.id,
      ),
      ["p1"],
    );
    assert.deepEqual(
      collectDetailMediaItems(noteMessages, "videos", EMPTY_STICKERS).map(
        (i) => i.attachment.id,
      ),
      ["m1"],
    );
  });
});

describe("collectDetailMediaItems — chunked HD media", () => {
  const chunk = (id: string, name: string, messageId: string) => ({
    ...attachment(id, "application/octet-stream"),
    messageId,
    fileName: name,
  });
  test("HD photo in Photos, HD video in Videos, chunks in no tab", () => {
    const t = "0123456789abcdef";
    const u = "fedcba9876543210";
    const messages = [
      message("m1", [chunk("a1", `relay-media-${t}-1-of-2.jpg.part`, "m1")], 1),
      message("m2", [chunk("a2", `relay-media-${t}-2-of-2.jpg.part`, "m2")], 2),
      message("m3", [chunk("a3", `relay-media-${u}-1-of-2.mp4.part`, "m3")], 3),
      message("m4", [chunk("a4", `relay-media-${u}-2-of-2.mp4.part`, "m4")], 4),
    ];
    assert.deepEqual(
      collectDetailMediaItems(messages, "photos", EMPTY_STICKERS).map(
        (i) => i.attachment.id,
      ),
      ["chunked:m1"],
    );
    assert.deepEqual(
      collectDetailMediaItems(messages, "videos", EMPTY_STICKERS).map(
        (i) => i.attachment.id,
      ),
      ["chunked:m3"],
    );
    assert.deepEqual(
      collectDetailMediaItems(messages, "files", EMPTY_STICKERS),
      [],
    );
  });
});
