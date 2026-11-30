/**
 * Desktop voice capture: mic → AMR-NB in 3GP (round 69, item 2).
 *
 * The encoder is opencore-amr through `benz-amr-recorder` (MIT —
 * see `THIRD_PARTY_NOTICES.md`): its `BenzAMRRecorder` captures via
 * getUserMedia + Web Audio and encodes the PCM to raw AMR-NB
 * (MR122, mode 7) in a worker. This module wraps only the record
 * path — `initWithRecord` / `startRecord` / `finishRecord` /
 * `getBlob` — then wraps the raw AMR in 3GP (`voice3gp.ts`), the
 * phone's own recording shape, and hands back a `File` the composer
 * stages like any other attachment.
 *
 * The import is DYNAMIC (`await import` inside `start()`): the
 * library builds a Blob-URL worker at module scope, so a static
 * import would run browser-only code at bundle load — and would
 * break any node import of this module. Nothing here runs until the
 * user taps the mic. A fresh recorder instance is created per
 * recording: the library is single-use (a second `initWithRecord`
 * on one instance throws).
 *
 * Failure modes, all user-facing: no mic / permission denied
 * (`initWithRecord` rejects — the panel shows the permission line),
 * an empty recording (a blob of just the 6 magic bytes — nothing
 * was captured), or an unmuxable encode (the panel shows the
 * encode line). The stream is released on every exit path
 * (`cancelRecord` + `destroy` stop the tracks).
 */
import {
  VOICE_FILE_NAME,
  VOICE_MIME_TYPE,
} from "./voiceRecorder";
import { wrapAmrIn3gp } from "./voice3gp";

export interface RecordedVoiceClip {
  file: File;
  durationMs: number;
}

/** True when the mic path can even be attempted (a browser with
 * getUserMedia — the real permission check happens in `start()`). */
export function isVoiceCaptureSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function"
  );
}

type BenzRecorder = {
  initWithRecord: () => Promise<void>;
  startRecord: () => void;
  finishRecord: () => Promise<void>;
  cancelRecord: () => void;
  getBlob: () => Blob | null;
  getDuration: () => number;
  destroy: () => void;
};

/** One recording. Create, `start()`, then `stop()` (stages the clip)
 * or `cancel()` (discards it). `stop()` after `cancel()` — or twice
 * — throws; the component's state machine never asks for that. */
export class VoiceCapture {
  private recorder: BenzRecorder | null = null;
  private recording = false;

  /** Ask for the mic and start capturing. Rejects with a
   * user-facing message when the mic is unavailable or denied. */
  async start(): Promise<void> {
    if (this.recorder !== null) {
      throw new Error("A recording is already in progress.");
    }
    const { default: BenzAMRRecorder } = await import("benz-amr-recorder");
    const recorder = new BenzAMRRecorder() as unknown as BenzRecorder;
    try {
      await recorder.initWithRecord();
    } catch {
      try {
        recorder.destroy();
      } catch {
        // Best effort — the recorder never started.
      }
      throw new Error(
        "Microphone isn't available — check the microphone permission and try again.",
      );
    }
    this.recorder = recorder;
    recorder.startRecord();
    this.recording = true;
  }

  /**
   * Stop capturing, encode, and return the clip as a 3GP `File`.
   * Rejects when nothing was captured (an empty recording) or the
   * encode produced no frames — the panel shows the message.
   */
  async stop(): Promise<RecordedVoiceClip> {
    const recorder = this.recorder;
    if (recorder === null || !this.recording) {
      throw new Error("No recording is in progress.");
    }
    this.recording = false;
    this.recorder = null;
    try {
      await recorder.finishRecord();
      const blob = recorder.getBlob();
      const durationMs = Math.round(recorder.getDuration() * 1000);
      if (blob === null || blob.size <= 6 || durationMs <= 0) {
        throw new Error("Nothing was recorded — try again.");
      }
      const raw = new Uint8Array(await blob.arrayBuffer());
      const wrapped = wrapAmrIn3gp(raw);
      if (wrapped === null) {
        throw new Error("The recording couldn't be encoded — try again.");
      }
      return {
        file: new File([wrapped as BlobPart], VOICE_FILE_NAME, {
          type: VOICE_MIME_TYPE,
        }),
        durationMs,
      };
    } finally {
      try {
        recorder.destroy();
      } catch {
        // Best effort — the clip (or the error) is already decided.
      }
    }
  }

  /** Discard the recording and release the mic. Safe to call when
   * nothing is recording. */
  cancel(): void {
    const recorder = this.recorder;
    this.recording = false;
    this.recorder = null;
    if (recorder === null) return;
    try {
      recorder.cancelRecord();
    } catch {
      // The recorder may already have stopped — destroy anyway.
    }
    try {
      recorder.destroy();
    } catch {
      // Best effort.
    }
  }
}
