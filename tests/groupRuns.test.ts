/**
 * node:test for the group sender-run flags (`src/lib/groupRuns.ts`,
 * `groupRunFlags`): in a group thread the sender's name shows only
 * on the FIRST message of a consecutive run from that sender, and
 * the sender's avatar only on the LAST. A run is a maximal run of
 * consecutive INCOMING bubbles from the same address; outgoing
 * messages and decrypt-failed notice rows break a run.
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/groupRuns.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { groupRunFlags } = await import("../src/lib/groupRuns.ts");

type Msg = { address?: string; isOutgoing: boolean; decryptFailed?: boolean };

const m = (address: string, isOutgoing = false): Msg => ({
  address,
  isOutgoing,
});
const out = (): Msg => ({ address: undefined, isOutgoing: true });
const failed = (address: string): Msg => ({
  address,
  isOutgoing: false,
  decryptFailed: true,
});

describe("groupRunFlags", () => {
  test("three in a row from one sender: name on first, avatar on last", () => {
    const messages = [m("A"), m("A"), m("A")];
    assert.deepEqual(groupRunFlags(messages, 0), {
      firstInRun: true,
      lastInRun: false,
    });
    assert.deepEqual(groupRunFlags(messages, 1), {
      firstInRun: false,
      lastInRun: false,
    });
    assert.deepEqual(groupRunFlags(messages, 2), {
      firstInRun: false,
      lastInRun: true,
    });
  });

  test("a lone message is both first and last of its run", () => {
    const messages = [m("A"), m("B"), m("A")];
    for (let i = 0; i < messages.length; i++) {
      assert.deepEqual(groupRunFlags(messages, i), {
        firstInRun: true,
        lastInRun: true,
      });
    }
  });

  test("an outgoing message breaks the run on both sides", () => {
    const messages = [m("A"), out(), m("A")];
    assert.deepEqual(groupRunFlags(messages, 0), {
      firstInRun: true,
      lastInRun: true,
    });
    assert.deepEqual(groupRunFlags(messages, 1), {
      firstInRun: false,
      lastInRun: false,
    });
    assert.deepEqual(groupRunFlags(messages, 2), {
      firstInRun: true,
      lastInRun: true,
    });
  });

  test("a decrypt-failed notice row breaks the run on both sides", () => {
    const messages = [m("A"), failed("A"), m("A")];
    assert.deepEqual(groupRunFlags(messages, 0), {
      firstInRun: true,
      lastInRun: true,
    });
    assert.deepEqual(groupRunFlags(messages, 1), {
      firstInRun: false,
      lastInRun: false,
    });
    assert.deepEqual(groupRunFlags(messages, 2), {
      firstInRun: true,
      lastInRun: true,
    });
  });

  test("a message with no address takes part in no run", () => {
    const messages = [m("A"), { isOutgoing: false }, m("A")];
    assert.deepEqual(groupRunFlags(messages, 0), {
      firstInRun: true,
      lastInRun: true,
    });
    assert.deepEqual(groupRunFlags(messages, 1), {
      firstInRun: false,
      lastInRun: false,
    });
    assert.deepEqual(groupRunFlags(messages, 2), {
      firstInRun: true,
      lastInRun: true,
    });
  });

  test("an index outside the window takes part in no run", () => {
    const messages = [m("A")];
    assert.deepEqual(groupRunFlags(messages, -1), {
      firstInRun: false,
      lastInRun: false,
    });
    assert.deepEqual(groupRunFlags(messages, 1), {
      firstInRun: false,
      lastInRun: false,
    });
  });
});
