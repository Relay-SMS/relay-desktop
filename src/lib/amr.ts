/**
 * AMR decoding for voice messages. Voice clips are AMR-NB
 * (`audio/amr`, raw) or AMR-NB inside a 3GP container (`audio/3gpp`)
 * — the webview plays neither natively, so they decode through the
 * opencore-amr WASM in `@audio/amr-decode` (Apache-2.0, local only,
 * no network, no telemetry) and play as WAV bytes in the native Rust
 * player (see `audioPlayback.ts` — both webview audio paths failed
 * on device: Web Audio could not start a device, and the `<audio>`
 * element froze the app at `play()`).
 *
 * The package's whole-file `decode()` auto-detects AMR-NB vs AMR-WB
 * from the magic header and returns `{ channelData, sampleRate }`.
 * It returns an EMPTY result (no throw) for bytes without a valid
 * header, so this wrapper throws on empty — the player treats that
 * as "unplayable" and falls back to the system player.
 */
import decodeAmrFile from "@audio/amr-decode";

export interface DecodedPcm {
  /** Fresh copy — decoupled from the WASM heap. */
  pcm: Float32Array<ArrayBuffer>;
  sampleRate: number;
}

/** Decode raw AMR-NB / AMR-WB bytes (magic header required) to PCM. */
export async function decodeAmr(bytes: Uint8Array): Promise<DecodedPcm> {
  const { channelData, sampleRate } = await decodeAmrFile(bytes);
  const pcm = channelData[0];
  if (!pcm || pcm.length === 0 || sampleRate <= 0) {
    throw new Error("not valid AMR audio");
  }
  return { pcm: new Float32Array(pcm), sampleRate };
}

// AMR-NB frame sizes in bytes (incl. the 1-byte header), indexed by
// the frame-type nibble 0–15 (RFC 4867 §5.3). Modes 0–7 are speech,
// 8 is comfort noise, 9–11 are unused in NB (6-byte frames the
// decoder skips), 12–14 are silence/no-data (1 byte), 15 is unused.
// Exported for the 3GP muxer (`voice3gp.ts`) — the same table the
// extractor walks, so a muxed clip and its reader can never drift.
export const AMR_NB_FRAME_SIZES = [13, 14, 16, 18, 20, 21, 27, 32, 6, 6, 6, 6, 1, 1, 1, 1];

// AMR-WB frame sizes (RFC 4867 §5.4). Modes 0–8 are speech, 9 is
// comfort noise, 10–13 are no-data, 14 is speech-lost, 15 is no-data.
// Exported for the 3GP muxer (`voice3gp.ts`) — the WB half mirrors
// the NB half (same table the extractor walks).
export const WB_FRAME_SIZES = [18, 24, 33, 37, 41, 47, 51, 59, 61, 6, 1, 1, 1, 1, 1, 1];

/** The raw-AMR magic, exported for the 3GP muxer (`voice3gp.ts`). */
export const AMR_NB_MAGIC_BYTES = [0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]; // "#!AMR\n"
/** The raw AMR-WB magic (`#!AMR-WB\n`, 9 bytes). */
export const AMR_WB_MAGIC_BYTES = [0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a];

interface Box {
  type: string;
  /** Payload start (after the size + type header). */
  start: number;
  /** Payload end (box end). */
  end: number;
}

function readU32(bytes: Uint8Array, off: number): number {
  return (
    ((bytes[off] << 24) |
      (bytes[off + 1] << 16) |
      (bytes[off + 2] << 8) |
      bytes[off + 3]) >>>
    0
  );
}

function boxType(bytes: Uint8Array, off: number): string {
  return String.fromCharCode(
    bytes[off + 4],
    bytes[off + 5],
    bytes[off + 6],
    bytes[off + 7],
  );
}

/**
 * Parse the boxes in `[start, end)` — top level, or the children of a
 * container box. Returns null on any malformed box (a truncated or
 * over-long size): the caller treats that as "not a 3GP I can read"
 * rather than guessing at partial data.
 */
function parseBoxes(
  bytes: Uint8Array,
  start: number,
  end: number,
): Box[] | null {
  const boxes: Box[] = [];
  let off = start;
  while (off + 8 <= end) {
    const type = boxType(bytes, off);
    let size = readU32(bytes, off);
    let header = 8;
    if (size === 1) {
      if (off + 16 > end) return null;
      const hi = readU32(bytes, off + 8);
      if (hi !== 0) return null; // past 2^31 — not a voice clip
      size = readU32(bytes, off + 12);
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header || off + size > end) return null;
    boxes.push({ type, start: off + header, end: off + size });
    off += size;
  }
  return boxes;
}

/**
 * Walk AMR frames over `[start, end)`: each header byte carries the
 * frame type in bits 3–6, which fixes the frame's length. Returns
 * the frame count when the range is consumed exactly, or -1 on any
 * failure (a stray byte, a truncated frame) — the caller treats that
 * as "not a plain AMR track" instead of decoding garbage.
 */
function walkFrames(
  bytes: Uint8Array,
  start: number,
  end: number,
  sizes: readonly number[],
): number {
  let pos = start;
  let frames = 0;
  while (pos < end) {
    const mode = (bytes[pos] >> 3) & 0x0f;
    const frameSize = sizes[mode];
    if (frameSize <= 0 || pos + frameSize > end) return -1;
    pos += frameSize;
    frames++;
  }
  return frames;
}

function withMagic(magic: number[], frames: Uint8Array): Uint8Array {
  const out = new Uint8Array(magic.length + frames.length);
  out.set(magic, 0);
  out.set(frames, magic.length);
  return out;
}

/**
 * The sample-table path: read the audio track's samples from the
 * `moov` box (stbl: stsd format, stsz sizes, stsc chunk map, stco
 * chunk offsets) and concatenate them in order. This is the
 * container's own account of where the audio lives, so it survives
 * fragmented files (several `mdat` boxes), trailing junk in `mdat`,
 * and multi-track files — all cases the blind `mdat` walk gets
 * wrong. Returns null when there is no usable AMR audio track.
 */
function extractViaSampleTable(
  bytes: Uint8Array,
  top: Box[],
): Uint8Array | null {
  const moov = top.find((b) => b.type === "moov");
  if (!moov) return null;
  const moovChildren = parseBoxes(bytes, moov.start, moov.end);
  if (!moovChildren) return null;
  for (const trak of moovChildren.filter((b) => b.type === "trak")) {
    const found = extractFromTrak(bytes, trak);
    if (found) return found;
  }
  return null;
}

function extractFromTrak(
  bytes: Uint8Array,
  trak: Box,
): Uint8Array | null {
  const trakChildren = parseBoxes(bytes, trak.start, trak.end);
  const mdia = trakChildren?.find((b) => b.type === "mdia");
  if (!mdia) return null;
  const mdiaChildren = parseBoxes(bytes, mdia.start, mdia.end);
  const hdlr = mdiaChildren?.find((b) => b.type === "hdlr");
  // The handler type sits 8 bytes into the hdlr payload — `soun`
  // for audio. A video track never carries AMR.
  if (
    !hdlr ||
    hdlr.end - hdlr.start < 12 ||
    boxType(bytes, hdlr.start + 4) !== "soun"
  ) {
    return null;
  }
  const minf = mdiaChildren?.find((b) => b.type === "minf");
  const stbl = minf
    ? parseBoxes(bytes, minf.start, minf.end)?.find((b) => b.type === "stbl")
    : undefined;
  if (!stbl) return null;
  const stblChildren = parseBoxes(bytes, stbl.start, stbl.end);
  if (!stblChildren) return null;

  // Sample entry format: the first stsd entry's 4CC — `samr`
  // (AMR-NB) or `sawb` (AMR-WB). Anything else is not AMR.
  const stsd = stblChildren.find((b) => b.type === "stsd");
  if (!stsd || stsd.end - stsd.start < 16) return null;
  const entryCount = readU32(bytes, stsd.start + 4);
  if (entryCount < 1) return null;
  const entrySize = readU32(bytes, stsd.start + 8);
  if (entrySize < 8 || stsd.start + 8 + entrySize > stsd.end) return null;
  const format = boxType(bytes, stsd.start + 8);
  const isWb = format === "sawb";
  if (!isWb && format !== "samr") return null;
  const sizes = isWb ? WB_FRAME_SIZES : AMR_NB_FRAME_SIZES;

  // Sample sizes (stsz): a nonzero sample_size means every sample
  // is that size; otherwise the per-sample table follows.
  const stsz = stblChildren.find((b) => b.type === "stsz");
  if (!stsz || stsz.end - stsz.start < 12) return null;
  const uniformSize = readU32(bytes, stsz.start + 4);
  const sampleCount = readU32(bytes, stsz.start + 8);
  if (sampleCount === 0 || sampleCount > 1_000_000) return null;
  const sampleSizes: number[] = [];
  if (uniformSize !== 0) {
    for (let i = 0; i < sampleCount; i++) sampleSizes.push(uniformSize);
  } else {
    if (stsz.start + 12 + sampleCount * 4 > stsz.end) return null;
    for (let i = 0; i < sampleCount; i++) {
      sampleSizes.push(readU32(bytes, stsz.start + 12 + i * 4));
    }
  }

  // Chunk offsets (stco, or co64 for 64-bit offsets).
  const stco = stblChildren.find(
    (b) => b.type === "stco" || b.type === "co64",
  );
  if (!stco || stco.end - stco.start < 8) return null;
  const chunkCount = readU32(bytes, stco.start + 4);
  if (chunkCount === 0) return null;
  const entryBytes = stco.type === "co64" ? 8 : 4;
  if (stco.start + 8 + chunkCount * entryBytes > stco.end) return null;
  const chunkOffsets: number[] = [];
  for (let i = 0; i < chunkCount; i++) {
    if (stco.type === "co64") {
      const hi = readU32(bytes, stco.start + 8 + i * 8);
      if (hi !== 0) return null;
      chunkOffsets.push(readU32(bytes, stco.start + 12 + i * 8));
    } else {
      chunkOffsets.push(readU32(bytes, stco.start + 8 + i * 4));
    }
  }

  // Sample-to-chunk map (stsc): entries of (first_chunk [1-based],
  // samples_per_chunk, sample_description_index). The last entry
  // runs to the final chunk.
  const stsc = stblChildren.find((b) => b.type === "stsc");
  if (!stsc || stsc.end - stsc.start < 8) return null;
  const stscCount = readU32(bytes, stsc.start + 4);
  if (stscCount === 0 || stsc.start + 8 + stscCount * 12 > stsc.end) {
    return null;
  }
  const samplesPerChunk: number[] = new Array(chunkCount).fill(0);
  for (let e = 0; e < stscCount; e++) {
    const first = readU32(bytes, stsc.start + 8 + e * 12) - 1;
    const per = readU32(bytes, stsc.start + 12 + e * 12);
    const nextFirst =
      e + 1 < stscCount
        ? readU32(bytes, stsc.start + 8 + (e + 1) * 12) - 1
        : chunkCount;
    if (first < 0 || first >= chunkCount || nextFirst <= first) return null;
    for (let c = first; c < nextFirst; c++) samplesPerChunk[c] = per;
  }

  // Walk the chunks in order, slicing each sample out by size.
  // Every sample must walk as exact AMR frames — one bad sample
  // means the table is not a plain AMR track, and the whole path
  // bails to the mdat walk rather than returning partial audio.
  const parts: Uint8Array[] = [];
  let totalBytes = 0;
  let sampleIdx = 0;
  for (let c = 0; c < chunkCount; c++) {
    let pos = chunkOffsets[c];
    for (let s = 0; s < samplesPerChunk[c]; s++) {
      if (sampleIdx >= sampleCount) return null;
      const size = sampleSizes[sampleIdx];
      if (size <= 0 || pos + size > bytes.length) return null;
      if (walkFrames(bytes, pos, pos + size, sizes) <= 0) return null;
      parts.push(bytes.subarray(pos, pos + size));
      totalBytes += size;
      pos += size;
      sampleIdx++;
    }
  }
  if (sampleIdx !== sampleCount || totalBytes === 0) return null;
  const frames = new Uint8Array(totalBytes);
  let off = 0;
  for (const part of parts) {
    frames.set(part, off);
    off += part.length;
  }
  return withMagic(isWb ? AMR_WB_MAGIC_BYTES : AMR_NB_MAGIC_BYTES, frames);
}

/**
 * Pull the raw AMR frames out of a 3GP container. A voice-only 3GP
 * holds one audio track whose samples are AMR frames back to back —
 * the same octet-aligned framing as a raw `.amr` file, minus the
 * magic (3GPP TS 26.244 §5.3).
 *
 * Two paths, in order: the sample table (`moov` → audio trak →
 * stbl), which is the container's own account of the samples and
 * survives fragmented files and trailing junk; then the plain `mdat`
 * walk over EVERY `mdat` box (an older extractor read only the
 * first, silently dropping a later fragment's frames — about a
 * second of audio on a 3 s clip). Each box must walk as exact AMR
 * frames; a box that doesn't is skipped, and a file with no usable
 * frames returns null.
 *
 * Returns the frames with the magic prepended, ready for
 * `decodeAmr` — or null when there is no usable AMR track.
 */
export function extractAmrFrom3gp(bytes: Uint8Array): Uint8Array | null {
  const top = parseBoxes(bytes, 0, bytes.length);
  if (!top) return null;
  const viaTable = extractViaSampleTable(bytes, top);
  if (viaTable) return viaTable;

  const parts: Uint8Array[] = [];
  let totalBytes = 0;
  for (const mdat of top.filter((b) => b.type === "mdat")) {
    if (mdat.end - mdat.start < 1) continue;
    if (walkFrames(bytes, mdat.start, mdat.end, AMR_NB_FRAME_SIZES) <= 0) continue;
    parts.push(bytes.subarray(mdat.start, mdat.end));
    totalBytes += mdat.end - mdat.start;
  }
  if (totalBytes === 0) return null;
  const frames = new Uint8Array(totalBytes);
  let off = 0;
  for (const part of parts) {
    frames.set(part, off);
    off += part.length;
  }
  return withMagic(AMR_NB_MAGIC_BYTES, frames);
}
