/**
 * node:test for the timestamp run rule (`src/lib/messageRuns.ts`,
 * `isLastOfRun`): the bubble's time shows only on the LAST message
 * of a consecutive run from the same sender. A run breaks on
 * direction change, sender change, day change, or a gap over
 * `BURST_GAP_MS` (60 s); a missing next neighbour (window edge)
 * and a decrypt-failed notice row are run boundaries too.
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/messageRuns.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { BURST_GAP_MS, isImageGroupLastOfRun, isLastOfRun } = await import(
  "../src/lib/messageRuns.ts"
);

type Msg = {
  address?: string;
  isOutgoing: boolean;
  timestamp: number;
  decryptFailed?: boolean;
};

// A fixed local-time base: 2026-12-01 21:30:00.
const BASE = new Date(2026, 11, 1, 21, 30, 0).getTime();

const m = (address: string, timestamp: number, extra: Partial<Msg> = {}): Msg => ({
  address,
  isOutgoing: false,
  timestamp,
  ...extra,
});
const out = (timestamp: number): Msg => ({
  address: undefined,
  isOutgoing: true,
  timestamp,
});
const failed = (address: string, timestamp: number): Msg => ({
  address,
  isOutgoing: false,
  timestamp,
  decryptFailed: true,
});

describe("isLastOfRun", () => {
  test("a burst from one sender: time only on the last bubble", () => {
    // Kristin's screenshot case: two 9:30 PM messages ("Sndjdk"
    // then "Dnend") — the first loses its timestamp, the second
    // keeps it.
    const first = m("A", BASE);
    const second = m("A", BASE + 5_000);
    assert.equal(isLastOfRun(first, second), false);
    assert.equal(isLastOfRun(second, undefined), true);
  });

  test("a direction flip ends a run", () => {
    const incoming = m("A", BASE);
    const outgoing = out(BASE + 5_000);
    assert.equal(isLastOfRun(incoming, outgoing), true);
    assert.equal(isLastOfRun(outgoing, m("A", BASE + 10_000)), true);
  });

  test("a sender change ends a run", () => {
    assert.equal(isLastOfRun(m("A", BASE), m("B", BASE + 5_000)), true);
  });

  test("a day change ends a run even within the gap window", () => {
    // 23:59:50 -> 00:00:10 next day: 20 s apart, but the day
    // separator sits between them.
    const before = new Date(2026, 11, 1, 23, 59, 50).getTime();
    const after = new Date(2026, 11, 2, 0, 0, 10).getTime();
    assert.equal(isLastOfRun(m("A", before), m("A", after)), true);
  });

  test("a gap over 60 s ends a run", () => {
    assert.equal(
      isLastOfRun(m("A", BASE), m("A", BASE + BURST_GAP_MS + 1)),
      true,
    );
  });

  test("a gap of exactly 60 s does not end a run", () => {
    assert.equal(
      isLastOfRun(m("A", BASE), m("A", BASE + BURST_GAP_MS)),
      false,
    );
  });

  test("a gap under 60 s does not end a run", () => {
    assert.equal(isLastOfRun(m("A", BASE), m("A", BASE + 59_000)), false);
  });

  test("a missing neighbour is a run boundary", () => {
    assert.equal(isLastOfRun(m("A", BASE), undefined), true);
  });

  test("a decrypt-failed notice row breaks the run", () => {
    assert.equal(
      isLastOfRun(m("A", BASE), failed("A", BASE + 5_000)),
      true,
    );
  });

  test("consecutive outgoing bubbles form one run", () => {
    assert.equal(isLastOfRun(out(BASE), out(BASE + 5_000)), false);
    assert.equal(isLastOfRun(out(BASE + 5_000), undefined), true);
  });
});

describe("isImageGroupLastOfRun", () => {
  test("stack followed by same-sender emoji leaves the time to the emoji", () => {
    // Kristin 2026-12-02: grouped photos right before an emoji
    // from the same sender — no time on the stack pill, the
    // emoji bubble (last of the run) carries it.
    const lastPhoto = m("A", BASE + 30_000);
    const emoji = m("A", BASE + 60_000);
    assert.equal(isImageGroupLastOfRun(lastPhoto, emoji), false);
    assert.equal(isLastOfRun(emoji, undefined), true);
  });

  test("stack at the end of a run keeps its time", () => {
    const lastPhoto = m("A", BASE + 30_000);
    assert.equal(isImageGroupLastOfRun(lastPhoto, undefined), true);
    assert.equal(
      isImageGroupLastOfRun(lastPhoto, m("B", BASE + 60_000)),
      true,
    );
  });
});
