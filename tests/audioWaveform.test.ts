/**
 * node:test for the voice-player helpers in `src/lib/audioWaveform.ts`
 * and `src/lib/amr.ts` (pure math + the 3GP box walk + the WASM AMR
 * decode on synthetic frames). Run with plain node (no test
 * framework in package.json):
 *
 *   node --test tests/audioWaveform.test.ts
 *
 * The controller (`audioPlayback.ts`) and the component
 * (`VoicePlayer.tsx`) need the `<audio>` element + React and are
 * device-verified, not covered here.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  WAVE_BAR_COUNT,
  computePeaks,
  decodeWavPcm,
  encodeWavPcm,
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

  test("a second mdat box is read too (fragmented file)", () => {
    // Two mdat boxes, 100 + 50 frames, no moov: the old extractor
    // read only the first and silently lost the second's second.
    const frames = (n: number) => {
      const out = new Uint8Array(n * 13);
      for (let i = 0; i < n; i++) out[i * 13] = 0x04;
      return out;
    };
    const box = (type: string, payload: Uint8Array) => {
      const out = new Uint8Array(8 + payload.length);
      const size = out.length;
      out[0] = (size >> 24) & 0xff;
      out[1] = (size >> 16) & 0xff;
      out[2] = (size >> 8) & 0xff;
      out[3] = size & 0xff;
      out.set(
        [...type].map((c) => c.charCodeAt(0)),
        4,
      );
      out.set(payload, 8);
      return out;
    };
    const ftyp = new Uint8Array([
      0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x33, 0x67, 0x70, 0x34, 0, 0, 0, 0,
      0x33, 0x67, 0x70, 0x34, 0x33, 0x67, 0x70, 0x36,
    ]);
    const file = new Uint8Array(
      ftyp.length + (8 + 100 * 13) + (8 + 50 * 13),
    );
    file.set(ftyp, 0);
    file.set(box("mdat", frames(100)), ftyp.length);
    file.set(box("mdat", frames(50)), ftyp.length + 8 + 100 * 13);
    const raw = extractAmrFrom3gp(file);
    assert.ok(raw !== null);
    assert.equal(raw.length, 6 + 150 * 13);
  });

  test("a derailed second mdat still yields the first box's frames", () => {
    const good = make3gp(10);
    // Append a second mdat whose frames derail (a 0x3c header).
    const bad = new Uint8Array(8 + 13);
    bad[0] = 0; bad[1] = 0; bad[2] = 0; bad[3] = 21;
    bad.set([0x6d, 0x64, 0x61, 0x74], 4);
    bad[8] = 0x3c;
    const file = new Uint8Array(good.length + bad.length);
    file.set(good, 0);
    file.set(bad, good.length);
    const raw = extractAmrFrom3gp(file);
    assert.ok(raw !== null);
    assert.equal(raw.length, 6 + 10 * 13);
  });
});

describe("extractAmrFrom3gp via the sample table", () => {
  /** Build a box: [size u32][type][payload]. */
  function box(type: string, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(8 + payload.length);
    const size = out.length;
    out[0] = (size >> 24) & 0xff;
    out[1] = (size >> 16) & 0xff;
    out[2] = (size >> 8) & 0xff;
    out[3] = size & 0xff;
    out.set(
      [...type].map((c) => c.charCodeAt(0)),
      4,
    );
    out.set(payload, 8);
    return out;
  }

  function u32(n: number): Uint8Array {
    return new Uint8Array([
      (n >> 24) & 0xff,
      (n >> 16) & 0xff,
      (n >> 8) & 0xff,
      n & 0xff,
    ]);
  }

  function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(
      parts.reduce((s, p) => s + p.length, 0),
    );
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }

  const FTYP = new Uint8Array([
    0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x33, 0x67, 0x70, 0x34, 0, 0, 0, 0,
    0x33, 0x67, 0x70, 0x34, 0x33, 0x67, 0x70, 0x36,
  ]);

  function amrFrames(n: number, mode = 0, size = 13): Uint8Array {
    const out = new Uint8Array(n * size);
    for (let i = 0; i < n; i++) out[i * size] = (mode << 3) | 0x04;
    return out;
  }

  /**
   * A real-structure 3GP: ftyp + moov (one `soun` trak, stsd samr /
   * sawb, stsz / stsc / stco) + one mdat per chunk. `chunks` gives
   * the frame count per chunk; `junk` appends trailing bytes to the
   * last mdat (the sample table still wins — the walk would derail).
   */
  function make3gpWithMoov(
    chunks: number[],
    opts: { wideband?: boolean; junk?: number } = {},
  ): Uint8Array {
    const frameSize = opts.wideband ? 18 : 13;
    const format = opts.wideband ? "sawb" : "samr";
    const total = chunks.reduce((s, n) => s + n, 0);
    // Sizes first: the moov comes before the mdat boxes, so the
    // chunk offsets depend on the moov's own length — build it
    // twice (offsets are stable: the moov length doesn't depend on
    // the offset values).
    const buildMoov = (offsets: number[]): Uint8Array => {
      const stsdEntry = concat([
        u32(36),
        new Uint8Array([...format].map((c) => c.charCodeAt(0))),
        new Uint8Array(28),
      ]);
      const stsd = box(
        "stsd",
        concat([new Uint8Array(4), u32(1), stsdEntry]),
      );
      const stts = box(
        "stts",
        concat([new Uint8Array(4), u32(1), u32(total), u32(160)]),
      );
      const stscEntries = chunks.map((n, i) =>
        concat([u32(i + 1), u32(n), u32(1)]),
      );
      const stsc = box(
        "stsc",
        concat([new Uint8Array(4), u32(chunks.length), ...stscEntries]),
      );
      const stsz = box(
        "stsz",
        concat([new Uint8Array(4), u32(frameSize), u32(total)]),
      );
      const stco = box(
        "stco",
        concat([new Uint8Array(4), u32(offsets.length), ...offsets.map(u32)]),
      );
      const stbl = box("stbl", concat([stsd, stts, stsc, stsz, stco]));
      const hdlr = box(
        "hdlr",
        concat([
          new Uint8Array(4),
          new Uint8Array(4),
          new Uint8Array([0x73, 0x6f, 0x75, 0x6e]), // "soun"
          new Uint8Array(13),
        ]),
      );
      const mdhd = box(
        "mdhd",
        concat([
          new Uint8Array(12),
          u32(8000),
          u32(total * 160),
          new Uint8Array(4),
        ]),
      );
      const minf = box("minf", stbl);
      const mdia = box("mdia", concat([mdhd, hdlr, minf]));
      const trak = box("trak", mdia);
      return box("moov", trak);
    };
    const probe = buildMoov(chunks.map(() => 0));
    // Chunk payload offsets: ftyp + moov + each mdat header.
    const offsets: number[] = [];
    let pos = FTYP.length + probe.length + 8;
    for (const n of chunks) {
      offsets.push(pos);
      pos += n * frameSize + 8;
    }
    const moov = buildMoov(offsets);
    const mdats = chunks.map((n, i) => {
      const payload = amrFrames(n, 0, frameSize);
      const junk =
        opts.junk && i === chunks.length - 1
          ? new Uint8Array(opts.junk).fill(0xff)
          : new Uint8Array(0);
      return box("mdat", concat([payload, junk]));
    });
    return concat([FTYP, moov, ...mdats]);
  }

  test("reads every sample from the table (one chunk)", () => {
    const raw = extractAmrFrom3gp(make3gpWithMoov([150]));
    assert.ok(raw !== null);
    assert.equal(raw.length, 6 + 150 * 13);
    assert.equal(String.fromCharCode(...raw.slice(0, 6)), "#!AMR\n");
  });

  test("reads samples split across two chunks", () => {
    const raw = extractAmrFrom3gp(make3gpWithMoov([100, 50]));
    assert.ok(raw !== null);
    assert.equal(raw.length, 6 + 150 * 13);
  });

  test("trailing junk in mdat does not lose frames (table wins)", () => {
    const raw = extractAmrFrom3gp(make3gpWithMoov([100], { junk: 7 }));
    assert.ok(raw !== null);
    assert.equal(raw.length, 6 + 100 * 13);
  });

  test("a sawb track extracts with the wideband magic", () => {
    const raw = extractAmrFrom3gp(make3gpWithMoov([50], { wideband: true }));
    assert.ok(raw !== null);
    assert.equal(raw.length, 9 + 50 * 18);
    assert.equal(String.fromCharCode(...raw.slice(0, 9)), "#!AMR-WB\n");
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

describe("encodeWavPcm", () => {
  const ascii = (bytes: Uint8Array, offset: number, length: number) =>
    String.fromCharCode(...bytes.slice(offset, offset + length));

  test("writes a valid 16-bit mono WAV header", () => {
    const wav = encodeWavPcm(new Float32Array([0, 0.5, -0.5, 1, -1]), 8000);
    assert.equal(wav.length, 44 + 10);
    assert.equal(ascii(wav, 0, 4), "RIFF");
    assert.equal(ascii(wav, 8, 4), "WAVE");
    assert.equal(ascii(wav, 12, 4), "fmt ");
    assert.equal(ascii(wav, 36, 4), "data");
    const view = new DataView(wav.buffer);
    assert.equal(view.getUint32(4, true), 36 + 10);
    assert.equal(view.getUint16(20, true), 1); // PCM
    assert.equal(view.getUint16(22, true), 1); // mono
    assert.equal(view.getUint32(24, true), 8000);
    assert.equal(view.getUint32(28, true), 16000); // byte rate
    assert.equal(view.getUint16(34, true), 16); // bits per sample
    assert.equal(view.getUint32(40, true), 10);
  });

  test("scales and clamps samples to int16", () => {
    const wav = encodeWavPcm(
      new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]),
      8000,
    );
    const view = new DataView(wav.buffer);
    const samples = [0, 1, 2, 3, 4, 5, 6].map((i) =>
      view.getInt16(44 + i * 2, true),
    );
    assert.deepEqual(samples, [0, 16384, -16384, 32767, -32768, 32767, -32768]);
  });

  test("an empty clip encodes to a header-only file", () => {
    const wav = encodeWavPcm(new Float32Array(0), 8000);
    assert.equal(wav.length, 44);
    assert.equal(new DataView(wav.buffer).getUint32(40, true), 0);
  });

  test("round-trips through decodeWavPcm", () => {
    const pcm = new Float32Array([0, 0.25, -0.25, 0.5, -0.5, 1, -1]);
    const parsed = decodeWavPcm(encodeWavPcm(pcm, 16000));
    assert.ok(parsed !== null);
    assert.equal(parsed.sampleRate, 16000);
    assert.equal(parsed.pcm.length, pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      // 16-bit quantization: within one step of the original.
      assert.ok(Math.abs(parsed.pcm[i] - pcm[i]) < 1 / 32768 + 1e-6);
    }
  });
});

describe("decodeWavPcm", () => {
  test("rejects non-WAV bytes", () => {
    assert.equal(decodeWavPcm(new Uint8Array(100)), null);
    assert.equal(decodeWavPcm(new Uint8Array([1, 2, 3])), null);
  });

  test("reads 8-bit unsigned PCM", () => {
    // 8-bit mono WAV: silence (128), full-scale high (255), low (0).
    const wav = encodeWavPcm(new Float32Array(0), 8000);
    const bytes = new Uint8Array(44 + 3);
    bytes.set(wav.subarray(0, 44), 0);
    const view = new DataView(bytes.buffer);
    view.setUint16(34, 8, true);
    view.setUint32(28, 8000, true);
    view.setUint32(40, 3, true);
    view.setUint32(4, 36 + 3, true);
    bytes.set([128, 255, 0], 44);
    const parsed = decodeWavPcm(bytes);
    assert.ok(parsed !== null);
    assert.equal(parsed.pcm.length, 3);
    assert.equal(parsed.pcm[0], 0);
    assert.ok(Math.abs(parsed.pcm[1] - 127 / 128) < 1e-6);
    assert.equal(parsed.pcm[2], -1);
  });

  test("reads channel 0 of a stereo file", () => {
    const pcm = new Float32Array([0.5, -0.5, 0.25, -0.25]);
    const wav = encodeWavPcm(pcm, 8000);
    // Re-tag the mono file as stereo: the parser takes every other
    // frame's first channel (frames are L,R pairs here).
    const view = new DataView(wav.buffer);
    view.setUint16(22, 2, true);
    view.setUint32(28, 32000, true);
    const parsed = decodeWavPcm(wav);
    assert.ok(parsed !== null);
    assert.equal(parsed.pcm.length, 2);
    assert.ok(Math.abs(parsed.pcm[0] - 0.5) < 1 / 32768 + 1e-6);
    assert.ok(Math.abs(parsed.pcm[1] - 0.25) < 1 / 32768 + 1e-6);
  });

  test("rejects a truncated data chunk", () => {
    const wav = encodeWavPcm(new Float32Array([0, 0.5, 0.5]), 8000);
    const cut = wav.slice(0, 46); // header + one sample of three
    assert.equal(decodeWavPcm(cut), null);
  });
});
