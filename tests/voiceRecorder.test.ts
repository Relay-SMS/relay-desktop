/**
 * node:test for the pure voice-recording helpers in
 * `src/lib/voiceRecorder.ts` (round 69, item 2): the recorder state
 * machine, the 280 KB cap math (MR122 AMR-NB in 3GP), and the voice
 * label. The mic + encoder live in `voiceCapture.ts` and are
 * device-verified, not covered here. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/voiceRecorder.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  VOICE_AMR_BYTES_PER_SECOND,
  VOICE_WB_BYTES_PER_SECOND,
  estimateVoiceFileBytes,
  maxVoiceDurationMs,
  nextVoiceRecorderState,
  voiceFitsCap,
  voiceLabel,
} = await import("../src/lib/voiceRecorder.ts");
const { MMS_PAYLOAD_CAP_BYTES } = await import("../src/lib/mediaPrep.ts");

describe("voice cap math (MR122 AMR-NB in 3GP, 280 KB cap)", () => {
  test("a second of audio is 1600 bytes of frames plus the envelope", () => {
    assert.equal(VOICE_AMR_BYTES_PER_SECOND, 1600);
    // 50 frames × 32 B + 6 magic + 512 fixed boxes + 50 × 4 B stsz.
    assert.equal(estimateVoiceFileBytes(1000, "nb"), 6 + 1600 + 512 + 200);
    assert.equal(estimateVoiceFileBytes(0, "nb"), 6 + 512);
  });

  test("the max duration fits the cap and one frame more does not", () => {
    const max = maxVoiceDurationMs("nb");
    assert.ok(max > 0);
    assert.equal(max % 20, 0);
    assert.ok(voiceFitsCap(max, "nb"));
    assert.ok(!voiceFitsCap(max + 20, "nb"));
    assert.ok(estimateVoiceFileBytes(max, "nb") <= MMS_PAYLOAD_CAP_BYTES);
    // ~2½ minutes at MR122 — the recorder auto-stops here.
    assert.ok(max >= 150_000 && max <= 170_000);
  });

  test("a caption shares the cap with the clip", () => {
    assert.ok(!voiceFitsCap(maxVoiceDurationMs("nb"), "nb", 1024));
    assert.ok(voiceFitsCap(60_000, "nb", 1024));
  });
});

describe("voice cap math (AMR-WB mode 2 in 3GP, 280 KB cap)", () => {
  test("a second of wideband audio is 1650 bytes of frames plus the envelope", () => {
    assert.equal(VOICE_WB_BYTES_PER_SECOND, 1650);
    // 50 frames × 33 B + 9 magic + 512 fixed boxes + 50 × 4 B stsz.
    assert.equal(estimateVoiceFileBytes(1000, "wb"), 9 + 1650 + 512 + 200);
    assert.equal(estimateVoiceFileBytes(0, "wb"), 9 + 512);
  });

  test("the wideband max duration fits the cap and one frame more does not", () => {
    const max = maxVoiceDurationMs("wb");
    assert.ok(max > 0);
    assert.equal(max % 20, 0);
    assert.ok(voiceFitsCap(max, "wb"));
    assert.ok(!voiceFitsCap(max + 20, "wb"));
    assert.ok(estimateVoiceFileBytes(max, "wb") <= MMS_PAYLOAD_CAP_BYTES);
    // ~2½ minutes at MD1265 — a touch shorter than NB (33 B frames).
    assert.ok(max >= 150_000 && max <= 160_000);
  });

  test("the codec-less calls default to wideband (the round-71 default)", () => {
    assert.equal(estimateVoiceFileBytes(1000), 9 + 1650 + 512 + 200);
    assert.equal(maxVoiceDurationMs(), maxVoiceDurationMs("wb"));
    assert.ok(voiceFitsCap(maxVoiceDurationMs()));
    assert.ok(!voiceFitsCap(maxVoiceDurationMs() + 20));
  });

  test("a caption shares the cap with the wideband clip", () => {
    assert.ok(!voiceFitsCap(maxVoiceDurationMs("wb"), "wb", 1024));
    assert.ok(voiceFitsCap(60_000, "wb", 1024));
  });
});

describe("voiceLabel", () => {
  test("matches the phone's voice label", () => {
    assert.equal(voiceLabel(4000), "🎤 0:04");
    assert.equal(voiceLabel(65000), "🎤 1:05");
    assert.equal(voiceLabel(0), "🎤 0:00");
  });
});

describe("nextVoiceRecorderState", () => {
  const file = new File(["x"], "Voice message", { type: "audio/3gpp" });

  test("the happy path: idle → requesting → recording → encoding → ready", () => {
    let state = nextVoiceRecorderState({ status: "idle" }, { type: "request" });
    assert.equal(state.status, "requesting");
    state = nextVoiceRecorderState(state, {
      type: "started",
      startedAtMs: 1000,
    });
    assert.deepEqual(state, { status: "recording", startedAtMs: 1000 });
    state = nextVoiceRecorderState(state, { type: "stop" });
    assert.equal(state.status, "encoding");
    state = nextVoiceRecorderState(state, {
      type: "encoded",
      file,
      durationMs: 4000,
    });
    assert.deepEqual(state, { status: "ready", file, durationMs: 4000 });
  });

  test("cancel works from requesting / recording / encoding, reset from anywhere", () => {
    const recording = { status: "recording", startedAtMs: 1 } as const;
    assert.equal(
      nextVoiceRecorderState(recording, { type: "cancel" }).status,
      "cancelled",
    );
    assert.equal(
      nextVoiceRecorderState({ status: "encoding" }, { type: "cancel" })
        .status,
      "cancelled",
    );
    assert.equal(
      nextVoiceRecorderState(
        { status: "error", message: "no mic" },
        { type: "reset" },
      ).status,
      "idle",
    );
    assert.equal(
      nextVoiceRecorderState(
        { status: "ready", file, durationMs: 1 },
        { type: "reset" },
      ).status,
      "idle",
    );
  });

  test("a mic denial lands in error; a failed encode does too", () => {
    const denied = nextVoiceRecorderState(
      { status: "requesting" },
      { type: "failed", message: "Microphone isn't available." },
    );
    assert.deepEqual(denied, {
      status: "error",
      message: "Microphone isn't available.",
    });
    assert.equal(
      nextVoiceRecorderState(
        { status: "encoding" },
        { type: "failed", message: "encode failed" },
      ).status,
      "error",
    );
  });

  test("nonsense events are no-ops — a late callback can't wedge the panel", () => {
    const idle = { status: "idle" } as const;
    assert.equal(nextVoiceRecorderState(idle, { type: "stop" }), idle);
    assert.equal(
      nextVoiceRecorderState(idle, {
        type: "encoded",
        file,
        durationMs: 1,
      }),
      idle,
    );
    const recording = { status: "recording", startedAtMs: 1 } as const;
    assert.equal(
      nextVoiceRecorderState(recording, { type: "request" }),
      recording,
    );
    // A second "started" while already recording changes nothing.
    assert.equal(
      nextVoiceRecorderState(recording, {
        type: "started",
        startedAtMs: 9999,
      }),
      recording,
    );
    // Ready ignores a stop; only reset / cancel move it.
    const ready = { status: "ready", file, durationMs: 1 } as const;
    assert.equal(nextVoiceRecorderState(ready, { type: "stop" }), ready);
  });
});
