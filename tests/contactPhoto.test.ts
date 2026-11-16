/**
 * node:test for the contact-photo crop math in
 * `src/lib/contactPhoto.ts` — the centered square a picked photo is
 * cropped to before it becomes a contact's avatar. Run with plain
 * node (no test framework in package.json):
 *
 *   node --test tests/contactPhoto.test.ts
 *
 * The canvas step (`prepareContactPhoto`) needs a browser and is
 * device-verified, not covered here.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { centerSquareCrop } from "../src/lib/contactPhoto.ts";

describe("centerSquareCrop", () => {
  test("a square image crops to itself", () => {
    assert.deepEqual(centerSquareCrop(512, 512), { x: 0, y: 0, size: 512 });
  });

  test("a landscape image trims the sides equally", () => {
    assert.deepEqual(centerSquareCrop(800, 600), { x: 100, y: 0, size: 600 });
  });

  test("a portrait image trims the top and bottom equally", () => {
    assert.deepEqual(centerSquareCrop(600, 800), { x: 0, y: 100, size: 600 });
  });

  test("an odd remainder lands on the right/bottom side", () => {
    // 801 − 600 = 201: the crop starts at 100, leaving 101 on the right.
    assert.deepEqual(centerSquareCrop(801, 600), { x: 100, y: 0, size: 600 });
    assert.deepEqual(centerSquareCrop(600, 801), { x: 0, y: 100, size: 600 });
  });

  test("a tiny image still yields a 1 px square (the canvas upscales it)", () => {
    assert.deepEqual(centerSquareCrop(1, 1), { x: 0, y: 0, size: 1 });
    assert.deepEqual(centerSquareCrop(48, 32), { x: 8, y: 0, size: 32 });
  });

  test("the crop always stays inside the image", () => {
    for (const [width, height] of [
      [1920, 1080],
      [1080, 1920],
      [333, 777],
      [777, 333],
      [2, 3],
      [3, 2],
    ]) {
      const crop = centerSquareCrop(width, height);
      assert.ok(crop.x >= 0 && crop.y >= 0, `${width}×${height}`);
      assert.ok(crop.x + crop.size <= width, `${width}×${height}`);
      assert.ok(crop.y + crop.size <= height, `${width}×${height}`);
      assert.equal(crop.size, Math.min(width, height));
    }
  });
});
