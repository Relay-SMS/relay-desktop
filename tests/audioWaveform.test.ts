/**
 * node:test for the voice-player helpers in `src/lib/audioWaveform.ts`
 * and `src/lib/amr.ts` (pure math + the 3GP box walk + the WASM AMR
 * decode on synthetic frames). Run with plain node (no test
 * framework in package.json):
 *
 *   node --test tests/audioWaveform.test.ts
 *
 * The controller (`audioPlayback.ts`) and the component
 * (`VoicePlayer.tsx`) need WebAudio + React and are device-verified,
 * not covered here.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  WAVE_BAR_COUNT,
  computePeaks,
  formatDurationMs,
} from "../src/lib/audioWaveform.ts";
import { decodeAmr, extractAmrFrom3gp } from "../src/lib/amr.ts";

describe("computePeaks", () => {
  test("an empty clip renders the flat placeholder wave", () => {
    const peaks = computePeaks(new Float32Array(0));
    assert.equal(peaks.length, WAVE_BAR_COUNT);
    assert.ok(peaks.every((p) => p === 0.12));
  });

  test("a constant signal fills every bar", () => {
    const peaks = computePeaks(new Float32Array(8000).fill(0.5));
    assert.equal(peaks.length, WAVE_BAR_COUNT);
    assert.ok(peaks.every((p) => p === 1));
  });

  test("peaks normalize to the loudest bar", () => {
    // First half loud (1.0), second half half as loud (0.5).
    const pcm = new Float32Array(8000);
    pcm.fill(1.0, 0, 4000);
    pcm.fill(0.5, 4000);
    const peaks = computePeaks(pcm, 4);
    assert.deepEqual(peaks, [1, 1, 0.5, 0.5]);
  });

  test("silence floors at 0.12, not 0", () => {
    const peaks = computePeaks(new Float32Array(8000), 4);
    assert.deepEqual(peaks, [0.12, 0.12, 0.12, 0.12]);
  });

  test("a single spike lands in one bar only", () => {
    const pcm = new Float32Array(8000);
    pcm[100] = 1.0;
    const peaks = computePeaks(pcm, 4);
    assert.equal(peaks[0], 1);
    assert.ok(peaks.slice(1).every((p) => p === 0.12));
  });
});

describe("formatDurationMs", () => {
  test("formats m:ss", () => {
    assert.equal(formatDurationMs(0), "0:00");
    assert.equal(formatDurationMs(4000), "0:04");
    assert.equal(formatDurationMs(59999), "0:59");
    assert.equal(formatDurationMs(65000), "1:05");
    assert.equal(formatDurationMs(600000), "10:00");
  });

  test("clamps negatives to 0:00", () => {
    assert.equal(formatDurationMs(-500), "0:00");
  });
});

describe("extractAmrFrom3gp", () => {
  /** A minimal 3GP: an `ftyp` box + an `mdat` box of AMR frames. */
  function make3gp(frames: number, mode = 0): Uint8Array {
    // Mode 0 frames are 13 bytes: header 0x04 (FT 0, Q 1) + 12 zeros.
    const frameBytes = 13;
    const ftyp = new Uint8Array([
      0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, // size 24, "ftyp"
      0x33, 0x67, 0x70, 0x34, 0, 0, 0, 0, // "3gp4", minor 0
      0x33, 0x67, 0x70, 0x34, 0x33, 0x67, 0x70, 0x36,
    ]);
    const mdatSize = 8 + frames * frameBytes;
    const mdat = new Uint8Array(mdatSize);
    mdat[0] = (mdatSize >> 24) & 0xff;
    mdat[1] = (mdatSize >> 16) & 0xff;
    mdat[2] = (mdatSize >> 8) & 0xff;
    mdat[3] = mdatSize & 0xff;
    mdat.set([0x6d, 0x64, 0x61, 0x74], 4); // "mdat"
    for (let i = 0; i < frames; i++) {
      mdat[8 + i * frameBytes] = (mode << 3) | 0x04;
    }
    const out = new Uint8Array(ftyp.length + mdat.length);
    out.set(ftyp, 0);
    out.set(mdat, ftyp.length);
    return out;
  }

  test("extracts AMR frames with the magic prepended", () => {
    const raw = extractAmrFrom3gp(make3gp(50));
    assert.ok(raw !== null);
    assert.equal(raw.length, 6 + 50 * 13);
    assert.equal(
      String.fromCharCode(...raw.slice(0, 6)),
      "#!AMR\n",
    );
    assert.equal(raw[6], 0x04);
  });

  test("no mdat box returns null", () => {
    const ftypOnly = new Uint8Array([
      0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70,
    ]);
    assert.equal(extractAmrFrom3gp(ftypOnly), null);
  });

  test("a truncated final frame returns null", () => {
    const good = make3gp(10);
    // Chop the last frame in half — the walk must reject the box.
    assert.equal(extractAmrFrom3gp(good.slice(0, good.length - 6)), null);
  });

  test("garbage in mdat returns null", () => {
    const bytes = make3gp(10);
    // Corrupt a mid-box frame header so the walk lands off-frame:
    // mode 7 is 32 bytes, so a 0x3c header mid-stream derails it.
    bytes[bytes.length - 13 * 5] = 0x3c;
    assert.equal(extractAmrFrom3gp(bytes), null);
  });
});

describe("decodeAmr (WASM)", () => {
  test("decodes synthetic AMR-NB frames to 8 kHz PCM", async () => {
    const frames = 50;
    const buf = new Uint8Array(6 + frames * 13);
    buf.set([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]); // "#!AMR\n"
    for (let i = 0; i < frames; i++) buf[6 + i * 13] = 0x04;
    const { pcm, sampleRate } = await decodeAmr(buf);
    assert.equal(sampleRate, 8000);
    assert.equal(pcm.length, frames * 160);
  });

  test("rejects bytes without an AMR header", async () => {
    await assert.rejects(
      decodeAmr(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
      /not valid AMR/,
    );
  });
});
