/**
 * Desktop voice capture: mic → AMR in 3GP (round 69, item 2;
 * round 70: native Rust capture first; round 71, item 20: AMR-WB
 * by default, AMR-NB with the compatibility switch).
 *
 * Two capture paths, in order:
 *
 * 1. NATIVE (Rust, `voice_capture.rs`) — the primary path. The
 *    webview's `getUserMedia` (WebKitGTK) cannot start the audio
 *    device on Kristin's machine — "Failed to start the audio
 *    device" — while the mic works in other apps and in Relay for
 *    calls. So the composer captures the mic natively in Rust (the
 *    same audio stack calls already use: `pw-record` on Linux,
 *    cpal elsewhere) and encodes the returned PCM — no
 *    `getUserMedia`, no `AudioContext`, no webview audio at all.
 *    The codec is the compatibility setting (Settings → Sending):
 *    wideband AMR-WB (16 kHz, mode 2 / 12.65 kbps, encoded in Rust
 *    with the pure-Rust `amr-wb` crate) by default, or narrowband
 *    AMR-NB (8 kHz, MR122) with the switch on (encoded here with
 *    the AMR worker, as before). Either way the clip the phone
 *    receives is the phone's own recording shape (AMR in 3GP). The
 *    mic pick is the stored call pick (`relay.call.micId` — "" =
 *    the system default).
 *
 * 2. GETUSERMEDIA (webview, `benz-amr-recorder`) — the fallback,
 *    kept for when the native command is unavailable (an older
 *    build) or fails to start. It captures via getUserMedia +
 *    Web Audio and encodes in the same worker. The Rust permission
 *    handler (lib.rs `on_permission_request`, round 70) allows the
 *    microphone so this path can work where the webview prompts.
 *    A getUserMedia failure is mapped by name to a specific
 *    message (see `micErrorMessage`) instead of the old generic
 *    "not available" — the old code discarded the error.
 *    NOTE: this path is AMR-NB only — `benz-amr-recorder` bundles
 *    the narrowband opencore-amr encoder and has no wideband
 *    encoder — so a recording that falls back here is narrowband
 *    even with the compatibility switch off. The fallback runs
 *    only when native capture is unavailable, and the clip still
 *    sends and plays everywhere; it is the safe shape, not an
 *    error.
 *
 * The encoder for the native path is opencore-amr through
 * `benz-amr-recorder` (MIT — see `THIRD_PARTY_NOTICES.md`) for
 * AMR-NB only: its `BenzAMRRecorder` encodes PCM to raw AMR-NB
 * (MR122, mode 7) in a worker. Wideband encodes in Rust instead
 * (`amr-wb`, Apache-2.0 — the `stop_voice_capture` command returns
 * raw AMR-WB bytes and this module wraps them in 3GP, no worker).
 * This module wraps the record path, then wraps the raw AMR in 3GP
 * (`voice3gp.ts`), the phone's own recording shape, and hands back
 * a `File` the composer stages like any other attachment.
 *
 * The import is DYNAMIC (`await import` inside `start()`): the
 * library builds a Blob-URL worker at module scope, so a static
 * import would run browser-only code at bundle load — and would
 * break any node import of this module. Nothing here runs until the
 * user taps the mic. A fresh recorder instance is created per
 * recording: the library is single-use (a second `initWithRecord`
 * on one instance throws).
 *
 * Failure modes, all user-facing: no mic / permission denied (the
 * panel shows the permission line — the getUserMedia error name is
 * mapped to a specific message, not the generic "not available"),
 * an empty recording (a blob of just the 6 magic bytes — nothing
 * was captured), or an unmuxable encode (the panel shows the
 * encode line). The stream is released on every exit path
 * (`cancelRecord` + `destroy` stop the tracks; the native capture
 * is cancelled on `cancel()`).
 */
import { invoke } from "@tauri-apps/api/core";
import { callDeviceStore } from "./callDevices";
import { isTauri } from "./link";
import {
  VOICE_FILE_NAME,
  VOICE_MIME_TYPE,
  type VoiceCodec,
} from "./voiceRecorder";
import { loadVoiceCompatMode } from "./voiceSettings";
import { wrapAmrIn3gp, wrapAmrWbIn3gp } from "./voice3gp";

export interface RecordedVoiceClip {
  file: File;
  durationMs: number;
}

/** True when the mic path can even be attempted — the Tauri native
 * capture, or a browser with getUserMedia. The real permission
 * check happens in `start()`. */
export function isVoiceCaptureSupported(): boolean {
  if (isTauri()) return true;
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function"
  );
}

/**
 * Map a getUserMedia failure to the specific user-facing message.
 * The error's `name` says what happened — `NotAllowedError` is a
 * denial, `NotFoundError` is no mic, `NotReadableError` is a mic
 * that is busy or won't start. The old code discarded the error
 * and showed the generic "not available" for every failure, which
 * hid whether the user needed to grant permission, plug a mic in,
 * or close another app.
 */
export function micErrorMessage(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Microphone access was denied — allow the microphone for Relay and try again.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No microphone was found — check that one is connected and try again.";
    case "NotReadableError":
    case "AbortError":
      return "The microphone is busy or couldn't be started — close other apps using it and try again.";
    default:
      return "Microphone isn't available — check the microphone permission and try again.";
  }
}

/** The codec a recording uses — from the compatibility setting
 * (Settings → Sending): wideband by default, narrowband with the
 * switch on. */
export function voiceCodec(): VoiceCodec {
  return loadVoiceCompatMode() ? "nb" : "wb";
}

/** The clip the Rust capture returns: the encoded bytes or the raw
 * PCM to encode, base64 — `encoding` says which. Wideband returns
 * raw AMR-WB bytes (`#!AMR-WB\n` + frames, encoded in Rust);
 * narrowband returns raw s16le mono PCM at 8 kHz, encoded here
 * with the AMR worker (the shape round 70 returned). */
export interface RustCapturedClip {
  encoding: "amr-wb" | "pcm";
  /** Raw AMR-WB bytes (WB) or s16le mono PCM bytes (NB), base64. */
  data_b64: string;
  sample_rate: number;
  duration_ms: number;
}

/**
 * Turn a Rust-captured clip into the staged 3GP `File`. Pure given
 * the clip (the narrowband branch needs the AMR worker — the
 * dynamic import — so it is async; the wideband branch just wraps
 * the Rust-encoded bytes). Exported for the node tests: the
 * wideband branch is coverable without a mic.
 */
export async function rustClipToFile(
  clip: RustCapturedClip,
): Promise<{ file: File; durationMs: number }> {
  if (clip.duration_ms <= 0) {
    throw new Error("Nothing was recorded — try again.");
  }
  if (clip.encoding === "amr-wb") {
    const raw = base64ToBytes(clip.data_b64);
    const wrapped = wrapAmrWbIn3gp(raw);
    if (wrapped === null) {
      throw new Error("The recording couldn't be encoded — try again.");
    }
    return {
      file: new File([wrapped as BlobPart], VOICE_FILE_NAME, {
        type: VOICE_MIME_TYPE,
      }),
      durationMs: clip.duration_ms,
    };
  }
  const bytes = base64ToBytes(clip.data_b64);
  const samples = s16BytesToFloat32(bytes);
  if (samples.length === 0) {
    throw new Error("Nothing was recorded — try again.");
  }
  const { default: BenzAMRRecorder } = (await import(
    "benz-amr-recorder"
  )) as unknown as { default: BenzRecorderConstructor };
  const recorder = new BenzAMRRecorder();
  try {
    const rawData = await recorder.encodeAMRAsync(
      samples,
      clip.sample_rate,
    );
    const blob = BenzAMRRecorder.rawAMRData2Blob(rawData);
    const raw = new Uint8Array(await blob.arrayBuffer());
    const wrapped = wrapAmrIn3gp(raw);
    if (wrapped === null) {
      throw new Error("The recording couldn't be encoded — try again.");
    }
    return {
      file: new File([wrapped as BlobPart], VOICE_FILE_NAME, {
        type: VOICE_MIME_TYPE,
      }),
      durationMs: clip.duration_ms,
    };
  } finally {
    try {
      recorder.destroy();
    } catch {
      // Best effort — the clip (or the error) is already decided.
    }
  }
}

type BenzRecorder = {
  initWithRecord: () => Promise<void>;
  startRecord: () => void;
  finishRecord: () => Promise<void>;
  cancelRecord: () => void;
  getBlob: () => Blob | null;
  getDuration: () => number;
  destroy: () => void;
  encodeAMRAsync: (samples: Float32Array, sampleRate: number) => Promise<unknown>;
};

type BenzRecorderConstructor = {
  new (): BenzRecorder;
  rawAMRData2Blob: (data: unknown) => Blob;
};

/** Decode a base64 string to bytes (`atob` is a browser global
 * and exists in node too). */
export function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
}

/** Convert raw s16le mono PCM bytes to f32 samples in [-1, 1) for
 * the AMR worker. `DataView.getInt16` reads the signed value
 * (a plain `low | high << 8` does NOT sign-extend — it yields the
 * unsigned 0..65535, so -16384 came out as 1.5). */
export function s16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.length / 2);
  const samples = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < count; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  return samples;
}

/** One recording. Create, `start()`, then `stop()` (stages the clip)
 * or `cancel()` (discards it). `stop()` after `cancel()` — or twice
 * — throws; the component's state machine never asks for that. */
export class VoiceCapture {
  private recorder: BenzRecorder | null = null;
  private backend: "rust" | "webview" | null = null;
  private recording = false;

  /** Ask for the mic and start capturing. Rejects with a
   * user-facing message when the mic is unavailable or denied. */
  async start(): Promise<void> {
    if (this.recorder !== null || this.backend !== null) {
      throw new Error("A recording is already in progress.");
    }
    // Native capture first (round 70) — the webview's getUserMedia
    // cannot start the audio device on Kristin's machine, while
    // the Rust audio path demonstrably works (calls). A failure to
    // start it falls through to getUserMedia below: if the mic
    // itself is the problem, that path fails too and its mapped
    // message says why.
    if (isTauri()) {
      try {
        await this.startRust();
        return;
      } catch {
        // Fall through to the getUserMedia path.
      }
    }
    await this.startWebview();
  }

  /**
   * Stop capturing, encode, and return the clip as a 3GP `File`.
   * Rejects when nothing was captured (an empty recording) or the
   * encode produced no frames — the panel shows the message.
   */
  async stop(): Promise<RecordedVoiceClip> {
    if (!this.recording || this.backend === null) {
      throw new Error("No recording is in progress.");
    }
    const backend = this.backend;
    this.recording = false;
    this.backend = null;
    if (backend === "rust") {
      return this.stopRust();
    }
    return this.stopWebview();
  }

  /** Discard the recording and release the mic. Safe to call when
   * nothing is recording. */
  cancel(): void {
    const backend = this.backend;
    const recorder = this.recorder;
    this.recording = false;
    this.backend = null;
    this.recorder = null;
    if (backend === "rust") {
      // Fire-and-forget — the command is infallible on the Rust
      // side and the component never awaits a cancel.
      void invoke("cancel_voice_capture").catch(() => {
        // Best effort — the capture is already discarded.
      });
      return;
    }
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

  // -- Native (Rust) capture -------------------------------------

  /** Start the Rust capture on the stored mic pick ("" = the system
   * default, sent as `null`) and the codec from the compatibility
   * setting (wideband by default). */
  private async startRust(): Promise<void> {
    const micId = callDeviceStore.getSnapshot().micId;
    await invoke("start_voice_capture", {
      micId: micId === "" ? null : micId,
      codec: voiceCodec(),
    });
    this.backend = "rust";
    this.recording = true;
  }

  /** Stop the Rust capture and return the clip as a 3GP `File` —
   * wideband bytes wrapped directly, narrowband PCM encoded with
   * the AMR worker first (see `rustClipToFile`). The Rust errors
   * are already user-facing ("nothing was recorded", "no
   * microphone was found") so they pass through. */
  private async stopRust(): Promise<RecordedVoiceClip> {
    let clip: RustCapturedClip;
    try {
      clip = (await invoke("stop_voice_capture")) as RustCapturedClip;
    } catch (error) {
      // The capture is still running on the Rust side — drop it so
      // it doesn't hold the mic open after a failed stop.
      void invoke("cancel_voice_capture").catch(() => {
        // Best effort.
      });
      throw new Error(
        error instanceof Error ? error.message : "Nothing was recorded — try again.",
      );
    }
    return rustClipToFile(clip);
  }

  // -- Webview (getUserMedia) capture ----------------------------

  /** Start the getUserMedia capture. The getUserMedia error is
   * mapped by name — the old code discarded it and showed the
   * generic "not available" for every failure. */
  private async startWebview(): Promise<void> {
    const { default: BenzAMRRecorder } = (await import(
      "benz-amr-recorder"
    )) as unknown as { default: BenzRecorderConstructor };
    const recorder = new BenzAMRRecorder();
    try {
      await recorder.initWithRecord();
    } catch (error) {
      try {
        recorder.destroy();
      } catch {
        // Best effort — the recorder never started.
      }
      throw new Error(micErrorMessage(error));
    }
    this.recorder = recorder;
    this.backend = "webview";
    recorder.startRecord();
    this.recording = true;
  }

  /** Stop the getUserMedia capture and wrap the raw AMR in 3GP. */
  private async stopWebview(): Promise<RecordedVoiceClip> {
    const recorder = this.recorder;
    if (recorder === null) {
      throw new Error("No recording is in progress.");
    }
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
}
