/**
 * node:test for the round-70 voice-capture changes in
 * `src/lib/voiceCapture.ts` and the notes mic button rule in
 * `src/lib/voiceRecorder.ts`: the getUserMedia error mapping, the
 * Rust-PCM helpers (base64 → s16 → f32), and the mic button colour
 * (blue for notes and encrypted threads, green for plain ones).
 * The actual mic + encoder are device-verified, not covered here.
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/voiceCapture.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  base64ToBytes,
  micErrorMessage,
  s16BytesToFloat32,
} = await import("../src/lib/voiceCapture.ts");
const { micButtonClassName } = await import("../src/lib/voiceRecorder.ts");

describe("micErrorMessage (getUserMedia failure → specific message)", () => {
  test("a denial names the permission, not a generic 'not available'", () => {
    const message = micErrorMessage({ name: "NotAllowedError" });
    assert.match(message, /denied/i);
    assert.match(message, /allow the microphone/i);
    assert.doesNotMatch(message, /isn't available/);
  });

  test("a security denial is a permission message too", () => {
    assert.match(
      micErrorMessage({ name: "SecurityError" }),
      /allow the microphone/i,
    );
  });

  test("no mic found names the missing device", () => {
    const message = micErrorMessage({ name: "NotFoundError" });
    assert.match(message, /No microphone was found/i);
    assert.match(message, /connected/i);
  });

  test("an overconstrained request is a missing-device message too", () => {
    assert.match(
      micErrorMessage({ name: "OverconstrainedError" }),
      /No microphone was found/i,
    );
  });

  test("a busy / unstartable mic names the conflict", () => {
    const message = micErrorMessage({ name: "NotReadableError" });
    assert.match(message, /busy/i);
    assert.match(message, /close other apps/i);
  });

  test("an abort mid-request is a busy-mic message too", () => {
    assert.match(
      micErrorMessage({ name: "AbortError" }),
      /busy or couldn't be started/i,
    );
  });

  test("an unknown failure falls back to the generic permission line", () => {
    assert.equal(
      micErrorMessage({ name: "SomethingElse" }),
      "Microphone isn't available — check the microphone permission and try again.",
    );
    assert.equal(
      micErrorMessage(new Error("boom")),
      "Microphone isn't available — check the microphone permission and try again.",
    );
    assert.equal(
      micErrorMessage(undefined),
      "Microphone isn't available — check the microphone permission and try again.",
    );
  });
});

describe("base64ToBytes (Rust PCM → bytes)", () => {
  test("decodes a known base64 string", () => {
    // "AAhA" = bytes [0, 8, 64].
    assert.deepEqual(Array.from(base64ToBytes("AAhA")), [0, 8, 64]);
  });

  test("round-trips arbitrary bytes", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 200, 255, 0, 42]);
    const b64 = Buffer.from(bytes).toString("base64");
    assert.deepEqual(base64ToBytes(b64), bytes);
  });

  test("an empty string decodes to no bytes", () => {
    assert.equal(base64ToBytes("").length, 0);
  });
});

describe("s16BytesToFloat32 (Rust PCM → AMR worker samples)", () => {
  test("silence, halves, and the extremes convert exactly", () => {
    // s16le: 0, 16384, -16384, 32767, -32768.
    const bytes = new Uint8Array([
      0, 0, 0, 64, 0, 192, 255, 127, 0, 128,
    ]);
    const samples = s16BytesToFloat32(bytes);
    assert.equal(samples.length, 5);
    assert.equal(samples[0], 0);
    assert.equal(samples[1], 0.5);
    assert.equal(samples[2], -0.5);
    assert.ok(Math.abs(samples[3] - 32767 / 32768) < 1e-9);
    assert.equal(samples[4], -1);
  });

  test("negatives sign-extend (a plain low | high << 8 would not)", () => {
    // -1 as s16le is 0xFFFF; unsigned it would read as 65535 → 2.0.
    const samples = s16BytesToFloat32(new Uint8Array([255, 255]));
    assert.ok(samples[0] < 0);
    assert.ok(Math.abs(samples[0] - -1 / 32768) < 1e-9);
  });

  test("an odd trailing byte is dropped, not read as a sample", () => {
    const samples = s16BytesToFloat32(new Uint8Array([0, 64, 99]));
    assert.equal(samples.length, 1);
    assert.equal(samples[0], 0.5);
  });
});

describe("micButtonClassName (round 70: notes stay blue)", () => {
  test("a note composer is blue (no plain class)", () => {
    assert.equal(micButtonClassName(false, true), "mic-button");
  });

  test("an encrypted thread is blue", () => {
    assert.equal(micButtonClassName(true, false), "mic-button");
  });

  test("an encrypted note is blue", () => {
    assert.equal(micButtonClassName(true, true), "mic-button");
  });

  test("a plain thread is green (the plain class)", () => {
    assert.equal(
      micButtonClassName(false, false),
      "mic-button composer-btn-plain",
    );
  });
});
