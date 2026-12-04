/**
 * node:test for image grouping (`src/lib/imageGroups.ts`):
 * consecutive image messages collapse into a stack group —
 * captioned images group always, their captions riding on the
 * group; reactions, stickers, GIFs, direction/sender/day
 * changes break runs. Run:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/imageGroups.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { computeImageGroups, imageGroupLabel, MAX_STACK_LAYERS } =
  await import("../src/lib/imageGroups.ts");

let seq = 0;
function att(mimeType = "image/jpeg", extra: object = {}) {
  seq++;
  return {
    id: `a${seq}`,
    messageId: "",
    mimeType,
    fileName: `IMG_${seq}.jpg`,
    sizeBytes: 1000,
    width: null,
    height: null,
    durationMs: null,
    localPath: "/cache/x",
    ...extra,
  };
}
function msg(extra: object = {}) {
  seq++;
  return {
    id: `m${seq}`,
    conversationId: "c1",
    body: "",
    isOutgoing: false,
    timestamp: new Date(2026, 11, 2, 12, 0, seq % 60).getTime(),
    status: "delivered",
    syncAttachments: [att()],
    ...extra,
  };
}
const noStickers = new Set<string>();

describe("computeImageGroups", () => {
  test("two consecutive images group, label counts them", () => {
    const a = msg();
    const b = msg();
    const groups = computeImageGroups([a, b] as never, noStickers);
    assert.equal(groups.size, 2);
    assert.equal(groups.get(a.id)?.count, 2);
    assert.equal(groups.get(a.id)?.key, a.id);
    assert.equal(imageGroupLabel(5), "5 Photos");
    assert.equal(MAX_STACK_LAYERS, 3);
  });

  test("a single image does not group; many still counts all", () => {
    assert.equal(computeImageGroups([msg()] as never, noStickers).size, 0);
    const many = Array.from({ length: 7 }, () => msg());
    const groups = computeImageGroups(many as never, noStickers);
    assert.equal(groups.get(many[0].id)?.count, 7);
    assert.equal(groups.get(many[0].id)?.images.length, 7);
  });

  test("one multi-image message groups alone", () => {
    const m = msg({ syncAttachments: [att(), att(), att()] });
    const groups = computeImageGroups([m] as never, noStickers);
    assert.equal(groups.get(m.id)?.count, 3);
  });

  test("captioned images group always, captions ride on the group", () => {
    const a = msg({ body: "first" });
    const b = msg();
    const c = msg({ body: "third" });
    const groups = computeImageGroups([a, b, c] as never, noStickers);
    assert.equal(groups.get(a.id)?.count, 3);
    assert.deepEqual(groups.get(a.id)?.captions, [
      { messageId: a.id, body: "first" },
      { messageId: c.id, body: "third" },
    ]);
    // A captioned multi-image message groups alone, caption kept.
    const multi = msg({
      body: "both",
      syncAttachments: [att(), att()],
    });
    const multiGroups = computeImageGroups([multi] as never, noStickers);
    assert.equal(multiGroups.get(multi.id)?.count, 2);
    assert.deepEqual(multiGroups.get(multi.id)?.captions, [
      { messageId: multi.id, body: "both" },
    ]);
    // Uncaptioned groups carry no captions.
    const plain = computeImageGroups(
      [msg(), msg()] as never,
      noStickers,
    );
    assert.deepEqual([...plain.values()][0].captions, []);
  });

  test("reaction, gif, sticker break runs", () => {
    const gif = msg({ syncAttachments: [att("image/gif")] });
    assert.equal(computeImageGroups([msg(), gif] as never, noStickers).size, 0);
    const reacted = msg({ reaction: "❤️" });
    assert.equal(
      computeImageGroups([msg(), reacted] as never, noStickers).size,
      0,
    );
    const stickerAtt = att("image/png", { width: 512, height: 512 });
    const sticker = msg({ syncAttachments: [stickerAtt] });
    assert.equal(
      computeImageGroups([msg(), sticker] as never, noStickers).size,
      0,
    );
    const classified = msg();
    const classifiedId = classified.syncAttachments[0].id;
    assert.equal(
      computeImageGroups(
        [msg(), classified] as never,
        new Set([classifiedId]),
      ).size,
      0,
    );
  });

  test("direction, sender and day changes break runs", () => {
    assert.equal(
      computeImageGroups(
        [msg(), msg({ isOutgoing: true })] as never,
        noStickers,
      ).size,
      0,
    );
    assert.equal(
      computeImageGroups(
        [msg({ address: "111" }), msg({ address: "222" })] as never,
        noStickers,
      ).size,
      0,
    );
    const day1 = msg({
      timestamp: new Date(2026, 11, 1, 23, 59).getTime(),
    });
    const day2 = msg({
      timestamp: new Date(2026, 11, 2, 0, 1).getTime(),
    });
    assert.equal(computeImageGroups([day1, day2] as never, noStickers).size, 0);
  });

  test("breakBefore (notice pill) splits a run", () => {
    const a = msg();
    const b = msg();
    const c = msg();
    const groups = computeImageGroups(
      [a, b, c] as never,
      noStickers,
      new Set([b.id]),
    );
    assert.equal(groups.has(a.id), false);
    assert.equal(groups.get(b.id)?.count, 2);
  });

  // Chunked HD photos: each transfer is several chunk messages
  // (octet-stream .part attachments) collapsing to ONE photo.
  function hdPhoto(transferHex: string, chunks = 2, ext = "jpg") {
    return Array.from({ length: chunks }, (_, i) =>
      msg({
        isOutgoing: true,
        syncAttachments: [
          att("application/octet-stream", {
            fileName: `relay-media-${transferHex}-${i + 1}-of-${chunks}.${ext}.part`,
            localPath: "/cache/chunk",
          }),
        ],
      }),
    );
  }

  test("two sent HD photos group like normal photos", () => {
    const a = hdPhoto("aaaaaaaaaaaaaaaa");
    const b = hdPhoto("bbbbbbbbbbbbbbbb", 3);
    const groups = computeImageGroups([...a, ...b] as never, noStickers);
    const group = groups.get(a[0].id);
    assert.equal(group?.count, 2);
    assert.deepEqual(group?.messageIds, [a[0].id, b[0].id]);
    assert.equal(group?.lastMessageId, b[0].id);
    assert.equal(group?.images[0].chunkedTransfer?.transferId, "aaaaaaaaaaaaaaaa");
    assert.equal(group?.images[0].attachment?.mimeType, "image/jpeg");
    // Chunk messages map to the group (tail-arrival animation).
    assert.equal(groups.get(b[2].id)?.key, a[0].id);
  });

  test("HD photo groups with a normal photo; HD video breaks", () => {
    const a = hdPhoto("cccccccccccccccc");
    const normal = msg({ isOutgoing: true });
    const groups = computeImageGroups([...a, normal] as never, noStickers);
    assert.equal(groups.get(a[0].id)?.count, 2);

    const video = hdPhoto("dddddddddddddddd", 2, "mp4");
    const after = msg({ isOutgoing: true });
    const broken = computeImageGroups(
      [...a, ...video, after] as never,
      noStickers,
    );
    assert.equal(broken.size, 0);
  });

  test("incomplete HD photo does not group", () => {
    const a = hdPhoto("eeeeeeeeeeeeeeee", 3).slice(0, 2);
    const b = hdPhoto("ffffffffffffffff");
    const groups = computeImageGroups([...a, ...b] as never, noStickers);
    assert.equal(groups.size, 0);
  });
});
