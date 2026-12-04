/**
 * The runtime video player: plays videos the webview cannot decode
 * (MMS clips, whose container holds codecs no webview ships) by
 * decoding them live in Rust (an ffmpeg sidecar) and painting the
 * frames into a canvas. Nothing is written to disk and nothing is
 * re-encoded — frames arrive as raw RGBA over a Tauri `Channel` and
 * each one is a single `putImageData`.
 *
 * The Rust contract (see `src-tauri/src/media.rs`):
 * - `probe_media(path)` → `{ kind: "native" | "runtime", width,
 *   height, fps, durationSecs, hasAudio }` (camelCase). Rejects when
 *   the file is unreadable, has no video stream, or the sidecar is
 *   missing.
 * - `start_runtime({ id, path, width, height, fps, startAt,
 *   onFrame })` spawns the video ffmpeg; frames arrive as real
 *   `ArrayBuffer`s on the Channel. Audio (when the clip has any) is
 *   decoded + played in Rust through the existing rodio player — no
 *   JS involvement, and NO Web Audio anywhere here (the webview's
 *   audio paths are broken on the test machine — see
 *   `audioPlayback.ts`).
 * - `stop_runtime({ id })` kills the video ffmpeg + stops the audio.
 *   Idempotent.
 *
 * Pause / resume / seek are all respawn: `stop_runtime` then
 * `start_runtime` with the new `startAt`, reusing the same Channel
 * object. The sync clock is the rodio position (the existing
 * `audio_position` command) when the clip has audio, else a JS
 * playhead (`performance.now`-based): the poll re-anchors the JS
 * clock to rodio's every 250 ms, so a failed poll just leaves the JS
 * clock running and the UI never stalls on the bridge.
 *
 * End of video: the playhead reaches `durationSecs` → the `ended`
 * state (replay offered). There is no Rust end event.
 *
 * State machine: idle → loading → playing ⇄ paused → ended, with
 * `error` from any failed start. `stop()` returns to idle from any
 * state and is idempotent — the lightbox calls it on close and on
 * unmount, so no ffmpeg is ever orphaned.
 *
 * `loading` is bounded: every start arms a first-frame timer (5 s
 * by default). A start whose first frame never lands — a seek past
 * the last frame makes ffmpeg emit zero frames and exit, so the
 * pump has nothing to send — retries once, then resolves instead of
 * spinning forever: `ended` when the target is at the clip's end,
 * `error` otherwise (the caller shows the system-player fallback).
 * A seek to within one frame of the end never respawns at all — it
 * goes straight to `ended`.
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { diag } from "./diag"; // Error log (local-only, see src/lib/diag.ts)

/** What the `probe_media` Rust command returns (camelCase, as Rust serializes it). */
export interface MediaProbeResult {
  kind: "native" | "runtime";
  width: number;
  height: number;
  fps: number;
  durationSecs: number;
  hasAudio: boolean;
  /** Codec names when the probe reports them (diag only). */
  videoCodec?: string;
  audioCodec?: string;
}

/** What the `audio_position` Rust command returns. */
interface AudioPosition {
  position_ms: number;
  ended: boolean;
}

/** The player's states — see the module doc for the transitions. */
export type RuntimePlayerState =
  | "idle"
  | "loading"
  | "playing"
  | "paused"
  | "ended"
  | "error";

/** Events the lightbox subscribes to (all optional). */
export interface RuntimePlayerEvents {
  onStateChange?(state: RuntimePlayerState): void;
  /** The first frame painted — the lightbox fades the layer in. */
  onFirstFrame?(): void;
  /** Playhead ticks while playing (and once on pause/seek/end). */
  onTimeUpdate?(positionSecs: number): void;
}

/** The `invoke` shape the player needs (the real one, or a test mock). */
export type RuntimeInvoke = <T>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

/** The Channel surface the player needs (the real one, or a test fake). */
export interface FrameChannel {
  onmessage: ((buf: ArrayBuffer) => void) | null;
}

/**
 * The canvas surface the player needs. `HTMLCanvasElement` satisfies
 * it (its `"2d"` `getContext` overload matches); the node tests pass a
 * fake. The player never touches `ImageData`'s constructor — node has
 * no `ImageData` global, so frames go through the context's
 * `createImageData` instead (one reusable buffer, `set` per frame).
 */
export interface RuntimeCanvas {
  width: number;
  height: number;
  getContext(
    contextId: "2d",
    options?: CanvasRenderingContext2DSettings,
  ): CanvasRenderingContext2D | null;
  toDataURL(): string;
}

/** Test seams: the bridge, the clock, and the tick rate. */
export interface RuntimePlayerDeps {
  invoke?: RuntimeInvoke;
  createChannel?: () => FrameChannel;
  /** Milliseconds, `performance.now`-like. */
  now?: () => number;
  /** Rodio position in seconds, or null when unreadable. */
  readAudioPosition?: () => Promise<number | null>;
  /** Playhead poll interval (default 250 ms, the voice player's rate). */
  tickMs?: number;
  /** First-frame wait after a start/respawn (default 5000 ms). */
  firstFrameTimeoutMs?: number;
  events?: RuntimePlayerEvents;
}

/** Playhead poll interval (~4 Hz, the voice player's rate). */
const DEFAULT_TICK_MS = 250;

/**
 * Longest a start/respawn waits for its first frame before it
 * retries once, then gives up (see the module doc). A healthy
 * respawn delivers in well under a second — even a seek across a
 * clip with a single keyframe decodes forward at full speed — so
 * 5 s is a generous bound that only bites on a genuine stall.
 */
const DEFAULT_FIRST_FRAME_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// Probe dispatch
// ---------------------------------------------------------------------------

/** Where a probed video plays: the `<video>` element, the runtime player, or the system player. */
export type ProbeOutcome =
  | { path: "native" }
  | { path: "runtime"; plan: MediaProbeResult }
  | { path: "external" };

/**
 * Probe one cached file and decide where it plays. A rejection
 * (unreadable, no video stream, sidecar missing) is the system-player
 * fallback — the caller shows the existing "can't play in the app"
 * state, never a dead frame.
 */
export async function resolveVideoPath(
  absolutePath: string,
  invokeFn: RuntimeInvoke = invoke,
  opts: { forceRuntime?: boolean } = {},
): Promise<ProbeOutcome> {
  let plan: MediaProbeResult;
  try {
    plan = await invokeFn<MediaProbeResult>("probe_media", {
      path: absolutePath,
    });
  } catch (e: unknown) {
    // TEMP-DIAG: the probe failed (message only).
    diag(
      "error",
      `probe failed: ${e instanceof Error ? e.message : "unknown"}`.slice(
        0,
        200,
      ),
    );
    return { path: "external" };
  }
  // TEMP-DIAG: the probe result — kind + geometry + codecs when known.
  const codecs =
    plan.videoCodec !== undefined || plan.audioCodec !== undefined
      ? ` codecs=${plan.videoCodec ?? "?"}+${plan.audioCodec ?? "?"}`
      : "";
  diag(
    "info",
    `probe ${plan.kind} ${plan.width}x${plan.height} ${plan.fps}fps ` +
      `dur=${plan.durationSecs}s audio=${plan.hasAudio}${codecs}`,
  );
  // forceRuntime: chunked HD videos never take the native blob
  // <video> path — a multi-MB blob in WebKitGTK froze the app on
  // play (Kristin 2026-12-04); the ffmpeg canvas player is the
  // proven path and the probe plan carries its geometry either way.
  return plan.kind === "runtime" || opts.forceRuntime === true
    ? { path: "runtime", plan }
    : { path: "native" };
}

// ---------------------------------------------------------------------------
// The player
// ---------------------------------------------------------------------------

export class RuntimePlayer {
  /** The runtime session id (the attachment id — unique per item). */
  readonly id: string;

  private readonly invokeFn: RuntimeInvoke;
  private readonly createChannelFn: () => FrameChannel;
  private readonly now: () => number;
  private readonly readAudioPosition: () => Promise<number | null>;
  private readonly tickMs: number;
  private readonly firstFrameTimeoutMs: number;
  private readonly events: RuntimePlayerEvents | undefined;

  private currentState: RuntimePlayerState = "idle";
  private plan: MediaProbeResult | null = null;
  private path: string | null = null;
  private canvas: RuntimeCanvas | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  /** One reusable frame buffer — `set` per frame, never reallocated. */
  private frame: ImageData | null = null;
  /** The one Channel, created on open and reused across respawns. */
  private channel: FrameChannel | null = null;
  /** True once a frame has painted (drives the crossfade snapshot — sticky across respawns). */
  private hasFrame = false;
  /** True while a start/respawn is waiting for its first frame — the
      loading → playing transition keys off this, not `hasFrame`
      (which stays true across respawns). */
  private awaitingFirstFrame = false;
  /** A seek while paused: stop again after the preview frame lands. */
  private pauseAfterFirstFrame = false;
  /**
   * Generation counter: every stop/pause/seek/respawn bumps it, and
   * every async continuation checks it — a start that resolves after
   * a stop kills the runtime it just created instead of orphaning an
   * ffmpeg, and a stale continuation never touches state.
   */
  private gen = 0;
  /** The playhead poll timer (only while playing). */
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  /** A tick already awaiting the bridge — the next one skips, never stacks. */
  private tickInFlight = false;
  /** The first-frame timer for the current start (null when no start is awaiting a frame). */
  private firstFrameTimer: ReturnType<typeof setTimeout> | null = null;
  /** This start already spent its one first-frame retry. */
  private firstFrameTimedOut = false;

  /** Playhead anchor: the position at `anchorNowMs` (re-anchored by every rodio poll). */
  private baseSecs = 0;
  private anchorNowMs = 0;

  constructor(id: string, deps: RuntimePlayerDeps = {}) {
    this.id = id;
    this.invokeFn = deps.invoke ?? invoke;
    this.createChannelFn =
      deps.createChannel ?? (() => new Channel<ArrayBuffer>());
    this.now = deps.now ?? (() => performance.now());
    this.tickMs = deps.tickMs ?? DEFAULT_TICK_MS;
    this.firstFrameTimeoutMs =
      deps.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS;
    this.events = deps.events;
    this.readAudioPosition =
      deps.readAudioPosition ??
      (async () => {
        try {
          const pos =
            await this.invokeFn<AudioPosition>("audio_position");
          return pos.position_ms / 1000;
        } catch {
          return null;
        }
      });
  }

  getState(): RuntimePlayerState {
    return this.currentState;
  }

  /** The clip's duration in seconds (0 when unknown). */
  get durationSecs(): number {
    return this.plan?.durationSecs ?? 0;
  }

  /** The current playhead in seconds (the rodio clock when audio exists, else the JS playhead). */
  get positionSecs(): number {
    if (
      this.currentState === "playing" ||
      this.currentState === "loading"
    ) {
      const elapsed = (this.now() - this.anchorNowMs) / 1000;
      return this.clampPosition(this.baseSecs + elapsed);
    }
    return this.baseSecs;
  }

  /**
   * Open the player on a canvas and start the runtime at `startAt`
   * (default 0). Resolves once the runtime is started — the state
   * stays `loading` until the first frame lands, then becomes
   * `playing`. Rejects (state `error`) when the runtime won't start;
   * the caller shows the system-player fallback then.
   */
  async open(
    canvas: RuntimeCanvas,
    plan: MediaProbeResult,
    path: string,
    startAt = 0,
  ): Promise<void> {
    if (this.currentState !== "idle") await this.stop();
    const gen = ++this.gen;
    this.plan = plan;
    this.path = path;
    canvas.width = plan.width;
    canvas.height = plan.height;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.frame =
      this.ctx?.createImageData(plan.width, plan.height) ?? null;
    if (this.ctx === null || this.frame === null) {
      this.setState("error");
      throw new Error("canvas 2d context unavailable");
    }
    this.hasFrame = false;
    this.awaitingFirstFrame = true;
    this.firstFrameTimedOut = false;
    this.baseSecs = this.clampPosition(startAt);
    this.anchorNowMs = this.now();
    this.channel = this.createChannelFn();
    this.channel.onmessage = (buf) => this.drawFrame(buf);
    this.setState("loading");
    // Armed BEFORE the start: a start whose Rust command never
    // resolves is bounded too, not just one that starts silent.
    this.armFirstFrameTimer(gen);
    try {
      await this.invokeStart(this.baseSecs, gen);
    } catch (e: unknown) {
      if (gen !== this.gen) return; // stopped while starting
      this.clearFirstFrameTimer();
      this.setState("error");
      this.logStartFailure(e);
      throw e;
    }
    if (gen !== this.gen) return; // stopped while starting
    // TEMP-DIAG: the runtime is up (frames follow on the Channel).
    diag(
      "info",
      `runtime start ${this.id} ${plan.width}x${plan.height} at=${this.baseSecs}`,
    );
  }

  /** Pause: read the exact position, then stop the runtime (a resume respawns from it). */
  async pause(): Promise<void> {
    if (
      this.currentState !== "playing" &&
      this.currentState !== "loading"
    ) {
      return;
    }
    const gen = ++this.gen;
    // The exact position FIRST — the rodio clock when audio exists
    // (read before stopping, while the sink is still live), else the
    // JS playhead. A failed read falls back to the JS playhead.
    const position = await this.readPositionBeforeStop();
    if (gen !== this.gen) return;
    this.stopTick();
    this.clearFirstFrameTimer();
    this.baseSecs = position;
    this.anchorNowMs = this.now();
    await this.invokeStop();
    if (gen !== this.gen) return;
    this.setState("paused");
    this.events?.onTimeUpdate?.(position);
  }

  /** Resume from a pause, or replay from the start after the natural end. */
  async resume(): Promise<void> {
    if (
      this.currentState !== "paused" &&
      this.currentState !== "ended"
    ) {
      return;
    }
    const startAt = this.currentState === "ended" ? 0 : this.baseSecs;
    await this.respawn(startAt, false);
  }

  /**
   * Seek: stop the runtime, respawn at the new position, reusing the
   * same Channel. While paused the player stops again after the
   * preview frame lands, so the canvas shows the new position and
   * playback stays paused. Seeking from `ended` plays from the target.
   * Seeking to within one frame of the end resolves to `ended` at
   * once — no respawn, since no frame can follow the target.
   */
  async seek(seconds: number): Promise<void> {
    if (
      this.currentState === "idle" ||
      this.currentState === "error"
    ) {
      return;
    }
    const wasPaused = this.currentState === "paused";
    const gen = ++this.gen;
    this.stopTick();
    this.clearFirstFrameTimer();
    this.baseSecs = this.clampPosition(seconds);
    this.anchorNowMs = this.now();
    if (this.isAtEnd(this.baseSecs)) {
      // Within one frame of the end: no frame can follow the
      // target, so a respawn would emit zero frames and the player
      // would sit in `loading` forever — resolve as ended at once.
      this.pauseAfterFirstFrame = false;
      this.awaitingFirstFrame = false;
      this.baseSecs = this.plan?.durationSecs ?? this.baseSecs;
      this.anchorNowMs = this.now();
      await this.invokeStop();
      if (gen !== this.gen) return;
      this.setState("ended");
      this.events?.onTimeUpdate?.(this.baseSecs);
      return;
    }
    this.setState("loading");
    this.pauseAfterFirstFrame = wasPaused;
    this.awaitingFirstFrame = true;
    this.firstFrameTimedOut = false;
    this.armFirstFrameTimer(gen);
    try {
      await this.invokeStop();
      await this.invokeStart(this.baseSecs, gen);
    } catch (e: unknown) {
      if (gen !== this.gen) return;
      this.clearFirstFrameTimer();
      this.setState("error");
      this.logStartFailure(e);
      throw e;
    }
    if (gen !== this.gen) return;
    // The first frame lands → `playing` (or `paused` again when the
    // seek started paused — see `drawFrame`).
  }

  /** Stop the runtime and return to idle. Idempotent, never throws. */
  async stop(): Promise<void> {
    ++this.gen;
    this.stopTick();
    this.clearFirstFrameTimer();
    this.pauseAfterFirstFrame = false;
    this.awaitingFirstFrame = false;
    this.setState("idle");
    await this.invokeStop();
  }

  /**
   * The last painted frame as a data URL (the crossfade's outgoing
   * layer), or null when no frame has painted yet — the caller cuts
   * clean then instead of fading a black canvas.
   */
  snapshotFrame(): string | null {
    if (!this.hasFrame || this.canvas === null) return null;
    try {
      return this.canvas.toDataURL();
    } catch {
      return null;
    }
  }

  // ---- internals ----

  private async respawn(
    startAt: number,
    pauseAfterFirstFrame: boolean,
    alreadyRetried = false,
  ): Promise<void> {
    const gen = ++this.gen;
    this.clearFirstFrameTimer();
    this.pauseAfterFirstFrame = pauseAfterFirstFrame;
    this.awaitingFirstFrame = true;
    this.firstFrameTimedOut = alreadyRetried;
    this.baseSecs = this.clampPosition(startAt);
    this.anchorNowMs = this.now();
    if (this.isAtEnd(this.baseSecs)) {
      // A resume (or a retry) at the end: no frame can follow —
      // resolve as ended instead of respawning for zero frames.
      this.pauseAfterFirstFrame = false;
      this.awaitingFirstFrame = false;
      this.baseSecs = this.plan?.durationSecs ?? this.baseSecs;
      this.anchorNowMs = this.now();
      await this.invokeStop();
      if (gen !== this.gen) return;
      this.setState("ended");
      this.events?.onTimeUpdate?.(this.baseSecs);
      return;
    }
    this.setState("loading");
    this.armFirstFrameTimer(gen);
    try {
      await this.invokeStart(this.baseSecs, gen);
    } catch (e: unknown) {
      if (gen !== this.gen) return;
      this.clearFirstFrameTimer();
      this.setState("error");
      this.logStartFailure(e);
      throw e;
    }
    if (gen !== this.gen) return;
  }

  /**
   * One frame in = one `putImageData` — no queueing (ffmpeg's `-re`
   * paces the pipe at realtime, so the pipe can never outrun
   * playback). A ragged frame (wrong byte count) is dropped, never
   * painted. The first frame moves `loading` → `playing` (or back to
   * `paused` for a paused seek's preview frame) and re-anchors the
   * playhead — playback visibly starts here, not at the start call.
   */
  private drawFrame(buf: ArrayBuffer): void {
    if (this.ctx === null || this.frame === null || this.plan === null) {
      return;
    }
    const expected = this.plan.width * this.plan.height * 4;
    if (buf.byteLength !== expected) return;
    this.frame.data.set(new Uint8ClampedArray(buf));
    this.ctx.putImageData(this.frame, 0, 0);
    const firstFrameEver = !this.hasFrame;
    this.hasFrame = true;
    if (this.awaitingFirstFrame) {
      this.awaitingFirstFrame = false;
      this.clearFirstFrameTimer();
      this.anchorNowMs = this.now();
      if (firstFrameEver) this.events?.onFirstFrame?.();
      if (this.pauseAfterFirstFrame) {
        this.pauseAfterFirstFrame = false;
        // A seek while paused: the frame is the preview — stop again,
        // stay paused at the new position.
        void this.stopAndHoldPaused();
        return;
      }
      if (this.currentState === "loading") {
        this.setState("playing");
        this.startTick();
        this.events?.onTimeUpdate?.(this.positionSecs);
      }
    }
    if (this.currentState === "playing") this.checkEnded();
  }

  /** The paused-seek preview landed: stop the runtime again, stay paused. */
  private async stopAndHoldPaused(): Promise<void> {
    ++this.gen;
    this.stopTick();
    await this.invokeStop();
    this.setState("paused");
    this.events?.onTimeUpdate?.(this.baseSecs);
  }

  /**
   * The first-frame wait ran out: the start never delivered a frame
   * (a seek past the last frame, a wedged decode, a start whose
   * Rust command never resolved). Never a permanent spinner: at
   * the end → `ended`; first timeout → one respawn retry; second
   * timeout → `error` (the caller shows the system-player
   * fallback). Generation-guarded — a newer start supersedes this
   * one, and the timer is cleared the moment a frame lands.
   */
  private async onFirstFrameTimeout(gen: number): Promise<void> {
    if (gen !== this.gen) return;
    if (!this.awaitingFirstFrame || this.currentState !== "loading") {
      return;
    }
    if (this.isAtEnd(this.baseSecs)) {
      // Nothing left to play — resolve as ended, not an error.
      ++this.gen;
      this.awaitingFirstFrame = false;
      this.baseSecs = this.plan?.durationSecs ?? this.baseSecs;
      this.anchorNowMs = this.now();
      // TEMP-DIAG: the wait ran out at the end of the clip.
      diag("info", `runtime first frame timeout at end (${this.baseSecs}s)`);
      this.setState("ended");
      this.events?.onTimeUpdate?.(this.baseSecs);
      await this.invokeStop();
      return;
    }
    if (!this.firstFrameTimedOut) {
      this.firstFrameTimedOut = true;
      // TEMP-DIAG: the first frame never landed — one retry.
      diag(
        "error",
        `runtime first frame timeout at=${this.baseSecs}, retrying once`,
      );
      const target = this.baseSecs;
      const paused = this.pauseAfterFirstFrame;
      await this.respawn(target, paused, true).catch(() => {
        // A failed retry already set the `error` state.
      });
      return;
    }
    // Second timeout: give up — `error`, never a stuck spinner.
    // The generation bump makes a late in-flight start clean itself
    // up (see `invokeStart`); the state change comes first so that
    // cleanup runs (it skips while a newer start owns the session).
    ++this.gen;
    this.awaitingFirstFrame = false;
    // TEMP-DIAG: the retry's first frame never landed either.
    diag(
      "error",
      `runtime first frame timeout at=${this.baseSecs}, giving up`,
    );
    this.setState("error");
    await this.invokeStop();
  }

  /** True when a position is within one frame of the clip's end — no frame can follow it. */
  private isAtEnd(seconds: number): boolean {
    const duration = this.plan?.durationSecs ?? 0;
    if (duration <= 0) return false;
    const fps = this.plan?.fps ?? 0;
    const lastFrameAt = fps > 0 ? duration - 1 / fps : duration;
    return seconds >= lastFrameAt;
  }

  private armFirstFrameTimer(gen: number): void {
    this.clearFirstFrameTimer();
    this.firstFrameTimer = setTimeout(() => {
      this.firstFrameTimer = null;
      void this.onFirstFrameTimeout(gen);
    }, this.firstFrameTimeoutMs);
  }

  private clearFirstFrameTimer(): void {
    if (this.firstFrameTimer !== null) {
      clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }
  }

  /** One playhead tick: re-anchor to the rodio clock, report the position, check the end. */
  private async tick(): Promise<void> {
    if (this.currentState !== "playing" || this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      if (this.plan?.hasAudio) {
        // The rodio clock is the sync clock when audio exists; a
        // failed poll leaves the JS clock running (drift-tolerant).
        const pos = await this.readAudioPosition();
        if (this.currentState !== "playing") return;
        if (pos !== null) {
          this.baseSecs = pos;
          this.anchorNowMs = this.now();
        }
      }
      const position = this.positionSecs;
      this.events?.onTimeUpdate?.(position);
      this.checkEnded();
    } finally {
      this.tickInFlight = false;
    }
  }

  /** End of video: the playhead reached the duration — stop the runtime, offer replay. */
  private checkEnded(): void {
    const duration = this.plan?.durationSecs ?? 0;
    if (duration <= 0) return; // unknown duration — no end to reach
    if (this.positionSecs < duration) return;
    void this.finishEnded();
  }

  private async finishEnded(): Promise<void> {
    if (this.currentState !== "playing") return;
    ++this.gen;
    this.stopTick();
    this.baseSecs = this.plan?.durationSecs ?? this.baseSecs;
    this.anchorNowMs = this.now();
    await this.invokeStop();
    this.setState("ended");
    this.events?.onTimeUpdate?.(this.baseSecs);
  }

  /** The exact position before a stop: the rodio clock when audio exists, else the JS playhead. */
  private async readPositionBeforeStop(): Promise<number> {
    if (this.plan?.hasAudio) {
      const pos = await this.readAudioPosition();
      if (pos !== null) return this.clampPosition(pos);
    }
    return this.positionSecs;
  }

  private clampPosition(seconds: number): number {
    const duration = this.plan?.durationSecs ?? 0;
    const floored = Math.max(Number.isFinite(seconds) ? seconds : 0, 0);
    return duration > 0 ? Math.min(floored, duration) : floored;
  }

  private startTick(): void {
    this.stopTick();
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
  }

  private stopTick(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private setState(next: RuntimePlayerState): void {
    if (this.currentState === next) return;
    this.currentState = next;
    this.events?.onStateChange?.(next);
  }

  /**
   * Start the runtime at `startAt`. When the generation moved while
   * the start was in flight (a stop/pause/seek raced it), the start
   * still landed — kill what it just created, so no ffmpeg is
   * orphaned. The caller checks the generation too and returns
   * without touching state.
   *
   * The cleanup only runs when no newer start owns the session
   * (idle/paused/ended/error): while `loading` or `playing` a newer
   * start is in flight or running, and stopping by id would kill
   * THAT session — the Rust side kills the replaced session itself
   * when the newer start inserts (see `start_runtime`).
   */
  private async invokeStart(startAt: number, gen: number): Promise<void> {
    if (this.plan === null || this.path === null || this.channel === null) {
      throw new Error("runtime player is not open");
    }
    await this.invokeFn("start_runtime", {
      id: this.id,
      path: this.path,
      width: this.plan.width,
      height: this.plan.height,
      fps: this.plan.fps,
      startAt,
      onFrame: this.channel,
    });
    if (
      gen !== this.gen &&
      this.currentState !== "loading" &&
      this.currentState !== "playing"
    ) {
      await this.invokeStop();
    }
  }

  /** Stop the runtime. Idempotent, never throws — stop paths must not fail. */
  private async invokeStop(): Promise<void> {
    await this.invokeFn("stop_runtime", { id: this.id }).catch(() => {});
  }

  private logStartFailure(e: unknown): void {
    // TEMP-DIAG: the runtime wouldn't start (message only).
    diag(
      "error",
      `runtime start failed: ${e instanceof Error ? e.message : "unknown"}`.slice(
        0,
        200,
      ),
    );
  }
}
