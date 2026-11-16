/**
 * node:test for the sync-mode prompt data in `src/lib/syncMode.ts`
 * (pure data — the component itself needs React and is
 * device-verified). Run with plain node (no test framework in
 * package.json):
 *
 *   node --test tests/syncMode.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { SYNC_MODE_OPTIONS } from "../src/lib/syncMode.ts";

describe("sync mode options", () => {
  test("there are exactly two options, Full sync first", () => {
    assert.deepEqual(
      SYNC_MODE_OPTIONS.map((option) => option.mode),
      ["full", "new_only"],
    );
  });

  test("the Full sync copy matches the mockup", () => {
    const [full] = SYNC_MODE_OPTIONS;
    assert.equal(full.title, "Full sync");
    assert.equal(
      full.description,
      "Your entire message history comes over, every conversation, every message.",
    );
  });

  test("the Just sync copy matches the mockup (correct grammar)", () => {
    const [, just] = SYNC_MODE_OPTIONS;
    assert.equal(just.title, "Just sync");
    assert.equal(
      just.description,
      "Only new messages from now on. Your conversation list will come over, with threads starting empty.",
    );
  });
});
