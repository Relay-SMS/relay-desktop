/**
 * Desktop voice recording: the pure part (round 69, item 2).
 *
 * Format decision — AMR-NB in 3GP, exactly the phone's own recording
 * shape (`audio/3gpp`, file name "Voice message"): the phone records
 * AMR-NB in 3GP (round-60 note-voice test), the desktop player
 * decodes exactly that, and Android's MediaPlayer plays it natively.
 * The encoder is opencore-amr (MR122, mode 7) through
 * `benz-amr-recorder` (see `voiceCapture.ts`); the raw AMR it emits
 * is wrapped in 3GP by `voice3gp.ts`. No webm/opus anywhere — the
 * phone has no Opus-in-WebM voice path, so shipping it would send
 * clips the phone cannot render as voice.
 *
 * Cap — the same 280 KB carrier cap as every other attachment
 * (`MMS_PAYLOAD_CAP_BYTES`): at MR122 an AMR frame is 32 bytes per
 * 20 ms (1600 B/s), so a clip fits while its estimated file size
 * (frames + 6 magic bytes + the 3GP boxes, ~512 B + 4 B per frame
 * for `stsz`) stays under the cap. The recorder auto-stops at that
 * duration (~2½ minutes); `sendMedia` / `saveNoteMedia` re-check
 * the real bytes against the cap before uploading, so an estimate
 * miss is a refusal, never an oversize send.
 *
 * This module is pure (no mic, no encoder, no DOM) so the node
 * tests cover it: the state machine, the cap math, and the labels.
 * The mic + encoder live in `voiceCapture.ts`; the UI in
 * `VoiceRecorder.tsx`.
 */
import { MMS_PAYLOAD_CAP_BYTES } from "./mediaPrep";
import { formatDurationMs } from "./audioWaveform";

/**
 * The composer mic button's class: brand blue on an encrypted
 * thread or in a note (notes are encrypted), green on a plain
 * thread — the same green/blue rule as the send button (round 48).
 * Round 70: notes stay blue — they were green before because
 * `composerLocked` is false for notes, so the button picked up
 * `composer-btn-plain` (green) instead of staying brand blue.
 */
export function micButtonClassName(
  composerLocked: boolean,
  isNote: boolean,
): string {
  return `mic-button${composerLocked || isNote ? "" : " composer-btn-plain"}`;
}

/** The MIME type of a recorded voice clip: AMR-NB in 3GP. */
export const VOICE_MIME_TYPE = "audio/3gpp";
/** The file name the phone itself stores for a voice clip. */
export const VOICE_FILE_NAME = "Voice message";
/** AMR-NB MR122: 32 bytes per 20 ms frame = 1600 bytes per second. */
export const VOICE_AMR_BYTES_PER_SECOND = 1600;
/** Raw-AMR magic (`#!AMR\n`) the encoder emits before the frames. */
export const VOICE_AMR_MAGIC_BYTES = 6;
/**
 * The 3GP boxes around the frames, for the size estimate: the fixed
 * boxes (~512 B — `ftyp`/`moov`/`mdat` headers + the sample tables'
 * fixed parts) plus 4 B per frame (`stsz` holds one u32 per sample).
 */
export const VOICE_3GP_FIXED_OVERHEAD_BYTES = 512;
export const VOICE_3GP_PER_FRAME_OVERHEAD_BYTES = 4;

/** The phone's voice label for a clip (`🎤 0:04` — the body mobile
 * stores for a voice message, and the staged chip's name here). */
export function voiceLabel(durationMs: number): string {
  return `🎤 ${formatDurationMs(durationMs)}`;
}

/** Estimated 3GP file size for a recording of this duration — the
 * frames (50/s × 32 B) + magic + box overhead. The recorder
 * auto-stops on this estimate; the send path checks real bytes. */
export function estimateVoiceFileBytes(durationMs: number): number {
  const frames = Math.max(Math.ceil(durationMs / 20), 0);
  return (
    VOICE_AMR_MAGIC_BYTES +
    frames * 32 +
    VOICE_3GP_FIXED_OVERHEAD_BYTES +
    frames * VOICE_3GP_PER_FRAME_OVERHEAD_BYTES
  );
}

/** True when a clip of this duration fits the 280 KB cap (with the
 * text bytes it shares the send with — a captioned voice note costs
 * its caption too). */
export function voiceFitsCap(
  durationMs: number,
  textBytes = 0,
): boolean {
  return estimateVoiceFileBytes(durationMs) + textBytes <= MMS_PAYLOAD_CAP_BYTES;
}

/** The longest recording the cap allows (whole 20 ms frames, so the
 * estimate at this duration still fits). The recorder auto-stops
 * here. */
export function maxVoiceDurationMs(): number {
  const budget =
    MMS_PAYLOAD_CAP_BYTES -
    VOICE_AMR_MAGIC_BYTES -
    VOICE_3GP_FIXED_OVERHEAD_BYTES;
  const frames = Math.floor(
    budget / (32 + VOICE_3GP_PER_FRAME_OVERHEAD_BYTES),
  );
  return Math.max(frames * 20, 0);
}

// ---------------------------------------------------------------------------
// Recorder state machine (pure — the component owns the mic + timer)
// ---------------------------------------------------------------------------

/** Idle → recording → encoding → ready, with cancel/error exits.
 * `ready` carries the staged clip; `error` carries the message the
 * panel shows. `cancelled` is terminal until `reset`. */
export type VoiceRecorderState =
  | { status: "idle" }
  | { status: "requesting" }
  | { status: "recording"; startedAtMs: number }
  | { status: "encoding" }
  | { status: "ready"; file: File; durationMs: number }
  | { status: "error"; message: string }
  | { status: "cancelled" };

export type VoiceRecorderEvent =
  | { type: "request" }
  | { type: "started"; startedAtMs: number }
  | { type: "stop" }
  | { type: "encoded"; file: File; durationMs: number }
  | { type: "failed"; message: string }
  | { type: "cancel" }
  | { type: "reset" };

/**
 * One transition. An event that makes no sense in the current state
 * (stopping while idle, starting while recording) is a no-op — the
 * state comes back unchanged — so a double tap or a late async
 * callback can never wedge the panel. `reset` works from anywhere.
 */
export function nextVoiceRecorderState(
  state: VoiceRecorderState,
  event: VoiceRecorderEvent,
): VoiceRecorderState {
  if (event.type === "reset") return { status: "idle" };
  switch (state.status) {
    case "idle":
    case "cancelled":
      if (event.type === "request") return { status: "requesting" };
      return state;
    case "requesting":
      if (event.type === "started") {
        return { status: "recording", startedAtMs: event.startedAtMs };
      }
      if (event.type === "failed") {
        return { status: "error", message: event.message };
      }
      if (event.type === "cancel") return { status: "cancelled" };
      return state;
    case "recording":
      if (event.type === "stop") return { status: "encoding" };
      if (event.type === "failed") {
        return { status: "error", message: event.message };
      }
      if (event.type === "cancel") return { status: "cancelled" };
      return state;
    case "encoding":
      if (event.type === "encoded") {
        return {
          status: "ready",
          file: event.file,
          durationMs: event.durationMs,
        };
      }
      if (event.type === "failed") {
        return { status: "error", message: event.message };
      }
      if (event.type === "cancel") return { status: "cancelled" };
      return state;
    case "ready":
    case "error":
      if (event.type === "cancel") return { status: "cancelled" };
      return state;
  }
}
