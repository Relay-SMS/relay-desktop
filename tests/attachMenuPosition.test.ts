/**
 * node:test for the attach (+) menu portal position
 * (`src/lib/attachMenuPosition.ts`, round 73 item 6): the menu portals
 * to #overlay-root with fixed positioning measured from the + button's
 * rect, so it escapes the composer's mask-image feather. Run with
 * plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/attachMenuPosition.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { computeAttachMenuPosition } = await import(
  "../src/lib/attachMenuPosition.ts"
);

const viewport = { width: 1200, height: 800 };

describe("computeAttachMenuPosition", () => {
  test("menu sits above the + button, left-aligned, with an 8px gap", () => {
    // + button near the bottom-left of a normal window.
    const pos = computeAttachMenuPosition(
      { left: 20, top: 740, bottom: 780 },
      viewport,
    );
    assert.deepEqual(pos, { left: 20, top: 740 - 8 - 100 });
  });

  test("left clamps at the right edge instead of running off-screen", () => {
    const pos = computeAttachMenuPosition(
      { left: 1150, top: 740, bottom: 780 },
      viewport,
    );
    assert.equal(pos.left, 1200 - 150 - 8);
    assert.equal(pos.top, 740 - 8 - 100);
  });

  test("left clamps at the left edge when the anchor is flush left", () => {
    const pos = computeAttachMenuPosition(
      { left: 2, top: 740, bottom: 780 },
      viewport,
    );
    assert.equal(pos.left, 8);
  });

  test("flips below the button when there is no room above", () => {
    // A very short window: the + button is 60px from the top, so the
    // ~100px menu cannot fit above it with an 8px gap.
    const pos = computeAttachMenuPosition(
      { left: 20, top: 20, bottom: 60 },
      { width: 1200, height: 200 },
    );
    assert.deepEqual(pos, { left: 20, top: 60 + 8 });
  });

  test("below-placement clamps inside a short viewport", () => {
    // No room above (button near the top) and the viewport is barely
    // taller than the menu: the menu still stays on-screen.
    const pos = computeAttachMenuPosition(
      { left: 20, top: 10, bottom: 50 },
      { width: 1200, height: 120 },
    );
    assert.ok(pos.top >= 8);
    assert.ok(pos.top + 100 <= 120);
  });

  test("menu stays inside a narrow viewport on both axes", () => {
    const pos = computeAttachMenuPosition(
      { left: 190, top: 740, bottom: 780 },
      { width: 200, height: 800 },
    );
    assert.ok(pos.left >= 8);
    assert.ok(pos.left + 150 <= 200);
    assert.ok(pos.top >= 8);
  });
});
