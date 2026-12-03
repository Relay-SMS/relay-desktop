/**
 * node:test for sticker-pack chunk transfers
 * (`src/lib/stickerPackOffer.ts`): chunk messages group into one
 * transfer for the pack bubble, both directions, per sender;
 * incomplete sets group incomplete; ordinary files never group.
 * Run:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/stickerPackOffer.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { parseStickerPackChunk, stickerPackTransfersByMessageId } =
  await import("../src/lib/stickerPackOffer.ts");

const transfer = "0123456789abcdef0123456789abcdef";
const chunkName = (index: number, total: number) =>
  `relay-sticker-pack-${transfer}-${index}-of-${total}.zippart`;

let seq = 0;
function chunkMsg(index: number, total: number, extra: object = {}) {
  seq++;
  return {
    id: `m${seq}`,
    body: "",
    isOutgoing: false,
    syncAttachments: [
      {
        id: `a${seq}`,
        fileName: chunkName(index, total),
        localPath: "/cache/x",
        sizeBytes: 1000,
      },
    ],
    ...extra,
  };
}

describe("parseStickerPackChunk", () => {
  test("chunk names round-trip, ordinary files do not parse", () => {
    assert.deepEqual(parseStickerPackChunk(chunkName(2, 5)), {
      transferId: transfer,
      index: 2,
      total: 5,
    });
    assert.equal(parseStickerPackChunk("photo.jpg"), null);
    assert.equal(parseStickerPackChunk(null), null);
    assert.equal(parseStickerPackChunk(chunkName(6, 5)), null);
  });
});

describe("stickerPackTransfersByMessageId", () => {
  test("chunks group into one complete transfer, leader first", () => {
    const first = chunkMsg(1, 2);
    const second = chunkMsg(2, 2);
    const byId = stickerPackTransfersByMessageId([first, second]);
    assert.equal(byId.size, 2);
    const entry = byId.get(first.id);
    assert.equal(entry?.isLeader, true);
    assert.equal(byId.get(second.id)?.isLeader, false);
    assert.equal(entry?.transfer.complete, true);
    assert.equal(entry?.transfer.incoming, true);
    assert.equal(entry?.transfer.leaderMessageId, first.id);
    assert.equal(entry?.transfer.lastMessageId, second.id);
    assert.deepEqual(
      entry?.transfer.parts.map((p) => p.index),
      [1, 2],
    );
  });

  test("the same pack sent back is its own outgoing transfer", () => {
    const received = chunkMsg(1, 1);
    const sent = chunkMsg(1, 1, { isOutgoing: true });
    const byId = stickerPackTransfersByMessageId([received, sent]);
    assert.equal(byId.get(received.id)?.transfer.incoming, true);
    assert.equal(byId.get(sent.id)?.transfer.incoming, false);
    assert.notEqual(
      byId.get(received.id)?.transfer,
      byId.get(sent.id)?.transfer,
    );
  });

  test("an incomplete set groups incomplete", () => {
    const only = chunkMsg(2, 3);
    const entry = stickerPackTransfersByMessageId([only]).get(only.id);
    assert.equal(entry?.transfer.complete, false);
    assert.equal(entry?.transfer.total, 3);
  });

  test("different senders never merge", () => {
    const a = chunkMsg(1, 2, { address: "+15550001111" });
    const b = chunkMsg(2, 2, { address: "+15550002222" });
    const byId = stickerPackTransfersByMessageId([a, b]);
    assert.equal(byId.get(a.id)?.transfer.complete, false);
    assert.equal(byId.get(b.id)?.transfer.complete, false);
    assert.notEqual(byId.get(a.id)?.transfer, byId.get(b.id)?.transfer);
  });

  test("captioned, note and ordinary-file messages never group", () => {
    const captioned = chunkMsg(1, 1, { body: "here you go" });
    const note = chunkMsg(1, 1);
    note.syncAttachments[0] = { ...note.syncAttachments[0], isNote: true };
    const ordinary = chunkMsg(1, 1);
    ordinary.syncAttachments[0] = {
      ...ordinary.syncAttachments[0],
      fileName: "report.pdf",
    };
    const byId = stickerPackTransfersByMessageId([captioned, note, ordinary]);
    assert.equal(byId.size, 0);
  });
});
