/**
 * Waveform peaks + duration formatting for the voice-message player
 * (`VoicePlayer`). Pure functions, no DOM / Tauri / WASM — covered by
 * `tests/audioWaveform.test.ts`.
 *
 * Mobile renders a SEEDED-RANDOM waveform (`AudioMessageBubble.kt`:
 * bar heights from `Random(audioId)`) — the bars are decorative. The
 * desktop player computes REAL peaks from the decoded PCM instead:
 * the same 56 bars, but their heights follow the clip.
 */

/** Number of waveform bars — mobile's `WAVE_BAR_COUNT` (round 6). */
export const WAVE_BAR_COUNT = 56;

/**
 * Peak heights for the waveform, one per bar, each 0..1. Each bar is
 * the max absolute sample in its slice of the PCM, normalized so the
 * loudest bar is 1 — a quiet clip still fills the wave. Bars floor at
 * 0.12 so silence reads as a thin wave, not a gap (mobile's random
 * bars floor at 4dp of 30dp, the same idea). An empty clip (or a clip
 * that hasn't decoded yet) renders the flat placeholder wave.
 */
export function computePeaks(
  pcm: Float32Array,
  barCount: number = WAVE_BAR_COUNT,
): number[] {
  const floor = 0.12;
  if (pcm.length === 0 || barCount <= 0) {
    return Array.from({ length: Math.max(barCount, 0) }, () => floor);
  }
  const peaks: number[] = new Array(barCount).fill(0);
  const perBar = pcm.length / barCount;
  for (let b = 0; b < barCount; b++) {
    const start = Math.floor(b * perBar);
    const end = Math.max(Math.floor((b + 1) * perBar), start + 1);
    let max = 0;
    for (let i = start; i < end && i < pcm.length; i++) {
      const v = Math.abs(pcm[i]);
      if (v > max) max = v;
    }
    peaks[b] = max;
  }
  const loudest = Math.max(...peaks);
  if (loudest <= 0) return peaks.map(() => floor);
  return peaks.map((p) => Math.max(p / loudest, floor));
}

/** `m:ss` for a duration in milliseconds ("0:04", "1:05", "10:00"). */
export function formatDurationMs(ms: number): string {
  const totalSec = Math.max(Math.floor(ms / 1000), 0);
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, "0")}`;
}

/**
 * Encode mono float PCM (-1..1) as a 16-bit PCM WAV file — the voice
 * player's AMR path: the WASM decoder yields PCM, and the `<audio>`
 * element (the playback engine since the Web Audio device failure —
 * see `audioPlayback.ts`) needs a file it can play, so the PCM is
 * wrapped in a minimal WAV header (44 bytes, no extra chunks) and
 * served as a blob URL. Samples clamp to [-1, 1]; an empty clip
 * encodes to a header-only file (0 samples, still a valid WAV).
 */
export function encodeWavPcm(
  pcm: Float32Array,
  sampleRate: number,
): Uint8Array {
  const dataBytes = pcm.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      out[offset + i] = text.charCodeAt(i);
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // audio format: PCM
  view.setUint16(22, 1, true); // channels: mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i++) {
    const clamped = Math.max(-1, Math.min(1, pcm[i]));
    // Negative full-scale is -32768, positive 32767 (two's complement).
    const sample = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(44 + i * 2, sample, true);
  }
  return out;
}

/**
 * Decode a WAV file's PCM (channel 0) for the waveform + duration —
 * the native-format path in `audioPlayback.ts`: a WAV file plays from
 * its original bytes, but its peaks still come from real PCM (parsed
 * here, no Web Audio needed). PCM format 1 (8/16/24/32-bit) and IEEE
 * float format 3 (32-bit) are supported; anything else (compressed
 * formats, a truncated file, no `data` chunk) returns null and the
 * player falls back to the placeholder wave + metadata duration.
 */
export function decodeWavPcm(
  bytes: Uint8Array,
): { pcm: Float32Array; sampleRate: number } | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number, length: number): string => {
    let out = "";
    for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
    return out;
  };
  if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") return null;
  // Walk the chunks: `fmt ` first (format + sample rate), then `data`.
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = ascii(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const payload = offset + 8;
    if (payload + size > bytes.length) return null;
    if (id === "fmt " && size >= 16) {
      format = view.getUint16(payload, true);
      channels = view.getUint16(payload + 2, true);
      sampleRate = view.getUint32(payload + 4, true);
      bitsPerSample = view.getUint16(payload + 14, true);
    } else if (id === "data") {
      dataOffset = payload;
      dataLength = size;
    }
    // Chunks are word-aligned: an odd size carries one pad byte.
    offset = payload + size + (size % 2);
  }
  if (
    dataOffset < 0 ||
    channels <= 0 ||
    sampleRate <= 0 ||
    (format !== 1 && format !== 3)
  ) {
    return null;
  }
  const bytesPerSample = Math.ceil(bitsPerSample / 8);
  if (bytesPerSample === 0) return null;
  const frameBytes = bytesPerSample * channels;
  if (frameBytes <= 0) return null;
  const frames = Math.floor(dataLength / frameBytes);
  if (frames <= 0) return null;
  const pcm = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const at = dataOffset + i * frameBytes;
    if (format === 3) {
      // IEEE float: 32-bit only (a 64-bit float chunk is not PCM-32).
      if (bitsPerSample !== 32) return null;
      pcm[i] = view.getFloat32(at, true);
    } else if (bitsPerSample === 8) {
      // 8-bit PCM is unsigned, centred on 128.
      pcm[i] = (bytes[at] - 128) / 128;
    } else if (bitsPerSample === 16) {
      pcm[i] = view.getInt16(at, true) / 32768;
    } else if (bitsPerSample === 24) {
      const signed =
        (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)) << 8 >> 8;
      pcm[i] = signed / 8388608;
    } else if (bitsPerSample === 32) {
      pcm[i] = view.getInt32(at, true) / 2147483648;
    } else {
      return null;
    }
  }
  return { pcm, sampleRate };
}
