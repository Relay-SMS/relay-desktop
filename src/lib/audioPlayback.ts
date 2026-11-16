/**
 * Voice-playback controller — the desktop port of the phone's
 * `VoicePlaybackController` (singleton, one clip at a time, ~4 Hz
 * progress ticks). Owns the single shared `<audio>` element, the
 * decoded audio cache (decode once per attachment per session), and
 * the one live playback.
 *
 * React reads state through `useSyncExternalStore`: `getSnapshot(id)`
 * returns a memoised object per attachment that is only REPLACED when
 * that clip's own slice changes, so the progress tick re-renders just
 * the active player — the mobile `derivedStateOf` trick, in React form.
 * Nothing here imports React; the component subscribes with
 * `voicePlayback.subscribe`.
 *
 * ENGINE — an `<audio>` element, not Web Audio. The Web Audio path
 * died on device (2026-11-16): the decode was healthy (peak 0.409,
 * the right duration) but `resume()` rejected every time with
 * "Failed to start the audio device" — the AudioContext could never
 * leave `suspended`, so every clip played silently with moving
 * progress. Web Audio cannot start an audio device at all in the
 * AppImage's WebKitGTK; no gesture timing or resume retry can fix
 * that. The `<audio>` element drives a different pipeline (the
 * media element / GStreamer path), which is the remaining in-app
 * option — if the element fails too, the log line (`audio element
 * error`) says so and the system-player fallback is next.
 *
 * Decode routing (no phone or protocol changes — the bytes are the
 * already-downloaded cache file):
 * - `audio/amr` → opencore-amr WASM (`./amr`), PCM encoded to a WAV
 *   blob (`encodeWavPcm`) and played from its blob URL.
 * - `audio/3gpp` → extract the AMR frames from the container, then
 *   the same WASM + WAV path; if extraction fails, the original bytes
 *   play directly (the element may handle 3GP natively).
 * - `audio/wav` → the original bytes play directly, and the PCM is
 *   parsed (`decodeWavPcm`) for real peaks + duration.
 * - anything else (`audio/mpeg`, `audio/ogg`, …) → the original bytes
 *   play directly via blob URL; peaks stay the placeholder wave (no
 *   in-JS decoder for those formats) and the duration comes from the
 *   phone's metadata, or from the element once it plays.
 * A clip that plays no way reports `status: "error"` and the player
 * falls back to the file row with Open (system player).
 *
 * Progress comes from the element's `timeupdate` (~4 Hz, no timer);
 * seek sets `currentTime`. The element is created lazily on the first
 * play — never speculatively, and never during prepare (prepare only
 * decodes bytes; no media element mounts until the user taps play).
 */
import { decodeAmr, extractAmrFrom3gp } from "./amr";
import { computePeaks, decodeWavPcm, encodeWavPcm } from "./audioWaveform";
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
  /** Blob URL the `<audio>` element plays: a WAV encoding of the
      decoded PCM (AMR/3GP), or the original bytes (native formats). */
  audioUrl: string;
  /** "wav" when the URL is an encoded WAV blob, "native" when it is
      the original file bytes — the TEMP-DIAG play line tells them
      apart. */
  kind: "wav" | "native";
  peaks: number[] | null;
  durationMs: number;
  /** Peak |sample| of the decoded PCM — the silence diagnostic. 0
      when no PCM was decoded (a native-format clip). */
  peak: number;
  /**
   * True when the duration is still unknown (a native clip with no
   * metadata duration): the element learns it from `loadedmetadata`
   * on the first play and the snapshot updates then.
   */
  needsDuration: boolean;
}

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
  /** The one shared element, created lazily on the first play. */
  private audio: HTMLAudioElement | null = null;
  /** The URL currently loaded in the element (the stale-error guard). */
  private loadedUrl: string | null = null;
  private decoded = new Map<string, DecodedClip>();
  private decoding = new Map<string, Promise<DecodedClip>>();
  private snapshots = new Map<string, ClipSnapshot>();
  private listeners = new Set<() => void>();

  /** The clip loaded in the player (playing or paused). */
  private activeId: string | null = null;
  /** True while the element is actually playing (not paused/ended). */
  private playing = false;
  private pausedSec = 0;
  /** A seek that arrived before the metadata loaded — applied on
      `loadedmetadata`, when seeking becomes possible. */
  private pendingSeekSec: number | null = null;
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

  // ---- the element ----

  /**
   * The shared element, created once with its listeners. The
   * listeners are identity-guarded: `timeupdate` / `ended` only
   * report while a clip is active, and `error` / `loadedmetadata`
   * only for the URL currently loaded — a stale event from a
   * superseded clip (a src swap mid-load) is ignored, never applied
   * to the new clip's state.
   */
  private ensureAudio(): HTMLAudioElement {
    if (this.audio) return this.audio;
    const audio = new Audio();
    audio.addEventListener("timeupdate", () => {
      if (!this.playing || this.activeId === null) return;
      const clip = this.decoded.get(this.activeId);
      const positionMs = Math.round(audio.currentTime * 1000);
      this.setSnapshot(this.activeId, {
        positionMs:
          clip && clip.durationMs > 0
            ? Math.min(positionMs, clip.durationMs)
            : positionMs,
      });
    });
    audio.addEventListener("ended", () => {
      if (this.activeId === null) return;
      // Natural end: the clip is done — back to the start, not
      // playing. The active id stays, so a tap replays from 0.
      this.playing = false;
      this.pausedSec = 0;
      try {
        audio.currentTime = 0;
      } catch {
        // No metadata yet — nothing to rewind.
      }
      this.setSnapshot(this.activeId, { isPlaying: false, positionMs: 0 });
    });
    audio.addEventListener("loadedmetadata", () => {
      if (this.activeId === null) return;
      const clip = this.decoded.get(this.activeId);
      if (!clip || clip.audioUrl !== this.loadedUrl) return;
      if (clip.needsDuration && Number.isFinite(audio.duration)) {
        clip.durationMs = Math.round(audio.duration * 1000);
        clip.needsDuration = false;
        this.setSnapshot(this.activeId, { durationMs: clip.durationMs });
      }
      if (this.pendingSeekSec !== null) {
        const target = this.pendingSeekSec;
        this.pendingSeekSec = null;
        try {
          audio.currentTime = Math.min(
            target,
            Number.isFinite(audio.duration) ? audio.duration : target,
          );
        } catch {
          // Unseekable — playback continues from the start.
        }
      }
    });
    audio.addEventListener("error", () => {
      if (this.activeId === null) return;
      const clip = this.decoded.get(this.activeId);
      if (!clip || clip.audioUrl !== this.loadedUrl) return;
      // TEMP-DIAG: the element itself failed (code + message only).
      // If this fires on device, the whole WebKit media pipeline is
      // broken in the AppImage and the system-player fallback is next.
      const err = audio.error;
      diag(
        "error",
        `audio element error: code=${err?.code ?? "?"} ${err?.message ?? "unknown"}`.slice(0, 200),
      );
      this.playing = false;
      this.setSnapshot(this.activeId, {
        status: "error",
        isPlaying: false,
        error: "Couldn't play this clip in the app",
      });
    });
    this.audio = audio;
    return audio;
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
      // Not a plain AMR track — the element may still play the
      // container natively (the old Web Audio fallback,
      // `decodeAudioData`, is gone with the engine).
      return this.nativeClip(bytes, mimeType, metadataMs, null);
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
          audioUrl: blobUrlFor(bytes, mimeType),
          kind: "native",
          peaks: computePeaks(parsed.pcm),
          durationMs: Math.round(
            (parsed.pcm.length / parsed.sampleRate) * 1000,
          ),
          peak,
          needsDuration: false,
        };
      }
      return this.nativeClip(bytes, mimeType, metadataMs, null);
    }
    return this.nativeClip(bytes, mimeType, metadataMs, null);
  }

  /**
   * A WAV-blob clip from decoded PCM. The phone's duration is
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
      audioUrl: blobUrlFor(encodeWavPcm(pcm, sampleRate), "audio/wav"),
      kind: "wav",
      peaks: computePeaks(pcm),
      durationMs: Math.round((pcm.length / sampleRate) * 1000),
      peak,
      needsDuration: false,
    };
  }

  /**
   * A native clip: the original bytes play directly. The duration is
   * the phone's metadata when it has one; otherwise the element
   * learns it from `loadedmetadata` on the first play.
   */
  private nativeClip(
    bytes: Uint8Array,
    mimeType: string,
    metadataMs: number | undefined,
    peaks: number[] | null,
  ): DecodedClip {
    const hasDuration = metadataMs !== undefined && metadataMs > 0;
    return {
      audioUrl: blobUrlFor(bytes, mimeType),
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
    const clip = this.decoded.get(id);
    if (clip) {
      const offsetSec = Math.min(
        Math.max(fraction, 0) * clip.durationMs,
        clip.durationMs,
      ) / 1000;
      if (id === this.activeId && this.playing) {
        // Playing: seek in place, keep ticking.
        this.seekActive(offsetSec);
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
    this.stopElement();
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
    const token = ++this.playToken;
    const audio = this.ensureAudio();
    // TEMP-DIAG: play start — the source kind + the decoded peak tell
    // a silent-playback report which layer failed (silent decode, or
    // the machine's audio backend — the old `ctx=` field is gone with
    // the Web Audio engine).
    diag(
      "info",
      `play ${id} src=${clip.kind} peak=${clip.peak.toFixed(3)} dur=${clip.durationMs}`,
    );
    this.stopElement();
    this.activeId = id;
    this.pendingSeekSec = null;
    if (this.loadedUrl !== clip.audioUrl) {
      this.loadedUrl = clip.audioUrl;
      audio.src = clip.audioUrl;
    }
    // Seek before playing when the metadata is already there;
    // otherwise the offset rides as a pending seek and
    // `loadedmetadata` applies it. (A same-clip resume passes the
    // paused position, which the element already holds — the seek is
    // a harmless no-op then.)
    if (offsetSec > 0) {
      if (audio.readyState > 0) {
        try {
          audio.currentTime = Math.min(
            offsetSec,
            Number.isFinite(audio.duration) ? audio.duration : offsetSec,
          );
        } catch {
          this.pendingSeekSec = offsetSec;
        }
      } else {
        this.pendingSeekSec = offsetSec;
      }
    }
    this.pausedSec = 0;
    try {
      await audio.play();
    } catch (e: unknown) {
      // A superseded play (another clip started, or the row
      // unmounted) rejects with AbortError — not a failure, just
      // pre-empted. Anything else is the element refusing: the clip
      // errors and the player falls back to the file row + Open.
      if (this.playToken !== token || this.activeId !== id) return;
      const name = e instanceof Error ? e.name : "";
      if (name === "AbortError") return;
      // TEMP-DIAG: play() itself refused (name only).
      diag("error", `audio play failed: ${name || "unknown"}`);
      this.playing = false;
      this.setSnapshot(id, {
        status: "error",
        isPlaying: false,
        error: "Couldn't play this clip in the app",
      });
      return;
    }
    // The play resolved after a supersede (a slow resolve racing a
    // switch): stop — the new clip owns the element now.
    if (this.playToken !== token || this.activeId !== id) {
      audio.pause();
      return;
    }
    this.playing = true;
    this.setSnapshot(id, {
      isPlaying: true,
      positionMs: Math.round(offsetSec * 1000),
    });
  }

  /** Seek the playing clip in place (waveform drag while playing). */
  private seekActive(offsetSec: number): void {
    const audio = this.audio;
    if (!audio || this.activeId === null) return;
    if (audio.readyState > 0) {
      try {
        audio.currentTime = Math.min(
          offsetSec,
          Number.isFinite(audio.duration) ? audio.duration : offsetSec,
        );
      } catch {
        this.pendingSeekSec = offsetSec;
      }
    } else {
      this.pendingSeekSec = offsetSec;
    }
    this.setSnapshot(this.activeId, {
      positionMs: Math.round(offsetSec * 1000),
    });
  }

  private pauseActive(): void {
    if (this.activeId === null || !this.playing) return;
    const audio = this.audio;
    this.playing = false;
    if (audio) {
      audio.pause();
      this.pausedSec = audio.currentTime;
    }
    this.setSnapshot(this.activeId, {
      isPlaying: false,
      positionMs: Math.round(this.pausedSec * 1000),
    });
  }

  /** Pause the element and rewind it (a stop, not a pause). */
  private stopElement(): void {
    this.playing = false;
    this.pendingSeekSec = null;
    const audio = this.audio;
    if (audio) {
      audio.pause();
      try {
        audio.currentTime = 0;
      } catch {
        // No metadata yet — nothing to rewind.
      }
    }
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

/** A blob URL for bytes (WAV PCM or the original file). */
function blobUrlFor(bytes: Uint8Array, mimeType: string): string {
  const blob = new Blob([bytes as BlobPart], { type: mimeType });
  return URL.createObjectURL(blob);
}

/** The one playback controller for the whole app. */
export const voicePlayback = new VoicePlaybackController();
