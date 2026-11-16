/**
 * Voice-playback controller — the desktop port of the phone's
 * `VoicePlaybackController` (singleton, one clip at a time, ~4 Hz
 * progress ticks). Owns the decoded audio cache (decode once per
 * attachment per session) and the one live playback; the sound
 * itself comes from the native Rust player (`src-tauri/src/audio.rs`,
 * rodio), driven through Tauri commands.
 *
 * React reads state through `useSyncExternalStore`: `getSnapshot(id)`
 * returns a memoised object per attachment that is only REPLACED when
 * that clip's own slice changes, so the progress tick re-renders just
 * the active player — the mobile `derivedStateOf` trick, in React form.
 * Nothing here imports React; the component subscribes with
 * `voicePlayback.subscribe`.
 *
 * ENGINE — Rust (rodio), not the webview. Both webview audio paths
 * failed on device: Web Audio could never start a device
 * ("Failed to start the audio device" — the AudioContext stayed
 * suspended), and the `<audio>` element then froze the whole app at
 * `play()`: the log shows the play line and then nothing until the
 * relaunch — no error event, no rejection, the UI thread stuck
 * inside the native media call until force-quit. The freeze was NOT
 * our code: after the play line the controller does no synchronous
 * work at all (the WAV encode and the peak scan both run during the
 * decode, before the line; a 3.5 s clip is ~28k samples), and an
 * unsettled `play()` promise cannot freeze the UI thread — only a
 * native synchronous block can. So the webview's media pipeline is
 * out entirely: the Rust player opens the OS audio device directly
 * (cpal) and decodes with symphonia, and its commands run on
 * Tauri's thread pool, so no audio failure can ever stall the UI.
 *
 * Decode routing (no phone or protocol changes — the bytes are the
 * already-downloaded cache file):
 * - `audio/amr` → opencore-amr WASM (`./amr`), PCM encoded to WAV
 *   bytes (`encodeWavPcm`) and sent to Rust.
 * - `audio/3gpp` → extract the AMR frames from the container, then
 *   the same WASM + WAV path; if extraction fails, the original bytes
 *   go to Rust (rodio cannot decode AMR in 3GP either, so that clip
 *   errors and falls back to the system player — same as before).
 * - `audio/wav` → the original bytes go to Rust, and the PCM is
 *   parsed (`decodeWavPcm`) for real peaks + duration.
 * - anything else (`audio/mpeg`, `audio/ogg`, …) → the original bytes
 *   go to Rust; peaks stay the placeholder wave (no in-JS decoder
 *   for those formats) and the duration comes from the phone's
 *   metadata, or from Rust's decoded duration when there is none.
 * A clip that plays no way reports `status: "error"` and the player
 * falls back to the file row with Open (system player).
 *
 * Progress comes from polling `audio_position` (~4 Hz, no
 * timeupdate — there is no media element any more); seek calls
 * `audio_seek`. Play has a 10 s timeout: a Rust command that never
 * answers is treated as a failed play (and `audio_stop` is fired so
 * a late-starting clip cannot play orphaned). Every Rust call is
 * fallible with a clean error path — the app never hangs on audio.
 */
import { invoke } from "@tauri-apps/api/core";
import { decodeAmr, extractAmrFrom3gp } from "./amr";
import { base64urlEncode } from "./attachments";
import { computePeaks, decodeWavPcm, encodeWavPcm } from "./audioWaveform";
import {
  clampPositionMs,
  fractionToMs,
} from "./audioProgress";
import { diag } from "./diag";

export type ClipStatus = "idle" | "loading" | "ready" | "error";

/** Per-clip slice a player subscribes to. */
export interface ClipSnapshot {
  status: ClipStatus;
  isPlaying: boolean;
  /** Playhead in ms; 0 when idle, paused-at-start, or finished. */
  positionMs: number;
  /** Decoded duration in ms; 0 until the clip decodes. */
  durationMs: number;
  /** Waveform peaks, null until the clip decodes. */
  peaks: number[] | null;
  error: string | null;
}

/** Reads one clip's cached bytes (the player supplies `readCachedFile`). */
export type ClipLoader = () => Promise<{
  bytes: Uint8Array;
  mimeType: string;
  /**
   * The phone's duration for the clip, when the sync metadata has
   * one — authoritative for the displayed total (see the padding in
   * `decodeUncached`).
   */
  durationMs?: number;
}>;

/** What the `audio_play` Rust command returns (snake_case, as Rust serializes it). */
interface AudioPlayInfo {
  duration_ms: number;
}

/** What the `audio_position` Rust command returns. */
interface AudioPosition {
  position_ms: number;
  ended: boolean;
}

interface DecodedClip {
  /** The bytes Rust plays: a WAV encoding of the decoded PCM
      (AMR/3GP), or the original file bytes (native formats). */
  bytes: Uint8Array;
  /** "wav" when the bytes are an encoded WAV blob, "native" when
      they are the original file bytes — the TEMP-DIAG play line
      tells them apart. */
  kind: "wav" | "native";
  peaks: number[] | null;
  durationMs: number;
  /** Peak |sample| of the decoded PCM — the silence diagnostic. 0
      when no PCM was decoded (a native-format clip). */
  peak: number;
  /**
   * True when the duration is still unknown (a native clip with no
   * metadata duration): Rust's decoded duration fills it in on the
   * first play.
   */
  needsDuration: boolean;
}

/** Position poll interval (~4 Hz, the old `timeupdate` rate). */
const POLL_INTERVAL_MS = 250;
/** A play that never answers in this long is a failed play, not a hang. */
const PLAY_TIMEOUT_MS = 10_000;

function idleSnapshot(): ClipSnapshot {
  return {
    status: "idle",
    isPlaying: false,
    positionMs: 0,
    durationMs: 0,
    peaks: null,
    error: null,
  };
}

/** A promise that rejects with a `TimeoutError` after `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(() => {
      const err = new Error("audio play timed out");
      err.name = "TimeoutError";
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    window.clearTimeout(timer);
  });
}

class VoicePlaybackController {
  private decoded = new Map<string, DecodedClip>();
  private decoding = new Map<string, Promise<DecodedClip>>();
  private snapshots = new Map<string, ClipSnapshot>();
  private listeners = new Set<() => void>();

  /** The clip loaded in the player (playing or paused). */
  private activeId: string | null = null;
  /** True while Rust is actually playing (not paused/ended). */
  private playing = false;
  /** True while Rust still holds a live sink for the active clip —
      false after a natural end or a stop, when a tap must re-play
      from the start instead of resuming. */
  private hasSink = false;
  private pausedSec = 0;
  /** The position poll timer (only while playing). */
  private pollTimer: number | null = null;
  /** Guards the decode-then-play race: a stale decode never starts. */
  private playToken = 0;
  private pendingPlay: { id: string; token: number } | null = null;

  // ---- subscriptions (stable refs for useSyncExternalStore) ----

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (id: string): ClipSnapshot => {
    let snap = this.snapshots.get(id);
    if (!snap) {
      snap = idleSnapshot();
      this.snapshots.set(id, snap);
    }
    return snap;
  };

  private emit(): void {
    this.listeners.forEach((l) => l());
  }

  /** Replace one clip's snapshot (new object = its player re-renders). */
  private setSnapshot(id: string, patch: Partial<ClipSnapshot>): void {
    const prev = this.getSnapshot(id);
    this.snapshots.set(id, { ...prev, ...patch });
    this.emit();
  }

  // ---- the Rust player ----

  /** Stop Rust playback, fire-and-forget (never throws). */
  private stopRust(): void {
    void invoke("audio_stop").catch(() => {});
  }

  private startPolling(id: string): void {
    this.stopPolling();
    this.pollTimer = window.setInterval(() => {
      void this.poll(id);
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** One position tick: the playhead, or the natural end. */
  private async poll(id: string): Promise<void> {
    if (id !== this.activeId || !this.playing) return;
    let pos: AudioPosition;
    try {
      pos = await invoke<AudioPosition>("audio_position");
    } catch {
      // A failed poll is not a failed clip — the audio keeps
      // playing and the next tick retries. TEMP-DIAG.
      diag("warn", "audio position poll failed");
      return;
    }
    if (id !== this.activeId || !this.playing) return;
    if (pos.ended) {
      // Natural end: the clip is done — back to the start, not
      // playing. The active id stays, so a tap replays from 0
      // (through `play`, since the drained sink cannot resume).
      this.playing = false;
      this.hasSink = false;
      this.pausedSec = 0;
      this.stopPolling();
      this.setSnapshot(id, { isPlaying: false, positionMs: 0 });
      return;
    }
    const clip = this.decoded.get(id);
    this.setSnapshot(id, {
      positionMs: clampPositionMs(pos.position_ms, clip?.durationMs ?? 0),
    });
  }

  // ---- decode ----

  private async decode(id: string, load: ClipLoader): Promise<DecodedClip> {
    const cached = this.decoded.get(id);
    if (cached) return cached;
    const inflight = this.decoding.get(id);
    if (inflight) return inflight;
    const promise = this.decodeUncached(load);
    this.decoding.set(id, promise);
    try {
      const clip = await promise;
      this.decoded.set(id, clip);
      return clip;
    } finally {
      this.decoding.delete(id);
    }
  }

  private async decodeUncached(load: ClipLoader): Promise<DecodedClip> {
    const { bytes, mimeType, durationMs: metadataMs } = await load();
    const mime = mimeType.toLowerCase();
    if (mime === "audio/amr") {
      const { pcm, sampleRate } = await decodeAmr(bytes);
      return this.wavClip(pcm, sampleRate, metadataMs);
    }
    if (mime === "audio/3gpp" || mime === "audio/3gpp2") {
      const raw = extractAmrFrom3gp(bytes);
      if (raw) {
        const { pcm, sampleRate } = await decodeAmr(raw);
        return this.wavClip(pcm, sampleRate, metadataMs);
      }
      // Not a plain AMR track — Rust gets the original bytes (it
      // cannot decode AMR in 3GP either, so the clip errors and
      // falls back to the system player).
      return this.nativeClip(bytes, metadataMs, null);
    }
    if (mime === "audio/wav" || mime === "audio/x-wav") {
      // The original bytes play, and the parsed PCM gives real peaks
      // + an exact duration (the parse is lossless, so the parsed
      // duration wins over the metadata — unlike AMR, no frames are
      // ever lost here).
      const parsed = decodeWavPcm(bytes);
      if (parsed) {
        const peak = peakOf(parsed.pcm);
        return {
          bytes,
          kind: "native",
          peaks: computePeaks(parsed.pcm),
          durationMs: Math.round(
            (parsed.pcm.length / parsed.sampleRate) * 1000,
          ),
          peak,
          needsDuration: false,
        };
      }
      return this.nativeClip(bytes, metadataMs, null);
    }
    return this.nativeClip(bytes, metadataMs, null);
  }

  /**
   * A WAV-bytes clip from decoded PCM. The phone's duration is
   * authoritative for the total: when the decode comes up short
   * (frames lost in extraction — usually trailing silence), the PCM
   * is padded with silence up to it, so the displayed total, the
   * progress, and the seek all agree. Only for a small gap (≤ 10 s):
   * a bigger one means the metadata is wrong for this file, and
   * padding minutes of silence would be a lie. The peaks come from
   * the padded PCM, so the missing tail draws flat — honest about
   * where the audio ends.
   */
  private wavClip(
    pcm: Float32Array,
    sampleRate: number,
    metadataMs: number | undefined,
  ): DecodedClip {
    const decodedMs = Math.round((pcm.length / sampleRate) * 1000);
    if (
      metadataMs !== undefined &&
      metadataMs > decodedMs &&
      metadataMs - decodedMs <= 10_000
    ) {
      const targetSamples = Math.round((metadataMs / 1000) * sampleRate);
      const padded = new Float32Array(targetSamples);
      padded.set(pcm);
      pcm = padded;
    }
    if (pcm.length === 0) throw new Error("audio has no samples");
    const peak = peakOf(pcm);
    return {
      bytes: encodeWavPcm(pcm, sampleRate),
      kind: "wav",
      peaks: computePeaks(pcm),
      durationMs: Math.round((pcm.length / sampleRate) * 1000),
      peak,
      needsDuration: false,
    };
  }

  /**
   * A native clip: the original bytes play directly. The duration is
   * the phone's metadata when it has one; otherwise Rust's decoded
   * duration fills it in on the first play.
   */
  private nativeClip(
    bytes: Uint8Array,
    metadataMs: number | undefined,
    peaks: number[] | null,
  ): DecodedClip {
    const hasDuration = metadataMs !== undefined && metadataMs > 0;
    return {
      bytes,
      kind: "native",
      peaks,
      durationMs: hasDuration ? (metadataMs as number) : 0,
      peak: 0,
      needsDuration: !hasDuration,
    };
  }

  // ---- actions ----

  /** Decode in the background (player mount) so the wave is ready. */
  prepare = (id: string, load: ClipLoader): void => {
    if (this.decoded.has(id) || this.decoding.has(id)) return;
    this.setSnapshot(id, { status: "loading", error: null });
    this.decode(id, load).then(
      (clip) => {
        this.setSnapshot(id, {
          status: "ready",
          peaks: clip.peaks,
          durationMs: clip.durationMs,
        });
      },
      (e: unknown) => {
        // TEMP-DIAG: the decode failed (message only, no bytes).
        diag(
          "error",
          `voice decode failed: ${e instanceof Error ? e.message : "unknown"}`,
        );
        this.setSnapshot(id, {
          status: "error",
          error: e instanceof Error ? e.message : "couldn't play this clip",
        });
      },
    );
  };

  /** Play / pause the clip (the play button). */
  toggle = (id: string, load: ClipLoader): void => {
    if (id === this.activeId && this.playing) {
      void this.pauseActive();
      return;
    }
    if (id === this.activeId && this.hasSink) {
      void this.resumeActive();
      return;
    }
    void this.play(id, load, 0);
  };

  /**
   * Seek + play (tapping or dragging the waveform) — mobile's
   * behaviour: the tap seeks AND starts playing from there. On a clip
   * that hasn't decoded yet the offset rides along and applies once
   * the decode lands (mobile's stashed pending seek).
   */
  seekToFraction = (id: string, load: ClipLoader, fraction: number): void => {
    const clip = this.decoded.get(id);
    if (clip) {
      const offsetMs = fractionToMs(fraction, clip.durationMs);
      if (id === this.activeId && this.playing) {
        // Playing: seek in place, keep ticking.
        this.seekActive(offsetMs);
        return;
      }
      if (id === this.activeId && this.hasSink) {
        // Paused: seek in place, then resume (a tap seeks AND plays).
        this.seekActive(offsetMs);
        void this.resumeActive();
        return;
      }
      void this.play(id, load, offsetMs / 1000);
      return;
    }
    // Not decoded yet: decode, then play from the fraction of the
    // decoded duration (the metadata duration is the best estimate
    // until then — the offset is recomputed after the decode).
    void this.play(id, load, fraction, true);
  };

  /** The row unmounted (windowing, conversation switch): stop if active. */
  release = (id: string): void => {
    if (this.pendingPlay?.id === id) this.pendingPlay = null;
    if (id !== this.activeId) return;
    this.stopPolling();
    this.stopRust();
    this.activeId = null;
    this.hasSink = false;
    this.playing = false;
    this.pausedSec = 0;
    this.setSnapshot(id, { isPlaying: false, positionMs: 0 });
  };

  /** Stop whatever is playing (no clip stays active). */
  stop = (): void => {
    if (this.activeId) this.release(this.activeId);
  };

  // ---- internals ----

  private async play(
    id: string,
    load: ClipLoader,
    offsetSec: number,
    offsetIsFraction = false,
  ): Promise<void> {
    const token = ++this.playToken;
    this.pendingPlay = { id, token };
    // The old clip stops the moment the new one is tapped — even
    // while the new one is still decoding.
    if (this.activeId !== null && this.activeId !== id) {
      this.release(this.activeId);
    }
    this.setSnapshot(id, {
      status: this.decoded.has(id) ? "ready" : "loading",
      error: null,
    });
    let clip: DecodedClip;
    try {
      clip = await this.decode(id, load);
    } catch (e: unknown) {
      if (this.pendingPlay?.token !== token) return;
      this.pendingPlay = null;
      this.setSnapshot(id, {
        status: "error",
        error: e instanceof Error ? e.message : "couldn't play this clip",
      });
      return;
    }
    if (this.pendingPlay?.token !== token) return; // user moved on
    this.pendingPlay = null;
    this.setSnapshot(id, {
      status: "ready",
      peaks: clip.peaks,
      durationMs: clip.durationMs,
    });
    const offsetMs = offsetIsFraction
      ? fractionToMs(offsetSec, clip.durationMs)
      : clampPositionMs(Math.round(offsetSec * 1000), clip.durationMs);
    await this.start(id, offsetMs);
  }

  private async start(id: string, offsetMs: number): Promise<void> {
    const clip = this.decoded.get(id);
    if (!clip) return;
    const token = ++this.playToken;
    // TEMP-DIAG: play start — the source kind + the decoded peak tell
    // a silent-playback report which layer failed (silent decode, or
    // the machine's audio backend).
    diag(
      "info",
      `play ${id} src=${clip.kind} peak=${clip.peak.toFixed(3)} dur=${clip.durationMs}`,
    );
    // No explicit stop first: `audio_play` replaces the old sink
    // atomically under Rust's lock, and a fire-and-forget stop sent
    // just before the play could land AFTER it and kill the new clip.
    this.activeId = id;
    this.hasSink = false;
    this.pausedSec = 0;
    let info: AudioPlayInfo;
    try {
      info = await withTimeout(
        invoke<AudioPlayInfo>("audio_play", {
          dataBase64url: base64urlEncode(clip.bytes),
          startMs: offsetMs,
        }),
        PLAY_TIMEOUT_MS,
      );
    } catch (e: unknown) {
      // A superseded play (another clip started, or the row
      // unmounted) is not a failure — just pre-empted.
      if (this.playToken !== token || this.activeId !== id) return;
      const isTimeout = e instanceof Error && e.name === "TimeoutError";
      if (isTimeout) {
        // The command may still land after the timeout — stop
        // whatever it starts so no orphan clip plays.
        this.stopRust();
      }
      // TEMP-DIAG: Rust refused (or never answered) — its message,
      // truncated, says which layer failed (device open vs decode).
      diag(
        "error",
        `audio play failed: ${e instanceof Error ? e.message : "unknown"}`.slice(0, 200),
      );
      this.playing = false;
      this.hasSink = false;
      this.setSnapshot(id, {
        status: "error",
        isPlaying: false,
        error: "Couldn't play this clip in the app",
      });
      return;
    }
    // The play resolved after a supersede (a slow resolve racing a
    // switch): stop — the new clip owns the player now.
    if (this.playToken !== token || this.activeId !== id) {
      this.stopRust();
      return;
    }
    if (clip.needsDuration && info.duration_ms > 0) {
      clip.durationMs = info.duration_ms;
      clip.needsDuration = false;
    }
    this.playing = true;
    this.hasSink = true;
    this.setSnapshot(id, {
      isPlaying: true,
      positionMs: offsetMs,
      durationMs: clip.durationMs,
    });
    this.startPolling(id);
  }

  /** Seek the active clip in place (waveform tap/drag). */
  private seekActive(offsetMs: number): void {
    if (this.activeId === null) return;
    const id = this.activeId;
    const clip = this.decoded.get(id);
    const positionMs = clampPositionMs(offsetMs, clip?.durationMs ?? 0);
    // Fire-and-forget: a failed seek is non-fatal (the clip keeps
    // playing from the old playhead; the poll corrects the UI).
    invoke("audio_seek", { positionMs }).catch((e: unknown) => {
      // TEMP-DIAG: the seek failed (message only).
      diag(
        "warn",
        `audio seek failed: ${e instanceof Error ? e.message : "unknown"}`.slice(0, 200),
      );
    });
    this.setSnapshot(id, { positionMs });
  }

  private async pauseActive(): Promise<void> {
    if (this.activeId === null || !this.playing) return;
    const id = this.activeId;
    // The token serializes pause/resume: a resume tapped while this
    // pause is awaiting invalidates the post-await update, so the
    // last tap wins instead of the slowest invoke.
    const token = ++this.playToken;
    this.playing = false;
    this.stopPolling();
    // The last polled position is the fallback; the frozen playhead
    // (read after pausing) is exact.
    this.pausedSec = this.getSnapshot(id).positionMs / 1000;
    try {
      await invoke("audio_pause");
      const pos = await invoke<AudioPosition>("audio_position");
      this.pausedSec = pos.position_ms / 1000;
    } catch {
      // Already stopped, or the bridge dropped — the fallback stands.
    }
    if (this.playToken !== token || this.activeId !== id) return;
    this.setSnapshot(id, {
      isPlaying: false,
      positionMs: Math.round(this.pausedSec * 1000),
    });
  }

  private async resumeActive(): Promise<void> {
    if (this.activeId === null || this.playing || !this.hasSink) return;
    const id = this.activeId;
    const token = ++this.playToken;
    try {
      await invoke("audio_resume");
    } catch (e: unknown) {
      if (this.playToken !== token || this.activeId !== id) return;
      // TEMP-DIAG: the resume failed (message only).
      diag(
        "error",
        `audio resume failed: ${e instanceof Error ? e.message : "unknown"}`.slice(0, 200),
      );
      this.playing = false;
      this.hasSink = false;
      this.setSnapshot(id, {
        status: "error",
        isPlaying: false,
        error: "Couldn't play this clip in the app",
      });
      return;
    }
    if (this.playToken !== token || this.activeId !== id) return;
    this.playing = true;
    this.setSnapshot(id, { isPlaying: true });
    this.startPolling(id);
  }
}

/** Peak |sample| of a PCM buffer (0 for an empty buffer). */
function peakOf(pcm: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

/** The one playback controller for the whole app. */
export const voicePlayback = new VoicePlaybackController();
