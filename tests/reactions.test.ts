/**
 * node:test for the ownership-aware reactions in
 * `src/lib/reactions.ts` — the desktop half of the phone's
 * `toggleReaction` (`QuickReactionConfig.kt`). Run with plain node
 * (no test framework in package.json):
 *
 *   node --test tests/reactions.test.ts
 *
 * The tap wiring (quick bar / picker sheet → `onReact` → the
 * phone's `set_reaction`) has no component-rendering harness;
 * coverage here is the pure toggle and the picker header label,
 * plus the fold/guard on the phone side.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { reactionByLabel, reactionByName, toggleReaction } from "../src/lib/reactions.ts";

describe("toggleReaction", () => {
  test("tapping your own emoji again removes it", () => {
    assert.deepEqual(toggleReaction("❤️", "❤️", true), {
      reaction: undefined,
      changed: true,
    });
  });

  test("tapping someone else's emoji is a no-op — it stays", () => {
    assert.deepEqual(toggleReaction("❤️", "❤️", false), {
      reaction: "❤️",
      changed: false,
    });
  });

  test("tapping someone else's emoji is a no-op when the owner is unknown", () => {
    // Absent ownership reads as not-mine (the safe default): a
    // pre-migration badge can be replaced, never removed by
    // tapping the same emoji. Call sites coerce the absent flag
    // with `reactionIsOwn === true`, so unknown arrives here as
    // false.
    assert.deepEqual(toggleReaction("❤️", "❤️", false), {
      reaction: "❤️",
      changed: false,
    });
  });

  test("tapping a different emoji replaces someone else's", () => {
    assert.deepEqual(toggleReaction("❤️", "👍", false), {
      reaction: "👍",
      changed: true,
    });
  });

  test("tapping a different emoji replaces your own", () => {
    assert.deepEqual(toggleReaction("❤️", "👍", true), {
      reaction: "👍",
      changed: true,
    });
  });

  test("tapping an emoji with no reaction set adds it", () => {
    assert.deepEqual(toggleReaction(undefined, "👍", false), {
      reaction: "👍",
      changed: true,
    });
  });
});

describe("reactionByLabel", () => {
  const nameFor = (address: string) =>
    address === "+16100000002" ? "Curt" : null;

  test("names a known contact", () => {
    assert.equal(
      reactionByLabel("❤️", "+16100000002", false, nameFor),
      "❤️ by Curt",
    );
  });

  test("says 'you' for the user's own reaction", () => {
    assert.equal(
      reactionByLabel("❤️", null, true, nameFor),
      "❤️ by you",
    );
  });

  test("falls back to the number when the contact is unknown", () => {
    assert.equal(
      reactionByLabel("❤️", "+15551234567", false, nameFor),
      "❤️ by +1 (555) 123-4567",
    );
  });

  test("returns null when the owner is unknown", () => {
    assert.equal(reactionByLabel("❤️", null, false, nameFor), null);
    assert.equal(reactionByLabel("❤️", undefined, undefined, nameFor), null);
  });

  test("returns null when there is no reaction", () => {
    assert.equal(
      reactionByLabel(undefined, "+16100000002", false, nameFor),
      null,
    );
  });
});

// Round 56 — the picker header renders the emoji as its own mark,
// so it needs the "by …" suffix without the emoji.
describe("reactionByName", () => {
  const nameFor = (address: string) =>
    address === "+16100000002" ? "Curt" : null;

  test("names a known contact", () => {
    assert.equal(reactionByName("+16100000002", false, nameFor), "by Curt");
  });

  test("says 'you' for the user's own reaction", () => {
    assert.equal(reactionByName(null, true, nameFor), "by you");
  });

  test("returns null when the owner is unknown", () => {
    assert.equal(reactionByName(null, false, nameFor), null);
    assert.equal(reactionByName(undefined, undefined, nameFor), null);
  });
});
