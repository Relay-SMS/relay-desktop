/**
 * node:test for the voice-player progress math in
 * `src/lib/audioProgress.ts` (pure functions — the controller in
 * `src/lib/audioPlayback.ts` needs the Tauri bridge and is
 * device-verified, not covered here). Run with plain node (no test
 * framework in package.json):
 *
 *   node --test tests/audioPlayback.test.ts
 *
 * The PCM packing the Rust player consumes (`encodeWavPcm`) is
 * covered by `tests/audioWaveform.test.ts`.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  clampPositionMs,
  fractionToMs,
  positionToFraction,
} from "../src/lib/audioProgress.ts";

describe("clampPositionMs", () => {
  test("passes a position inside the clip through", () => {
    assert.equal(clampPositionMs(2000, 4000), 2000);
    assert.equal(clampPositionMs(0, 4000), 0);
    assert.equal(clampPositionMs(4000, 4000), 4000);
  });

  test("clamps below 0 and past the duration", () => {
    assert.equal(clampPositionMs(-500, 4000), 0);
    assert.equal(clampPositionMs(4500, 4000), 4000);
  });

  test("a non-finite position is 0", () => {
    assert.equal(clampPositionMs(Number.NaN, 4000), 0);
    assert.equal(clampPositionMs(Infinity, 4000), 0);
  });

  test("an unknown duration clamps only the floor", () => {
    assert.equal(clampPositionMs(2000, 0), 2000);
    assert.equal(clampPositionMs(-500, 0), 0);
    assert.equal(clampPositionMs(2000, -1), 2000);
  });
});

describe("fractionToMs", () => {
  test("maps a tap fraction to a start offset", () => {
    assert.equal(fractionToMs(0, 3510), 0);
    assert.equal(fractionToMs(0.5, 4000), 2000);
    assert.equal(fractionToMs(1, 3510), 3510);
    assert.equal(fractionToMs(0.25, 4000), 1000);
  });

  test("out-of-range fractions saturate at the ends", () => {
    assert.equal(fractionToMs(-0.5, 4000), 0);
    assert.equal(fractionToMs(1.5, 4000), 4000);
  });

  test("an unknown duration means start at 0", () => {
    assert.equal(fractionToMs(0.5, 0), 0);
    assert.equal(fractionToMs(0.5, -1), 0);
  });

  test("rounds to whole milliseconds", () => {
    assert.equal(fractionToMs(0.5, 3511), 1756);
  });
});

describe("positionToFraction", () => {
  test("maps a playhead to a 0..1 fraction", () => {
    assert.equal(positionToFraction(0, 4000), 0);
    assert.equal(positionToFraction(2000, 4000), 0.5);
    assert.equal(positionToFraction(4000, 4000), 1);
  });

  test("saturates past the end and below 0", () => {
    assert.equal(positionToFraction(5000, 4000), 1);
    assert.equal(positionToFraction(-100, 4000), 0);
  });

  test("an unknown duration has no fraction", () => {
    assert.equal(positionToFraction(2000, 0), 0);
  });
});
