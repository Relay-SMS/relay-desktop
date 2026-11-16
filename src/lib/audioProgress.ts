/**
 * Pure progress math for the voice-message player
 * (`audioPlayback.ts`). No DOM / Tauri / WASM — covered by
 * `tests/audioPlayback.test.ts`.
 *
 * The controller's playhead math lives here so the clamping rules
 * are testable without the player: a position never goes below 0 or
 * past the clip's duration, a waveform tap fraction (0..1) maps to
 * a start offset, and an unknown duration (0) means "no upper
 * bound yet" rather than "the clip is 0 ms long".
 */

/**
 * Clamp a playhead to [0, durationMs]. A non-finite position is 0;
 * an unknown duration (<= 0) clamps only the floor — the Rust
 * player may report a position before the duration is known.
 */
export function clampPositionMs(
  positionMs: number,
  durationMs: number,
): number {
  if (!Number.isFinite(positionMs)) return 0;
  if (durationMs <= 0) return Math.max(positionMs, 0);
  return Math.min(Math.max(positionMs, 0), durationMs);
}

/**
 * A waveform tap fraction (0..1) as a start offset in ms, clamped
 * to the clip. Out-of-range fractions saturate at the ends; an
 * unknown duration means "start at 0" (there is nothing to seek
 * within yet).
 */
export function fractionToMs(fraction: number, durationMs: number): number {
  if (durationMs <= 0) return 0;
  return clampPositionMs(Math.round(fraction * durationMs), durationMs);
}

/**
 * A playhead as a 0..1 progress fraction (0 when the duration is
 * unknown — no total, no fraction).
 */
export function positionToFraction(
  positionMs: number,
  durationMs: number,
): number {
  if (durationMs <= 0) return 0;
  return clampPositionMs(positionMs, durationMs) / durationMs;
}
