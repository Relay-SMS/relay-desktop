/**
 * Desktop voice recording: the pure part (round 69, item 2;
 * round 71, item 20 — default to better sound).
 *
 * Format decision — AMR-WB in 3GP by default (`audio/3gpp`, file
 * name "Voice message"): the phone records wideband AMR-WB in 3GP
 * now (round 71, item 20 — mobile switched its recorder off the
 * old narrowband default), the desktop player decodes exactly
 * that, and Android's MediaPlayer plays it natively. AMR-WB mode 2
 * (12.65 kbps, 33 bytes per 20 ms frame) is the standard MMS voice
 * mode — wideband clarity at the lowest wideband rate, so a clip
 * runs ~2½ minutes before the carrier cap. The compatibility
 * switch (Settings → Sending) records the old AMR-NB instead
 * (MR122, mode 7, 32 bytes per frame) for carriers that reject
 * wideband; the webview fallback path is NB-only (see
 * `voiceCapture.ts`). No webm/opus anywhere — the phone has no
 * Opus-in-WebM voice path, so shipping it would send clips the
 * phone cannot render as voice.
 *
 * Cap — the same 280 KB carrier cap as every other attachment
 * (`MMS_PAYLOAD_CAP_BYTES`): the cap math below is parameterized
 * by codec (WB frames are 33 B, NB 32 B). The recorder auto-stops
 * at that duration ONLY when the length-limit toggle is on
 * (Settings → Sending); with it off there is no auto-stop, and
 * `sendMedia` / `saveNoteMedia` re-check the real bytes against
 * the cap before uploading, so an over-cap clip is a visible
 * refusal, never an oversize send or a silent drop.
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

/** The MIME type of a recorded voice clip: AMR in 3GP (WB or NB). */
export const VOICE_MIME_TYPE = "audio/3gpp";
/** The file name the phone itself stores for a voice clip. */
export const VOICE_FILE_NAME = "Voice message";

/** The voice codec a recording uses — wideband by default (round 71). */
export type VoiceCodec = "wb" | "nb";
/** AMR-WB mode 2 (12.65 kbps): 33 bytes per 20 ms frame. */
export const VOICE_WB_FRAME_BYTES = 33;
/** Raw AMR-WB magic (`#!AMR-WB\n`) the Rust encoder emits. */
export const VOICE_WB_MAGIC_BYTES = 9;
/** AMR-WB mode 2: 33 bytes per 20 ms frame = 1650 bytes per second. */
export const VOICE_WB_BYTES_PER_SECOND = 1650;
/** AMR-NB MR122: 32 bytes per 20 ms frame = 1600 bytes per second. */
export const VOICE_AMR_BYTES_PER_SECOND = 1600;
/** Frame bytes for a codec (the 3GP `stsz` entry is one per sample). */
export function voiceFrameBytes(codec: VoiceCodec): number {
  return codec === "wb" ? VOICE_WB_FRAME_BYTES : 32;
}
/** Raw-AMR magic length for a codec (6 for NB, 9 for WB). */
export function voiceMagicBytes(codec: VoiceCodec): number {
  return codec === "wb" ? VOICE_WB_MAGIC_BYTES : VOICE_AMR_MAGIC_BYTES;
}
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
 * frames (50/s × frame bytes) + magic + box overhead. The recorder
 * auto-stops on this estimate when the length limit is on; the send
 * path checks real bytes. Defaults to the wideband codec. */
export function estimateVoiceFileBytes(
  durationMs: number,
  codec: VoiceCodec = "wb",
): number {
  const frameBytes = voiceFrameBytes(codec);
  const frames = Math.max(Math.ceil(durationMs / 20), 0);
  return (
    voiceMagicBytes(codec) +
    frames * frameBytes +
    VOICE_3GP_FIXED_OVERHEAD_BYTES +
    frames * VOICE_3GP_PER_FRAME_OVERHEAD_BYTES
  );
}

/** True when a clip of this duration fits the 280 KB cap (with the
 * text bytes it shares the send with — a captioned voice note costs
 * its caption too). Defaults to the wideband codec. */
export function voiceFitsCap(
  durationMs: number,
  codec: VoiceCodec = "wb",
  textBytes = 0,
): boolean {
  return (
    estimateVoiceFileBytes(durationMs, codec) + textBytes <=
    MMS_PAYLOAD_CAP_BYTES
  );
}

/** The longest recording the cap allows (whole 20 ms frames, so the
 * estimate at this duration still fits). The recorder auto-stops
 * here when the length limit is on. Defaults to the wideband codec. */
export function maxVoiceDurationMs(codec: VoiceCodec = "wb"): number {
  const budget =
    MMS_PAYLOAD_CAP_BYTES -
    voiceMagicBytes(codec) -
    VOICE_3GP_FIXED_OVERHEAD_BYTES;
  const frames = Math.floor(
    budget / (voiceFrameBytes(codec) + VOICE_3GP_PER_FRAME_OVERHEAD_BYTES),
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
