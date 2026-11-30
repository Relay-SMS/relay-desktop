/**
 * node:test for the 3GP muxer in `src/lib/voice3gp.ts` (round 69,
 * item 2 — desktop voice recording): raw AMR-NB bytes wrap into
 * the phone's own recording shape (`audio/3gpp`, one frame per
 * sample), and the desktop's own extractor (`extractAmrFrom3gp` in
 * `src/lib/amr.ts`) reads them back — frame for frame, through the
 * sample-table path, which is what Android's MediaExtractor walks
 * too. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/voice3gp.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { wrapAmrIn3gp, wrapAmrWbIn3gp, splitAmrFrames, splitAmrWbFrames } =
  await import("../src/lib/voice3gp.ts");
const { extractAmrFrom3gp } = await import("../src/lib/amr.ts");

const MAGIC = [0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]; // "#!AMR\n"
const MAGIC_WB = [0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a]; // "#!AMR-WB\n"

/** One synthetic AMR-WB frame of the given mode (the header byte
 * carries the mode in bits 3–6; the payload is zeros — the muxer
 * and extractor walk lengths, never decode). */
function frameWb(mode: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  out[0] = (mode << 3) | 0x04;
  return out;
}

/** Raw AMR-WB: magic + one mode-2 (MD1265, 33 B) frame per 20 ms. */
function rawAmrWb(frameCount: number): Uint8Array {
  const parts = [new Uint8Array(MAGIC_WB)];
  for (let i = 0; i < frameCount; i++) parts.push(frameWb(2, 33));
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

/** One synthetic AMR-NB frame of the given mode (the header byte
 * carries the mode in bits 3–6; the payload is zeros — the muxer
 * and extractor walk lengths, never decode). */
function frame(mode: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  out[0] = (mode << 3) | 0x04;
  return out;
}

/** Raw AMR: magic + one mode-7 (MR122, 32 B) frame per 20 ms. */
function rawAmr(frameCount: number): Uint8Array {
  const parts = [new Uint8Array(MAGIC)];
  for (let i = 0; i < frameCount; i++) parts.push(frame(7, 32));
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

describe("splitAmrFrames", () => {
  test("splits mixed-mode frames and keeps their bytes", () => {
    const raw = new Uint8Array([
      ...MAGIC,
      ...frame(0, 13),
      ...frame(7, 32),
      ...frame(4, 20),
    ]);
    const frames = splitAmrFrames(raw);
    assert.ok(frames !== null);
    assert.equal(frames.length, 3);
    assert.deepEqual(
      frames.map((f) => f.length),
      [13, 32, 20],
    );
  });

  test("rejects a wrong magic, a truncated frame, and magic-only input", () => {
    assert.equal(splitAmrFrames(new Uint8Array([1, 2, 3])), null);
    assert.equal(
      splitAmrFrames(new Uint8Array([...MAGIC, ...frame(7, 32).slice(0, 10)])),
      null,
    );
    assert.equal(splitAmrFrames(new Uint8Array(MAGIC)), null);
    assert.equal(splitAmrFrames(new Uint8Array(0)), null);
  });
});

describe("wrapAmrIn3gp", () => {
  test("a 1 s clip round-trips through the desktop's own extractor", () => {
    const raw = rawAmr(50);
    const wrapped = wrapAmrIn3gp(raw);
    assert.ok(wrapped !== null);
    // A 3GP file, not raw AMR: the `ftyp` box leads.
    assert.equal(
      String.fromCharCode(...wrapped.subarray(4, 8)),
      "ftyp",
    );
    const extracted = extractAmrFrom3gp(wrapped);
    assert.ok(extracted !== null);
    assert.deepEqual(extracted, raw);
  });

  test("a single frame and a long clip round-trip too", () => {
    for (const count of [1, 2, 500]) {
      const raw = rawAmr(count);
      const extracted = extractAmrFrom3gp(wrapAmrIn3gp(raw) as Uint8Array);
      assert.ok(extracted !== null);
      assert.deepEqual(extracted, raw);
    }
  });

  test("mixed modes round-trip (the encoder may change mode mid-clip)", () => {
    const raw = new Uint8Array([
      ...MAGIC,
      ...frame(0, 13),
      ...frame(7, 32),
      ...frame(7, 32),
      ...frame(2, 16),
      ...frame(7, 32),
    ]);
    const extracted = extractAmrFrom3gp(wrapAmrIn3gp(raw) as Uint8Array);
    assert.ok(extracted !== null);
    assert.deepEqual(extracted, raw);
  });

  test("rejects non-AMR input instead of muxing garbage", () => {
    assert.equal(wrapAmrIn3gp(new Uint8Array([1, 2, 3])), null);
    assert.equal(wrapAmrIn3gp(new Uint8Array(MAGIC)), null);
  });
});

describe("splitAmrWbFrames (round 71, item 20 — wideband)", () => {
  test("splits mode-2 frames and keeps their bytes", () => {
    const raw = new Uint8Array([
      ...MAGIC_WB,
      ...frameWb(2, 33),
      ...frameWb(2, 33),
      ...frameWb(8, 61),
    ]);
    const frames = splitAmrWbFrames(raw);
    assert.ok(frames !== null);
    assert.equal(frames.length, 3);
    assert.deepEqual(
      frames.map((f) => f.length),
      [33, 33, 61],
    );
  });

  test("rejects a wrong magic, a truncated frame, and magic-only input", () => {
    // Narrowband magic is the wrong magic here.
    assert.equal(splitAmrWbFrames(new Uint8Array(MAGIC)), null);
    assert.equal(splitAmrWbFrames(new Uint8Array([1, 2, 3])), null);
    assert.equal(
      splitAmrWbFrames(
        new Uint8Array([...MAGIC_WB, ...frameWb(2, 33).slice(0, 10)]),
      ),
      null,
    );
    assert.equal(splitAmrWbFrames(new Uint8Array(MAGIC_WB)), null);
    assert.equal(splitAmrWbFrames(new Uint8Array(0)), null);
  });
});

describe("wrapAmrWbIn3gp (round 71, item 20 — wideband)", () => {
  test("a 1 s clip round-trips through the desktop's own extractor", () => {
    const raw = rawAmrWb(50);
    const wrapped = wrapAmrWbIn3gp(raw);
    assert.ok(wrapped !== null);
    // A 3GP file, not raw AMR: the `ftyp` box leads.
    assert.equal(
      String.fromCharCode(...wrapped.subarray(4, 8)),
      "ftyp",
    );
    const extracted = extractAmrFrom3gp(wrapped);
    assert.ok(extracted !== null);
    assert.deepEqual(extracted, raw);
  });

  test("a single frame and a long clip round-trip too", () => {
    for (const count of [1, 2, 500]) {
      const raw = rawAmrWb(count);
      const extracted = extractAmrFrom3gp(wrapAmrWbIn3gp(raw) as Uint8Array);
      assert.ok(extracted !== null);
      assert.deepEqual(extracted, raw);
    }
  });

  test("mixed modes round-trip (the encoder may change mode mid-clip)", () => {
    const raw = new Uint8Array([
      ...MAGIC_WB,
      ...frameWb(2, 33),
      ...frameWb(2, 33),
      ...frameWb(8, 61),
      ...frameWb(0, 18),
      ...frameWb(2, 33),
    ]);
    const extracted = extractAmrFrom3gp(wrapAmrWbIn3gp(raw) as Uint8Array);
    assert.ok(extracted !== null);
    assert.deepEqual(extracted, raw);
  });

  test("rejects non-AMR-WB input instead of muxing garbage", () => {
    assert.equal(wrapAmrWbIn3gp(new Uint8Array([1, 2, 3])), null);
    assert.equal(wrapAmrWbIn3gp(new Uint8Array(MAGIC_WB)), null);
    // Narrowband bytes are not wideband bytes.
    assert.equal(wrapAmrWbIn3gp(rawAmr(50)), null);
  });
});
