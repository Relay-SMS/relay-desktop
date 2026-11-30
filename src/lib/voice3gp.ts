/**
 * Wrap raw AMR bytes in a minimal 3GP container (round 69, item 2 —
 * desktop voice recording; round 71, item 20 — AMR-WB).
 *
 * The phone records voice as AMR inside 3GP (`audio/3gpp`, one
 * frame per sample — see the round-60 note-voice test in
 * `tests/syncNotes.test.ts`), and the desktop's own player decodes
 * exactly that shape (`extractAmrFrom3gp` + `decodeAmr`). The
 * webview's AMR encoder (`benz-amr-recorder`, opencore-amr) emits
 * RAW AMR-NB (`#!AMR\n` + frames), and the Rust capture path
 * encodes AMR-WB in Rust (`amr-wb` crate, `voice_capture.rs`) and
 * emits raw AMR-WB (`#!AMR-WB\n` + frames) — so a raw upload would
 * arrive on the phone as `audio/amr`, playable by Android's
 * MediaPlayer, but NOT the shape the phone itself produces, and not
 * what its voice-bubble path keys off. This muxer closes that gap:
 * the recorded frames go out as `audio/3gpp`, byte-for-byte the
 * phone's own recording shape.
 *
 * Layout (3GPP TS 26.244 §6.5, §6.7 — values follow FFmpeg's
 * `mov_write_amr_tag`: vendor `FFMP`, decoder version 0, mode set
 * `0x81FF`, mode change period 0, 1 frame per sample):
 *
 *   ftyp `3gp4` / moov (mvhd, trak (tkhd, mdia (mdhd, hdlr `soun`,
 *   minf (smhd, dinf, stbl (stsd `samr`/`sawb` + `damr`/`dawb`,
 *   stts, stsc, stsz, stco))))) / mdat (the frames, one sample each)
 *
 * NB: timescale 8000, one frame = 20 ms = 160 timescale units.
 * WB: timescale 16000, one frame = 20 ms = 320 timescale units.
 * A single chunk holds every sample, so `stsc` has one entry and
 * `stco` one offset (the `mdat` payload start). Pure bytes —
 * covered by `tests/voice3gp.test.ts`, which round-trips the output
 * through the desktop's own `extractAmrFrom3gp`.
 */
import {
  AMR_NB_FRAME_SIZES,
  AMR_NB_MAGIC_BYTES,
  AMR_WB_MAGIC_BYTES,
  WB_FRAME_SIZES,
} from "./amr";

/** One AMR-NB frame = 20 ms = 160 units at the 8000 Hz timescale. */
const FRAME_DURATION_UNITS = 160;
/** The 3GP media timescale for AMR-NB (8000 Hz sample rate). */
const AMR_TIMESCALE = 8000;
/** One AMR-WB frame = 20 ms = 320 units at the 16000 Hz timescale. */
const WB_FRAME_DURATION_UNITS = 320;
/** The 3GP media timescale for AMR-WB (16000 Hz sample rate). */
const WB_TIMESCALE = 16000;

/** The per-codec shape of a raw AMR stream, for the frame walk and
 * the container. `entry` is the 3GP sample-entry 4CC, `decoderBox`
 * the decoder-config box (`damr` / `dawb`). */
interface AmrShape {
  magic: readonly number[];
  sizes: readonly number[];
  entry: string;
  decoderBox: string;
  timescale: number;
  frameUnits: number;
}

const AMR_NB_SHAPE: AmrShape = {
  magic: AMR_NB_MAGIC_BYTES,
  sizes: AMR_NB_FRAME_SIZES,
  entry: "samr",
  decoderBox: "damr",
  timescale: AMR_TIMESCALE,
  frameUnits: FRAME_DURATION_UNITS,
};

const AMR_WB_SHAPE: AmrShape = {
  magic: AMR_WB_MAGIC_BYTES,
  sizes: WB_FRAME_SIZES,
  entry: "sawb",
  decoderBox: "dawb",
  timescale: WB_TIMESCALE,
  frameUnits: WB_FRAME_DURATION_UNITS,
};

/** Split raw AMR bytes into their frames (magic stripped). Null when
 * the bytes are not raw AMR of this shape: wrong magic, a truncated
 * frame, or no frames at all. The frame walk mirrors `walkFrames`
 * in `amr.ts` — the same table, the same acceptance — so a muxed
 * clip is always one the extractor reads back. */
function splitAmr(
  amrBytes: Uint8Array,
  shape: AmrShape,
): Uint8Array[] | null {
  if (amrBytes.length < shape.magic.length) return null;
  for (let i = 0; i < shape.magic.length; i++) {
    if (amrBytes[i] !== shape.magic[i]) return null;
  }
  const frames: Uint8Array[] = [];
  let pos = shape.magic.length;
  while (pos < amrBytes.length) {
    const mode = (amrBytes[pos] >> 3) & 0x0f;
    const size = shape.sizes[mode];
    if (size <= 0 || pos + size > amrBytes.length) return null;
    frames.push(amrBytes.subarray(pos, pos + size));
    pos += size;
  }
  if (frames.length === 0) return null;
  return frames;
}

/** Split raw AMR-NB bytes into their frames (magic stripped). */
export function splitAmrFrames(amrBytes: Uint8Array): Uint8Array[] | null {
  return splitAmr(amrBytes, AMR_NB_SHAPE);
}

/** Split raw AMR-WB bytes into their frames (magic stripped). */
export function splitAmrWbFrames(amrBytes: Uint8Array): Uint8Array[] | null {
  return splitAmr(amrBytes, AMR_WB_SHAPE);
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

function u16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value & 0xffff, false);
  return out;
}

function fourcc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

/** One box: `[size:u32][type:4cc][payload...]`. */
function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(payload);
  return concat([u32(8 + body.length), fourcc(type), body]);
}

/** 36 zero bytes + the unity matrix (ISO 14496-12 §8.3.4). */
function unityMatrix(): Uint8Array {
  return concat([
    u32(0x00010000),
    u32(0),
    u32(0),
    u32(0),
    u32(0x00010000),
    u32(0),
    u32(0),
    u32(0),
    u32(0x40000000),
  ]);
}

/**
 * Wrap raw AMR bytes (`#!AMR\n` / `#!AMR-WB\n` + frames) in a 3GP
 * file. Returns null when the input is not raw AMR of this shape
 * (see `splitAmr`). The output parses through `extractAmrFrom3gp`
 * back to the same frames — that round-trip is the node test, not
 * a device hope.
 */
function wrapAmr(amrBytes: Uint8Array, shape: AmrShape): Uint8Array | null {
  const frames = splitAmr(amrBytes, shape);
  if (frames === null) return null;
  const frameCount = frames.length;
  const framesBytes = concat(frames);
  const durationMs = frameCount * 20;
  const trackDuration = frameCount * shape.frameUnits;

  const ftyp = box(
    "ftyp",
    fourcc("3gp4"),
    u32(0),
    fourcc("3gp4"),
  );

  // The decoder-config box (TS 26.244 §6.7): vendor, decoder
  // version 0, mode set 0x81FF (every mode + comfort noise), mode
  // change period 0 (no restriction), 1 frame per sample.
  const decoderConfig = box(
    shape.decoderBox,
    fourcc("FFMP"),
    new Uint8Array([0]),
    u16(0x81ff),
    new Uint8Array([0, 1]),
  );
  // The sample entry (TS 26.244 §6.5): reserved, data reference
  // index 1, reserved, channel count 2 / sample size 16 (fixed
  // values — mono AMR still writes 2 and 16), timescale, reserved,
  // then the decoder-config box.
  const sampleEntry = box(
    shape.entry,
    new Uint8Array(6),
    u16(1),
    new Uint8Array(8),
    u16(2),
    u16(16),
    u32(0),
    u16(shape.timescale),
    u16(0),
    decoderConfig,
  );
  const stsd = box(
    "stsd",
    u32(0),
    u32(1),
    sampleEntry,
  );
  const stts = box(
    "stts",
    u32(0),
    u32(1),
    u32(frameCount),
    u32(shape.frameUnits),
  );
  const stsc = box(
    "stsc",
    u32(0),
    u32(1),
    u32(1),
    u32(frameCount),
    u32(1),
  );
  const stsz = box(
    "stsz",
    u32(0),
    u32(0),
    u32(frameCount),
    ...frames.map((f) => u32(f.length)),
  );
  // `stco` needs the `mdat` payload offset, which needs the `moov`
  // size — build `moov` once with a dummy offset to measure it
  // (the length never changes: the offset is a fixed 4 bytes).
  const buildMoov = (chunkOffset: number): Uint8Array => {
    const mvhd = box(
      "mvhd",
      u32(0),
      u32(0),
      u32(0),
      u32(1000),
      u32(durationMs),
      u32(0x00010000),
      u16(0x0100),
      u16(0),
      new Uint8Array(8),
      unityMatrix(),
      new Uint8Array(24),
      u32(2),
    );
    const tkhd = box(
      "tkhd",
      u32(0x00000007),
      u32(0),
      u32(0),
      u32(1),
      u32(0),
      u32(durationMs),
      new Uint8Array(8),
      u16(0),
      u16(0),
      u16(0x0100),
      u16(0),
      unityMatrix(),
      u32(0),
      u32(0),
    );
    const mdhd = box(
      "mdhd",
      u32(0),
      u32(0),
      u32(0),
      u32(shape.timescale),
      u32(trackDuration),
      u16(0x55c4),
      u16(0),
    );
    const hdlr = box(
      "hdlr",
      u32(0),
      u32(0),
      fourcc("soun"),
      new Uint8Array(12),
      concat([fourcc("SoundHandle"), new Uint8Array([0])]),
    );
    const smhd = box("smhd", u32(0), u16(0), u16(0));
    const dref = box(
      "dref",
      u32(0),
      u32(1),
      box("url ", u32(1)),
    );
    const dinf = box("dinf", u32(0), dref);
    const stco = box("stco", u32(0), u32(1), u32(chunkOffset));
    const stbl = box("stbl", stsd, stts, stsc, stsz, stco);
    const minf = box("minf", smhd, dinf, stbl);
    const mdia = box("mdia", mdhd, hdlr, minf);
    const trak = box("trak", tkhd, mdia);
    return box("moov", mvhd, trak);
  };
  const moovSize = buildMoov(0).length;
  // `mdat` payload starts after `ftyp` + `moov` + the `mdat` header.
  const chunkOffset = ftyp.length + moovSize + 8;
  const moov = buildMoov(chunkOffset);
  const mdat = box("mdat", framesBytes);
  return concat([ftyp, moov, mdat]);
}

/** Wrap raw AMR-NB bytes (`#!AMR\n` + frames) in a 3GP file. */
export function wrapAmrIn3gp(amrBytes: Uint8Array): Uint8Array | null {
  return wrapAmr(amrBytes, AMR_NB_SHAPE);
}

/** Wrap raw AMR-WB bytes (`#!AMR-WB\n` + frames) in a 3GP file. */
export function wrapAmrWbIn3gp(amrBytes: Uint8Array): Uint8Array | null {
  return wrapAmr(amrBytes, AMR_WB_SHAPE);
}
