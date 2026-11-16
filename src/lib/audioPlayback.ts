/**
 * Voice-playback controller — the desktop port of the phone's
 * `VoicePlaybackController` (singleton, one clip at a time, 5 Hz
 * progress ticks). Owns the single shared AudioContext, the decoded
 * audio cache (decode once per attachment per session), and the one
 * live source node.
 *
 * React reads state through `useSyncExternalStore`: `getSnapshot(id)`
 * returns a memoised object per attachment that is only REPLACED when
 * that clip's own slice changes, so the 5 Hz tick re-renders just the
 * active player — the mobile `derivedStateOf` trick, in React form.
 * Nothing here imports React; the component subscribes with
 * `voicePlayback.subscribe`.
 *
 * Decode routing (no phone or protocol changes — the bytes are the
 * already-downloaded cache file):
 * - `audio/amr` → opencore-amr WASM (`./amr`), PCM into an AudioBuffer.
 * - `audio/3gpp` → extract the AMR frames from the container, then
 *   the same WASM path; if extraction fails, `decodeAudioData` gets
 *   a chance (the platform may handle 3GP).
 * - anything else (`audio/mpeg`, `audio/ogg`, …) → `decodeAudioData`.
 * A clip that decodes no way reports `status: "error"` and the player
 * falls back to the file row with Open (system player).
 */
import { decodeAmr, extractAmrFrom3gp } from "./amr";
import { computePeaks } from "./audioWaveform";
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

interface DecodedClip {
  buffer: AudioBuffer;
  peaks: number[];
  durationMs: number;
  /** Peak |sample| of the decoded PCM — the silence diagnostic. */
  peak: number;
}

const TICK_MS = 200; // mobile's VoicePlaybackController.TICK_MS (5 Hz)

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

class VoicePlaybackController {
  private ctx: AudioContext | null = null;
  private decoded = new Map<string, DecodedClip>();
  private decoding = new Map<string, Promise<DecodedClip>>();
  private snapshots = new Map<string, ClipSnapshot>();
  private listeners = new Set<() => void>();

  /** The clip loaded in the player (playing or paused). */
  private activeId: string | null = null;
  private source: AudioBufferSourceNode | null = null;
  private startedCtxTime = 0;
  private startOffsetSec = 0;
  private pausedSec = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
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

  // ---- decode ----

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
    }
    return this.ctx;
  }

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
    const ctx = this.ensureCtx();
    const mime = mimeType.toLowerCase();
    let buffer: AudioBuffer;
    if (mime === "audio/amr") {
      const { pcm, sampleRate } = await decodeAmr(bytes);
      buffer = ctx.createBuffer(1, pcm.length, sampleRate);
      buffer.copyToChannel(pcm, 0);
    } else if (mime === "audio/3gpp" || mime === "audio/3gpp2") {
      const raw = extractAmrFrom3gp(bytes);
      if (raw) {
        const { pcm, sampleRate } = await decodeAmr(raw);
        buffer = ctx.createBuffer(1, pcm.length, sampleRate);
        buffer.copyToChannel(pcm, 0);
      } else {
        // Not a plain AMR track — the platform may still know it.
        buffer = await ctx.decodeAudioData(bytes.slice().buffer);
      }
    } else {
      // decodeAudioData detaches its input — copy first.
      buffer = await ctx.decodeAudioData(bytes.slice().buffer);
    }
    if (buffer.duration <= 0 || buffer.length === 0) {
      throw new Error("audio has no samples");
    }
    // The phone's duration is authoritative for the total: when the
    // decode comes up short (frames lost in extraction — usually
    // trailing silence), pad the tail with silence up to it, so the
    // displayed total, the progress, and the seek all agree. Only
    // for a small gap (≤ 10 s): a bigger one means the metadata is
    // wrong for this file, and padding minutes of silence would be
    // a lie. The peaks come from the padded buffer, so the missing
    // tail draws flat — honest about where the audio ends.
    const decodedMs = Math.round(buffer.duration * 1000);
    if (
      metadataMs !== undefined &&
      metadataMs > decodedMs &&
      metadataMs - decodedMs <= 10_000
    ) {
      buffer = this.padBufferTo(ctx, buffer, metadataMs);
    }
    const channel0 = buffer.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < channel0.length; i++) {
      const a = Math.abs(channel0[i]);
      if (a > peak) peak = a;
    }
    return {
      buffer,
      peaks: computePeaks(channel0),
      durationMs: Math.round(buffer.duration * 1000),
      peak,
    };
  }

  /** A copy of `buffer` padded with silence to `targetMs` (no-op when long enough). */
  private padBufferTo(
    ctx: AudioContext,
    buffer: AudioBuffer,
    targetMs: number,
  ): AudioBuffer {
    const targetSamples = Math.round(
      (targetMs / 1000) * buffer.sampleRate,
    );
    if (targetSamples <= buffer.length) return buffer;
    const out = ctx.createBuffer(
      buffer.numberOfChannels,
      targetSamples,
      buffer.sampleRate,
    );
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      out.copyToChannel(buffer.getChannelData(ch), ch);
    }
    return out;
  }

  /**
   * Unlock audio on the tap itself: WebKitGTK's autoplay policy
   * needs `resume()` synchronously inside the user gesture. Called
   * after an await (the decode), the gesture token is gone and the
   * context stays suspended — the source still runs, the progress
   * still moves, but nothing sounds. Every gesture entry point
   * (play, seek) calls this first; `start()` keeps its own resume
   * as a backstop.
   */
  private unlockAudio(): void {
    const ctx = this.ensureCtx();
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {
        // The start() backstop retries; its diag shows the failure.
      });
    }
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
    // Gesture entry point: unlock audio synchronously, before any
    // await (see `unlockAudio`).
    this.unlockAudio();
    if (id === this.activeId && this.source !== null) {
      this.pauseActive();
      return;
    }
    if (id === this.activeId && this.decoded.has(id)) {
      void this.start(id, this.pausedSec);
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
    // Gesture entry point: unlock audio synchronously, before any
    // await (see `unlockAudio`).
    this.unlockAudio();
    const clip = this.decoded.get(id);
    if (clip) {
      const offsetSec = Math.min(
        Math.max(fraction, 0) * clip.durationMs,
        clip.durationMs,
      ) / 1000;
      if (id === this.activeId && this.source !== null) {
        // Playing: restart the source at the new offset, keep ticking.
        void this.start(id, offsetSec);
        return;
      }
      void this.play(id, load, offsetSec);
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
    this.stopSource();
    this.activeId = null;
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
    const offset = offsetIsFraction
      ? Math.min(Math.max(offsetSec, 0), 1) * clip.durationMs / 1000
      : offsetSec;
    await this.start(id, Math.min(offset, clip.durationMs / 1000));
  }

  private async start(id: string, offsetSec: number): Promise<void> {
    const clip = this.decoded.get(id);
    if (!clip) return;
    const ctx = this.ensureCtx();
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch (e: unknown) {
        // TEMP-DIAG: the backstop resume failed — the clip will
        // play silently (context suspended).
        diag(
          "error",
          `audio resume failed: ${e instanceof Error ? e.message : "unknown"}`,
        );
      }
    }
    // TEMP-DIAG: play start — the context state + the decoded peak
    // tell a silent-playback report which layer failed (suspended
    // context, silent decode, or the machine's audio backend).
    diag(
      "info",
      `play ${id} ctx=${ctx.state} peak=${clip.peak.toFixed(3)} dur=${clip.durationMs}`,
    );
    this.stopSource();
    this.activeId = id;
    const source = ctx.createBufferSource();
    source.buffer = clip.buffer;
    source.connect(ctx.destination);
    // Identity check, not a flag: a replaced source's `ended` fires
    // later and must not touch the new source's state.
    source.onended = () => {
      if (source !== this.source) return;
      this.source = null;
      this.stopTick();
      // Natural end: the clip is done — back to the start, not playing.
      this.pausedSec = 0;
      this.setSnapshot(id, { isPlaying: false, positionMs: 0 });
    };
    this.source = source;
    this.startedCtxTime = ctx.currentTime;
    this.startOffsetSec = offsetSec;
    this.pausedSec = 0;
    source.start(0, offsetSec);
    this.setSnapshot(id, {
      isPlaying: true,
      positionMs: Math.round(offsetSec * 1000),
    });
    this.startTick();
  }

  private pauseActive(): void {
    if (this.activeId === null || this.source === null) return;
    this.pausedSec = this.currentPositionSec();
    this.stopSource();
    this.setSnapshot(this.activeId, {
      isPlaying: false,
      positionMs: Math.round(this.pausedSec * 1000),
    });
  }

  private stopSource(): void {
    this.stopTick();
    const source = this.source;
    this.source = null;
    if (source) {
      try {
        source.onended = null;
        source.stop();
      } catch {
        // Already stopped — nothing to do.
      }
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
    }
  }

  private currentPositionSec(): number {
    if (this.source === null || !this.ctx) return this.pausedSec;
    return this.startOffsetSec + (this.ctx.currentTime - this.startedCtxTime);
  }

  private startTick(): void {
    this.stopTick();
    this.tickTimer = setInterval(() => {
      if (this.activeId === null || this.source === null) {
        this.stopTick();
        return;
      }
      const clip = this.decoded.get(this.activeId);
      const positionMs = Math.round(this.currentPositionSec() * 1000);
      this.setSnapshot(this.activeId, {
        positionMs: clip
          ? Math.min(positionMs, clip.durationMs)
          : positionMs,
      });
    }, TICK_MS);
  }

  private stopTick(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }
}

/** The one playback controller for the whole app. */
export const voicePlayback = new VoicePlaybackController();
