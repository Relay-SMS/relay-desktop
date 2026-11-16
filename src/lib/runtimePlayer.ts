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
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { diag } from "./diag"; // TEMP-DIAG (temporary diagnostics, remove before release)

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
  events?: RuntimePlayerEvents;
}

/** Playhead poll interval (~4 Hz, the voice player's rate). */
const DEFAULT_TICK_MS = 250;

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
  return plan.kind === "runtime" ? { path: "runtime", plan } : { path: "native" };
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
    this.baseSecs = this.clampPosition(startAt);
    this.anchorNowMs = this.now();
    this.channel = this.createChannelFn();
    this.channel.onmessage = (buf) => this.drawFrame(buf);
    this.setState("loading");
    try {
      await this.invokeStart(this.baseSecs, gen);
    } catch (e: unknown) {
      if (gen !== this.gen) return; // stopped while starting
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
    this.baseSecs = this.clampPosition(seconds);
    this.anchorNowMs = this.now();
    this.setState("loading");
    this.pauseAfterFirstFrame = wasPaused;
    this.awaitingFirstFrame = true;
    try {
      await this.invokeStop();
      await this.invokeStart(this.baseSecs, gen);
    } catch (e: unknown) {
      if (gen !== this.gen) return;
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
    this.pauseAfterFirstFrame = false;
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
  ): Promise<void> {
    const gen = ++this.gen;
    this.pauseAfterFirstFrame = pauseAfterFirstFrame;
    this.awaitingFirstFrame = true;
    this.baseSecs = this.clampPosition(startAt);
    this.anchorNowMs = this.now();
    this.setState("loading");
    try {
      await this.invokeStart(this.baseSecs, gen);
    } catch (e: unknown) {
      if (gen !== this.gen) return;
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
    if (gen !== this.gen) await this.invokeStop();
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
