/**
 * node:test for the round-62 item-10 delayed-message decisions in
 * `src/lib/delayedSend.ts`: the delay choices, the pending-send
 * shape, the due set, and the countdown label. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/delayedSend.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  DELAYED_SEND_SECONDS_OPTIONS,
  delayedSendCountdownLabel,
  delayedSendSecondsLabel,
  dueDelayedSends,
  makePendingDelayedSend,
  parseDelayedSendSeconds,
  remainingDelayedSeconds,
  type PendingDelayedSend,
} from "../src/lib/delayedSend.ts";

const NOW = 1_800_000_000_000;

function pending(sendAt: number, id = "delayed-1"): PendingDelayedSend {
  return {
    id,
    conversationId: "c1",
    body: "Hello",
    sendAt,
  };
}

describe("round 62 item 10 — delayed messages", () => {
  test("the delay choices are off, 5, 10, and 30 seconds", () => {
    assert.deepEqual([...DELAYED_SEND_SECONDS_OPTIONS], [0, 5, 10, 30]);
  });

  test("parsing a stored delay falls back to off when unknown", () => {
    assert.equal(parseDelayedSendSeconds(5), 5);
    assert.equal(parseDelayedSendSeconds(10), 10);
    assert.equal(parseDelayedSendSeconds(30), 30);
    assert.equal(parseDelayedSendSeconds(0), 0);
    assert.equal(parseDelayedSendSeconds(7), 0);
    assert.equal(parseDelayedSendSeconds("10"), 0);
    assert.equal(parseDelayedSendSeconds(undefined), 0);
    assert.equal(parseDelayedSendSeconds(null), 0);
  });

  test("the labels are Off or N seconds", () => {
    assert.equal(delayedSendSecondsLabel(0), "Off");
    assert.equal(delayedSendSecondsLabel(5), "5 seconds");
    assert.equal(delayedSendSecondsLabel(30), "30 seconds");
  });

  test("a pending send fires delay seconds after now, keeping the reply", () => {
    const send = makePendingDelayedSend("c1", "Hi", 10, NOW, "m9");
    assert.equal(send.conversationId, "c1");
    assert.equal(send.body, "Hi");
    assert.equal(send.replyToMessageId, "m9");
    assert.equal(send.sendAt, NOW + 10_000);
    assert.match(send.id, /^delayed-/);
    const plain = makePendingDelayedSend("c1", "Hi", 5, NOW);
    assert.equal(plain.replyToMessageId, undefined);
    assert.equal(plain.sendAt, NOW + 5_000);
  });

  test("due sends are the past-due ones, earliest first", () => {
    const sends = [
      pending(NOW + 5_000, "later"),
      pending(NOW - 1_000, "due-second"),
      pending(NOW - 5_000, "due-first"),
    ];
    assert.deepEqual(
      dueDelayedSends(sends, NOW).map((s) => s.id),
      ["due-first", "due-second"],
    );
    assert.deepEqual(dueDelayedSends(sends, NOW - 10_000), []);
  });

  test("remaining seconds round up and never go below zero", () => {
    assert.equal(remainingDelayedSeconds(NOW + 5_000, NOW), 5);
    assert.equal(remainingDelayedSeconds(NOW + 4_001, NOW), 5);
    assert.equal(remainingDelayedSeconds(NOW + 4_000, NOW), 4);
    assert.equal(remainingDelayedSeconds(NOW, NOW), 0);
    assert.equal(remainingDelayedSeconds(NOW - 1_000, NOW), 0);
  });

  test("the countdown label counts down, then says Sending…", () => {
    assert.equal(delayedSendCountdownLabel(pending(NOW + 5_000), NOW), "Sending in 5s");
    assert.equal(delayedSendCountdownLabel(pending(NOW + 1_000), NOW), "Sending in 1s");
    assert.equal(delayedSendCountdownLabel(pending(NOW), NOW), "Sending…");
    assert.equal(delayedSendCountdownLabel(pending(NOW - 1_000), NOW), "Sending…");
  });
});
