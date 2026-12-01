/**
 * node:test for the round-72 tap-to-jump planner (`src/lib/messageJump.ts`,
 * `planJumpToMessage`): clicking a reply quote jumps to the original
 * message. The thread only mounts a sliding window of rows, so the
 * planner decides, for a target id, whether to scroll (already
 * mounted), slide the window to center it (loaded but outside the
 * window), or do nothing (not in the loaded list, or a blank id).
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/messageJump.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { planJumpToMessage } = await import("../src/lib/messageJump.ts");

const ids = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `m${i}`);

describe("planJumpToMessage", () => {
  test("target inside the mounted window scrolls", () => {
    // 100 loaded, window [80, 100): id at index 90 is mounted.
    assert.deepEqual(
      planJumpToMessage("m90", ids(100), 80, 100, 180),
      { action: "scroll", id: "m90" },
    );
  });

  test("target at the window edges scrolls", () => {
    assert.deepEqual(
      planJumpToMessage("m80", ids(100), 80, 100, 180),
      { action: "scroll", id: "m80" },
    );
    assert.deepEqual(
      planJumpToMessage("m99", ids(100), 80, 100, 180),
      { action: "scroll", id: "m99" },
    );
  });

  test("target outside the window slides it to center the target", () => {
    // 100 loaded, window [80, 100), target at index 10: the window
    // is the full list (size 100 < 180), so it slides to [0, 100).
    assert.deepEqual(
      planJumpToMessage("m10", ids(100), 80, 100, 180),
      { action: "slide", id: "m10", start: 0, end: 100 },
    );
  });

  test("slide centers the target in a long thread", () => {
    // 500 loaded, max window 180, target at index 300: the window
    // centers on it ([210, 390)).
    assert.deepEqual(
      planJumpToMessage("m300", ids(500), 0, 180, 180),
      { action: "slide", id: "m300", start: 210, end: 390 },
    );
  });

  test("slide clamps at the start and end of the thread", () => {
    // Target near the top: the window cannot start below 0.
    assert.deepEqual(
      planJumpToMessage("m5", ids(500), 180, 360, 180),
      { action: "slide", id: "m5", start: 0, end: 180 },
    );
    // Target near the bottom: the window cannot run past the end.
    assert.deepEqual(
      planJumpToMessage("m495", ids(500), 0, 180, 180),
      { action: "slide", id: "m495", start: 320, end: 500 },
    );
  });

  test("target not in the loaded list does nothing", () => {
    assert.deepEqual(
      planJumpToMessage("m999", ids(100), 80, 100, 180),
      { action: "none" },
    );
  });

  test("blank id does nothing", () => {
    assert.deepEqual(
      planJumpToMessage("", ids(100), 80, 100, 180),
      { action: "none" },
    );
  });

  test("empty thread does nothing", () => {
    assert.deepEqual(
      planJumpToMessage("m0", [], 0, 0, 180),
      { action: "none" },
    );
  });
});
