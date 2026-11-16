/**
 * AMR decoding for voice messages. Voice clips are AMR-NB
 * (`audio/amr`, raw) or AMR-NB inside a 3GP container (`audio/3gpp`)
 * — the webview plays neither natively, so they decode through the
 * opencore-amr WASM in `@audio/amr-decode` (Apache-2.0, local only,
 * no network, no telemetry) and play as PCM via WebAudio.
 *
 * The package's whole-file `decode()` auto-detects AMR-NB vs AMR-WB
 * from the magic header and returns `{ channelData, sampleRate }`.
 * It returns an EMPTY result (no throw) for bytes without a valid
 * header, so this wrapper throws on empty — the player treats that
 * as "unplayable" and falls back to the system player.
 */
import decodeAmrFile from "@audio/amr-decode";

export interface DecodedPcm {
  /** Fresh copy — decoupled from the WASM heap, `ArrayBuffer`-backed
      so `AudioBuffer.copyToChannel` accepts it. */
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
const NB_FRAME_SIZES = [13, 14, 16, 18, 20, 21, 27, 32, 6, 6, 6, 6, 1, 1, 1, 1];

/**
 * Pull the raw AMR frames out of a 3GP container. A voice-only 3GP
 * holds one audio track whose `mdat` box is AMR frames back to back
 * — the same octet-aligned framing as a raw `.amr` file, minus the
 * magic (3GPP TS 26.244 §5.3). The walk validates every frame header
 * against the NB size table, so a non-AMR `mdat` (or a multi-track
 * file, where samples interleave) fails cleanly instead of decoding
 * garbage.
 *
 * Returns the frames with the `#!AMR\n` magic prepended, ready for
 * `decodeAmr` — or null when there is no usable AMR track.
 */
export function extractAmrFrom3gp(bytes: Uint8Array): Uint8Array | null {
  // Top-level boxes: [size: u32][type: 4 ascii][payload...]. A size of
  // 1 means a 64-bit largesize follows; a size of 0 means "to EOF".
  let off = 0;
  let mdat: { start: number; end: number } | null = null;
  while (off + 8 <= bytes.length) {
    const type = String.fromCharCode(
      bytes[off + 4],
      bytes[off + 5],
      bytes[off + 6],
      bytes[off + 7],
    );
    let size =
      (bytes[off] << 24) |
      (bytes[off + 1] << 16) |
      (bytes[off + 2] << 8) |
      bytes[off + 3];
    let header = 8;
    if (size === 1) {
      if (off + 16 > bytes.length) return null;
      // 64-bit largesize — voice files are small; anything past 2^31
      // is not a voice clip.
      const hi =
        (bytes[off + 8] << 24) |
        (bytes[off + 9] << 16) |
        (bytes[off + 10] << 8) |
        bytes[off + 11];
      if (hi !== 0) return null;
      size =
        (bytes[off + 12] << 24) |
        (bytes[off + 13] << 16) |
        (bytes[off + 14] << 8) |
        bytes[off + 15];
      header = 16;
    } else if (size === 0) {
      size = bytes.length - off;
    }
    if (size < header || off + size > bytes.length) return null;
    if (type === "mdat") {
      mdat = { start: off + header, end: off + size };
      break;
    }
    off += size;
  }
  if (!mdat || mdat.end - mdat.start < 1) return null;

  // Walk the frames: each header byte carries the frame type in bits
  // 3–6, which fixes the frame's length. The walk must consume the
  // box exactly — a stray byte means this is not a plain AMR track.
  let pos = mdat.start;
  let frames = 0;
  while (pos < mdat.end) {
    const mode = (bytes[pos] >> 3) & 0x0f;
    const frameSize = NB_FRAME_SIZES[mode];
    if (frameSize <= 0 || pos + frameSize > mdat.end) return null;
    pos += frameSize;
    frames++;
  }
  if (frames === 0) return null;

  const out = new Uint8Array(6 + (mdat.end - mdat.start));
  out.set([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]); // "#!AMR\n"
  out.set(bytes.subarray(mdat.start, mdat.end), 6);
  return out;
}
