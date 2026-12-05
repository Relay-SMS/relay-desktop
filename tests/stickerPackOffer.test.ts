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

const {
  parseStickerPackChunk,
  stickerPackTransfersByMessageId,
  isReceivingCardExpired,
  RECEIVING_CARD_EXPIRY_MS,
} =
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

describe("chunked sticker and HD media", () => {
  test("single sticker and media chunks group with kind and caption", () => {
    const sticker = [1, 2].map((i) => ({
      id: `s${i}`,
      body: "",
      isOutgoing: false,
      syncAttachments: [{
        id: `sa${i}`,
        fileName: `relay-sticker-${transfer}-${i}-of-2.webp.part`,
        localPath: "/cache/x",
        sizeBytes: 1000,
      }],
    }));
    const media = [1, 2].map((i) => ({
      id: `v${i}`,
      body: i === 1 ? "caption" : "",
      isOutgoing: true,
      syncAttachments: [{
        id: `va${i}`,
        fileName: `relay-media-${transfer}-${i}-of-2.mp4.part`,
        localPath: "/cache/x",
        sizeBytes: 1000,
      }],
    }));
    const byId = stickerPackTransfersByMessageId([...sticker, ...media]);
    assert.equal(byId.get("s1")?.transfer.kind, "sticker");
    assert.equal(byId.get("s1")?.transfer.complete, true);
    assert.equal(byId.get("v1")?.transfer.kind, "media");
    assert.equal(byId.get("v1")?.transfer.caption, "caption");
  });
});

describe("receiving-card expiry + decryptFailed", () => {
  const t0 = 1_700_000_000_000;
  test("lastMessageTimestamp tracks the newest named chunk; late chunk revives", () => {
    const first = chunkMsg(1, 3, { timestamp: t0 });
    const second = chunkMsg(2, 3, { timestamp: t0 + 1000 });
    const entry = stickerPackTransfersByMessageId([first, second]).get(first.id);
    assert.equal(entry?.transfer.lastMessageTimestamp, t0 + 1000);
    assert.equal(entry?.transfer.decryptFailed, false);
    const now = t0 + 1000 + RECEIVING_CARD_EXPIRY_MS + 1;
    assert.equal(isReceivingCardExpired(entry.transfer, now), true);
    // Exactly 24h is not expired (mobile: strictly greater).
    assert.equal(
      isReceivingCardExpired(entry.transfer, t0 + 1000 + RECEIVING_CARD_EXPIRY_MS),
      false,
    );
    // A late chunk moves the clock forward — card comes back.
    const late = chunkMsg(3, 3, { timestamp: now });
    const revived = stickerPackTransfersByMessageId([first, second, late]).get(first.id);
    assert.equal(revived?.transfer.complete, true);
    assert.equal(isReceivingCardExpired(revived.transfer, now + 1), false);
    const stillIncomplete = stickerPackTransfersByMessageId([
      first,
      chunkMsg(2, 3, { timestamp: now }),
    ]).get(first.id);
    assert.equal(isReceivingCardExpired(stillIncomplete.transfer, now + 1), false);
  });

  test("outgoing, complete and unknown-timestamp transfers never expire", () => {
    const old = t0;
    const now = t0 + RECEIVING_CARD_EXPIRY_MS * 10;
    const outgoing = chunkMsg(1, 2, { timestamp: old, isOutgoing: true });
    const complete = chunkMsg(1, 1, { timestamp: old });
    const unknown = chunkMsg(1, 2, {});
    for (const msg of [outgoing, complete, unknown]) {
      const entry = stickerPackTransfersByMessageId([msg]).get(msg.id);
      assert.equal(isReceivingCardExpired(entry.transfer, now), false);
    }
  });

  test("decryptFailed on any chunk part plumbs to the transfer, all kinds", () => {
    const ok = chunkMsg(1, 2, { timestamp: t0 });
    const bad = chunkMsg(2, 2, { timestamp: t0, decryptFailed: true });
    const entry = stickerPackTransfersByMessageId([ok, bad]).get(ok.id);
    assert.equal(entry?.transfer.complete, true);
    assert.equal(entry?.transfer.decryptFailed, true);
    const mediaBad = {
      id: "mb1", body: "", isOutgoing: false, timestamp: t0, decryptFailed: true,
      syncAttachments: [{
        id: "mba1",
        fileName: `relay-media-${transfer}-1-of-1.jpg.part`,
        localPath: "/cache/x", sizeBytes: 10,
      }],
    };
    // Media total must be >= 2 to parse; use a 2-part set instead.
    const media = [1, 2].map((i) => ({
      ...mediaBad,
      id: `mb${i}`,
      decryptFailed: i === 2,
      syncAttachments: [{
        id: `mba${i}`,
        fileName: `relay-media-${transfer}-${i}-of-2.jpg.part`,
        localPath: "/cache/x", sizeBytes: 10,
      }],
    }));
    const mediaEntry = stickerPackTransfersByMessageId(media).get("mb1");
    assert.equal(mediaEntry?.transfer.kind, "media");
    assert.equal(mediaEntry?.transfer.decryptFailed, true);
  });
});
