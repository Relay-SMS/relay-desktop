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
