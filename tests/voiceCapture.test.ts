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
  rustClipToFile,
  s16BytesToFloat32,
} = await import("../src/lib/voiceCapture.ts");
const { micButtonClassName } = await import("../src/lib/voiceRecorder.ts");
const { extractAmrFrom3gp } = await import("../src/lib/amr.ts");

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

describe("rustClipToFile (round 71, item 20 — the Rust clip → 3GP file)", () => {
  // One synthetic AMR-WB mode-2 frame (33 B) as raw storage bytes.
  const wbFrame = new Uint8Array(33);
  wbFrame[0] = (2 << 3) | 0x04;
  const wbRaw = new Uint8Array([
    0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a, // "#!AMR-WB\n"
    ...wbFrame,
    ...wbFrame,
  ]);
  const wbB64 = Buffer.from(wbRaw).toString("base64");

  test("a wideband clip wraps its Rust-encoded bytes straight into 3GP", async () => {
    const { file, durationMs } = await rustClipToFile({
      encoding: "amr-wb",
      data_b64: wbB64,
      sample_rate: 16000,
      duration_ms: 40,
    });
    assert.equal(file.name, "Voice message");
    assert.equal(file.type, "audio/3gpp");
    assert.equal(durationMs, 40);
    const extracted = extractAmrFrom3gp(
      new Uint8Array(await file.arrayBuffer()),
    );
    assert.ok(extracted !== null);
    assert.deepEqual(extracted, wbRaw);
  });

  test("a wideband clip with a zero duration is nothing recorded", async () => {
    await assert.rejects(
      rustClipToFile({
        encoding: "amr-wb",
        data_b64: wbB64,
        sample_rate: 16000,
        duration_ms: 0,
      }),
      /Nothing was recorded/,
    );
  });

  test("wideband bytes that are not AMR-WB fail instead of staging garbage", async () => {
    const junk = Buffer.from([1, 2, 3, 4]).toString("base64");
    await assert.rejects(
      rustClipToFile({
        encoding: "amr-wb",
        data_b64: junk,
        sample_rate: 16000,
        duration_ms: 40,
      }),
      /couldn't be encoded/,
    );
  });

  test("a narrowband clip with no samples is nothing recorded", async () => {
    await assert.rejects(
      rustClipToFile({
        encoding: "pcm",
        data_b64: "",
        sample_rate: 8000,
        duration_ms: 40,
      }),
      /Nothing was recorded/,
    );
  });
});
