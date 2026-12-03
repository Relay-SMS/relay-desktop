/**
 * node:test for the round-69, item 3(a) read-receipt display half:
 * the pure logic in `src/lib/readReceipts.ts`, mirroring mobile
 * round 68 (`MessageStatusLine.BubbleTimestamp` + `ThreadViewModel
 * .maybeSendReadReceipt`). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/readReceipts.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { formatTime } from "../src/lib/dateGroups.ts";
import {
  computeReadUpTo,
  formatReadLabel,
  hasNewIncomingSince,
  isReadOutgoing,
} from "../src/lib/readReceipts.ts";

const NOW = 1_800_000_000_000;

function message(overrides) {
  return {
    id: "1",
    conversationId: "123",
    body: "hi",
    isOutgoing: true,
    timestamp: NOW - 60_000,
    status: "delivered",
    ...overrides,
  };
}

describe("formatReadLabel", () => {
  test("a read time formats as 'Read <time>' from the same clock as the bubble time", () => {
    const readAt = NOW - 5 * 60_000;
    assert.equal(
      formatReadLabel(readAt),
      `Read ${formatTime(new Date(readAt))}`,
    );
  });
});

describe("isReadOutgoing", () => {
  test("outgoing + status read + readAt is read", () => {
    assert.equal(
      isReadOutgoing(message({ status: "read", readAt: NOW - 1_000 })),
      true,
    );
  });

  test("status read with no time is not a timed read (plain label fallback)", () => {
    assert.equal(isReadOutgoing(message({ status: "read" })), false);
    assert.equal(
      isReadOutgoing(message({ status: "read", readAt: null })),
      false,
    );
  });

  test("a late delivered status does not demote a read stamp; incoming never is", () => {
    assert.equal(
      isReadOutgoing(message({ status: "delivered", readAt: NOW })),
      true,
    );
    assert.equal(
      isReadOutgoing(message({ status: "failed", readAt: NOW })),
      false,
    );
    assert.equal(
      isReadOutgoing(
        message({ isOutgoing: false, status: "read", readAt: NOW }),
      ),
      false,
    );
  });
});

describe("computeReadUpTo (mobile maybeSendReadReceipt)", () => {
  test("now wins when nothing is newer", () => {
    assert.equal(computeReadUpTo(NOW, []), NOW);
    assert.equal(
      computeReadUpTo(NOW, [message({ isOutgoing: false, timestamp: NOW - 1_000 })]),
      NOW,
    );
  });

  test("a message dated ahead of this clock wins (peer's clock fast)", () => {
    assert.equal(
      computeReadUpTo(NOW, [
        message({ isOutgoing: false, timestamp: NOW + 60_000 }),
        message({ isOutgoing: true, timestamp: NOW + 120_000 }),
      ]),
      NOW + 60_000,
    );
  });

  test("only incoming messages count — the newest outgoing is ignored", () => {
    assert.equal(
      computeReadUpTo(NOW, [
        message({ isOutgoing: true, timestamp: NOW + 120_000 }),
      ]),
      NOW,
    );
  });
});

describe("hasNewIncomingSince (gap 13 leave-time receipt gate)", () => {
  test("empty thread and nothing newer than the watermark are false", () => {
    assert.equal(hasNewIncomingSince([], NOW), false);
    assert.equal(
      hasNewIncomingSince(
        [message({ isOutgoing: false, timestamp: NOW - 1_000 })],
        NOW,
      ),
      false,
    );
    // At the watermark exactly is covered, not new.
    assert.equal(
      hasNewIncomingSince(
        [message({ isOutgoing: false, timestamp: NOW })],
        NOW,
      ),
      false,
    );
  });

  test("an incoming message newer than the watermark is true", () => {
    assert.equal(
      hasNewIncomingSince(
        [
          message({ isOutgoing: false, timestamp: NOW - 60_000 }),
          message({ isOutgoing: false, timestamp: NOW + 1_000 }),
        ],
        NOW,
      ),
      true,
    );
  });

  test("only incoming messages count — a newer outgoing alone is false", () => {
    assert.equal(
      hasNewIncomingSince(
        [message({ isOutgoing: true, timestamp: NOW + 120_000 })],
        NOW,
      ),
      false,
    );
  });

  test("a zero watermark (no receipt ever sent) makes any incoming new", () => {
    assert.equal(
      hasNewIncomingSince(
        [message({ isOutgoing: false, timestamp: NOW - 60_000 })],
        0,
      ),
      true,
    );
  });
});
