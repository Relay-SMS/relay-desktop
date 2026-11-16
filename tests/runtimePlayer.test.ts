/**
 * node:test for the runtime video player in `src/lib/runtimePlayer.ts`:
 * the probe dispatch (which plan → which path), the player state
 * machine (open → playing → pause → resume → seek → ended → stop),
 * and the seek/respawn call sequence (mock invoke — stop_runtime then
 * start_runtime with the new startAt, reusing the same Channel). The
 * bridge, the clock, and the canvas are all injected fakes; the
 * component wiring (MediaLightbox.tsx) is device-verified. Run with
 * plain node (no test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/runtimePlayer.test.ts
 *
 * Timer hygiene: every test that opens a player stops it in a
 * `finally` — the playhead poll is a real `setInterval`, and a
 * lingering one keeps the node test process alive.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveVideoPath,
  RuntimePlayer,
  type FrameChannel,
  type MediaProbeResult,
  type RuntimeCanvas,
  type RuntimeInvoke,
  type RuntimePlayerState,
} from "../src/lib/runtimePlayer.ts";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function runtimePlan(overrides: Partial<MediaProbeResult> = {}): MediaProbeResult {
  return {
    kind: "runtime",
    width: 4,
    height: 3,
    fps: 15,
    durationSecs: 10,
    hasAudio: false,
    ...overrides,
  };
}

function nativePlan(): MediaProbeResult {
  return {
    kind: "native",
    width: 320,
    height: 240,
    fps: 30,
    durationSecs: 5,
    hasAudio: true,
  };
}

/** One frame's RGBA bytes for a plan (width × height × 4). */
function frameBuffer(plan: MediaProbeResult): ArrayBuffer {
  return new ArrayBuffer(plan.width * plan.height * 4);
}

/** A fake Tauri Channel: the test delivers frames through it. */
class FakeChannel implements FrameChannel {
  onmessage: ((buf: ArrayBuffer) => void) | null = null;

  deliver(buf: ArrayBuffer): void {
    this.onmessage?.(buf);
  }
}

/** A fake canvas + 2d context (counts `putImageData` calls). */
function fakeCanvas() {
  const ctx = {
    putImageDataCalls: 0,
    createImageData(width: number, height: number) {
      return {
        data: new Uint8ClampedArray(width * height * 4),
        width,
        height,
      };
    },
    putImageData() {
      ctx.putImageDataCalls++;
    },
  };
  const canvas = {
    width: 0,
    height: 0,
    ctx,
    getContext() {
      return ctx;
    },
    toDataURL() {
      return "data:image/png;base64,FAKEFRAME";
    },
  };
  return { canvas: canvas as unknown as RuntimeCanvas, ctx };
}

interface InvokeCall {
  cmd: string;
  args: Record<string, unknown> | undefined;
}

/**
 * A mock bridge: records every call, resolves start/stop by default,
 * and lets individual tests fail start_runtime or defer it (the
 * stop-during-open race).
 */
function mockBridge(opts: {
  failStart?: boolean;
  deferStart?: boolean;
} = {}): {
  invoke: RuntimeInvoke;
  calls: InvokeCall[];
  resolveStart: () => void;
} {
  const calls: InvokeCall[] = [];
  let startResolve: (() => void) | null = null;
  const invoke: RuntimeInvoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "start_runtime") {
      if (opts.failStart) throw new Error("ffmpeg not found");
      if (opts.deferStart) {
        await new Promise<void>((resolve) => {
          startResolve = resolve;
        });
      }
    }
    return undefined as never;
  };
  return {
    invoke,
    calls,
    resolveStart: () => startResolve?.(),
  };
}

function callsOf(calls: InvokeCall[], cmd: string): InvokeCall[] {
  return calls.filter((c) => c.cmd === cmd);
}

describe("resolveVideoPath (probe dispatch)", () => {
  test("a native plan plays in the <video> element", async () => {
    const plan = nativePlan();
    const invoke: RuntimeInvoke = async () => plan as never;
    assert.deepEqual(await resolveVideoPath("/abs/clip.mp4", invoke), {
      path: "native",
    });
  });

  test("a runtime plan plays in the runtime player, with the plan", async () => {
    const plan = runtimePlan();
    const invoke: RuntimeInvoke = async () => plan as never;
    assert.deepEqual(await resolveVideoPath("/abs/clip.3gp", invoke), {
      path: "runtime",
      plan,
    });
  });

  test("a rejected probe falls back to the system player", async () => {
    const invoke: RuntimeInvoke = async () => {
      throw new Error("no video stream");
    };
    assert.deepEqual(await resolveVideoPath("/abs/broken.bin", invoke), {
      path: "external",
    });
  });

  test("the probe gets the absolute filesystem path", async () => {
    let seen: Record<string, unknown> | undefined;
    const invoke: RuntimeInvoke = async (cmd, args) => {
      seen = args;
      assert.equal(cmd, "probe_media");
      return nativePlan() as never;
    };
    await resolveVideoPath("/home/user/.local/share/relay/attachments/1.mp4", invoke);
    assert.deepEqual(seen, {
      path: "/home/user/.local/share/relay/attachments/1.mp4",
    });
  });
});

describe("RuntimePlayer state machine", () => {
  test("open → loading, first frame → playing, one putImageData per frame", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas, ctx } = fakeCanvas();
    const states: RuntimePlayerState[] = [];
    let nowMs = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
      events: { onStateChange: (s) => states.push(s) },
    });
    try {
      const opened = player.open(canvas, plan, "/abs/clip.3gp");
      assert.equal(player.getState(), "loading");
      await opened;
      assert.equal(player.getState(), "loading"); // still loading: no frame yet
      assert.equal(ctx.putImageDataCalls, 0);
      channel.deliver(frameBuffer(plan));
      assert.equal(player.getState(), "playing");
      assert.equal(ctx.putImageDataCalls, 1);
      channel.deliver(frameBuffer(plan));
      channel.deliver(frameBuffer(plan));
      assert.equal(ctx.putImageDataCalls, 3);
      assert.deepEqual(states, ["loading", "playing"]);
      assert.equal(player.durationSecs, 10);
      nowMs = 2000;
      assert.equal(player.positionSecs, 2);
    } finally {
      await player.stop();
    }
  });

  test("pause freezes the playhead and stops the runtime; resume respawns at the frozen position", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    let nowMs = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      nowMs = 2500;
      await player.pause();
      assert.equal(player.getState(), "paused");
      assert.equal(player.positionSecs, 2.5);
      assert.equal(callsOf(bridge.calls, "stop_runtime").length, 1);
      nowMs = 9000; // the clock runs on while paused — the playhead must not
      assert.equal(player.positionSecs, 2.5);
      await player.resume();
      assert.equal(player.getState(), "loading");
      const starts = callsOf(bridge.calls, "start_runtime");
      assert.equal(starts.length, 2);
      assert.equal(starts[1]?.args?.["startAt"], 2.5);
      assert.equal(starts[1]?.args?.["path"], "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      assert.equal(player.getState(), "playing");
      assert.equal(player.positionSecs, 2.5);
    } finally {
      await player.stop();
    }
  });

  test("seek while playing: stop_runtime then start_runtime with the new startAt, same Channel", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    let nowMs = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      nowMs = 1000;
      await player.seek(6);
      assert.equal(player.getState(), "loading");
      // The call sequence: open's start, then stop, then start at 6.
      const cmds = bridge.calls.map((c) => c.cmd);
      assert.deepEqual(cmds, [
        "start_runtime",
        "stop_runtime",
        "start_runtime",
      ]);
      const starts = callsOf(bridge.calls, "start_runtime");
      assert.equal(starts[1]?.args?.["startAt"], 6);
      // The respawn reuses the same Channel object — the Rust side
      // keeps sending frames to the one subscription.
      assert.equal(starts[0]?.args?.["onFrame"], channel);
      assert.equal(starts[1]?.args?.["onFrame"], channel);
      assert.equal(starts[0]?.args?.["onFrame"], starts[1]?.args?.["onFrame"]);
      channel.deliver(frameBuffer(plan));
      assert.equal(player.getState(), "playing");
      assert.equal(player.positionSecs, 6);
    } finally {
      await player.stop();
    }
  });

  test("seek while paused respawns for a preview frame, then stops again and stays paused", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas, ctx } = fakeCanvas();
    let nowMs = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      await player.pause();
      assert.equal(callsOf(bridge.calls, "stop_runtime").length, 1);
      await player.seek(7);
      assert.equal(player.getState(), "loading");
      channel.deliver(frameBuffer(plan));
      await sleep(10); // the preview-stop is async off the frame handler
      assert.equal(player.getState(), "paused");
      assert.equal(player.positionSecs, 7);
      assert.equal(ctx.putImageDataCalls, 2); // the preview frame painted
      // Pause stop + seek stop + preview stop; only two starts.
      assert.equal(callsOf(bridge.calls, "stop_runtime").length, 3);
      assert.equal(callsOf(bridge.calls, "start_runtime").length, 2);
      assert.equal(
        callsOf(bridge.calls, "start_runtime")[1]?.args?.["startAt"],
        7,
      );
    } finally {
      await player.stop();
    }
  });

  test("seek clamps to the clip (below 0 and past the duration)", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => 0,
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      await player.seek(-5);
      assert.equal(
        callsOf(bridge.calls, "start_runtime").at(-1)?.args?.["startAt"],
        0,
      );
      channel.deliver(frameBuffer(plan));
      await player.seek(99);
      assert.equal(
        callsOf(bridge.calls, "start_runtime").at(-1)?.args?.["startAt"],
        10,
      );
    } finally {
      await player.stop();
    }
  });

  test("the playhead reaching the duration ends the video (frame-driven)", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    const states: RuntimePlayerState[] = [];
    let nowMs = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
      events: { onStateChange: (s) => states.push(s) },
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      nowMs = 9900;
      channel.deliver(frameBuffer(plan));
      await sleep(10);
      assert.equal(player.getState(), "playing"); // not quite there
      nowMs = 10_000;
      channel.deliver(frameBuffer(plan));
      await sleep(10);
      assert.equal(player.getState(), "ended");
      assert.equal(player.positionSecs, 10);
      assert.equal(callsOf(bridge.calls, "stop_runtime").length, 1);
      assert.deepEqual(states, ["loading", "playing", "ended"]);
    } finally {
      await player.stop();
    }
  });

  test("the playhead reaching the duration ends the video (tick-driven)", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    let nowMs = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
      tickMs: 10,
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      nowMs = 10_500; // past the end, no more frames arrive
      await sleep(40);
      assert.equal(player.getState(), "ended");
      assert.equal(callsOf(bridge.calls, "stop_runtime").length, 1);
    } finally {
      await player.stop();
    }
  });

  test("resume from ended replays from 0", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    let nowMs = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      nowMs = 10_000;
      channel.deliver(frameBuffer(plan));
      await sleep(10);
      assert.equal(player.getState(), "ended");
      await player.resume();
      assert.equal(
        callsOf(bridge.calls, "start_runtime").at(-1)?.args?.["startAt"],
        0,
      );
      channel.deliver(frameBuffer(plan));
      assert.equal(player.getState(), "playing");
      assert.equal(player.positionSecs, 0);
    } finally {
      await player.stop();
    }
  });

  test("stop returns to idle and is idempotent", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => 0,
    });
    await player.open(canvas, plan, "/abs/clip.3gp");
    channel.deliver(frameBuffer(plan));
    await player.stop();
    assert.equal(player.getState(), "idle");
    await player.stop(); // no throw, no crash
    assert.equal(player.getState(), "idle");
  });

  test("a failed start rejects and the state is error (the caller shows the fallback)", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge({ failStart: true });
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    const states: RuntimePlayerState[] = [];
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => 0,
      events: { onStateChange: (s) => states.push(s) },
    });
    try {
      await assert.rejects(player.open(canvas, plan, "/abs/clip.3gp"));
      assert.equal(player.getState(), "error");
      assert.deepEqual(states, ["loading", "error"]);
    } finally {
      await player.stop();
    }
  });

  test("stop during open kills the runtime the late start creates (no orphan ffmpeg)", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge({ deferStart: true });
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => 0,
    });
    const opened = player.open(canvas, plan, "/abs/clip.3gp");
    await sleep(10); // the start is in flight
    assert.equal(player.getState(), "loading");
    await player.stop();
    assert.equal(player.getState(), "idle");
    bridge.resolveStart(); // the start lands AFTER the stop
    await opened;
    assert.equal(player.getState(), "idle");
    // The stop's own call + the stale continuation cleaning up the
    // runtime its start just created.
    assert.equal(callsOf(bridge.calls, "stop_runtime").length, 2);
  });

  test("a canvas without a 2d context fails before any start", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const canvas = {
      width: 0,
      height: 0,
      getContext() {
        return null;
      },
      toDataURL() {
        return "";
      },
    } as unknown as RuntimeCanvas;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => 0,
    });
    try {
      await assert.rejects(player.open(canvas, plan, "/abs/clip.3gp"));
      assert.equal(player.getState(), "error");
      assert.equal(callsOf(bridge.calls, "start_runtime").length, 0);
    } finally {
      await player.stop();
    }
  });

  test("a ragged frame (wrong byte count) is dropped, never painted", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas, ctx } = fakeCanvas();
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => 0,
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(new ArrayBuffer(3)); // 3 bytes, not a 4x3 RGBA frame
      assert.equal(player.getState(), "loading");
      assert.equal(ctx.putImageDataCalls, 0);
      channel.deliver(frameBuffer(plan));
      assert.equal(player.getState(), "playing");
      assert.equal(ctx.putImageDataCalls, 1);
    } finally {
      await player.stop();
    }
  });

  test("snapshotFrame is null before the first frame, a data URL after", async () => {
    const plan = runtimePlan();
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => 0,
    });
    try {
      assert.equal(player.snapshotFrame(), null);
      await player.open(canvas, plan, "/abs/clip.3gp");
      assert.equal(player.snapshotFrame(), null); // still loading
      channel.deliver(frameBuffer(plan));
      assert.equal(player.snapshotFrame(), "data:image/png;base64,FAKEFRAME");
    } finally {
      await player.stop();
    }
  });

  test("pause/resume/seek are no-ops from idle (no calls, no state change)", async () => {
    const bridge = mockBridge();
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      now: () => 0,
    });
    await player.pause();
    await player.resume();
    await player.seek(5);
    assert.equal(player.getState(), "idle");
    assert.deepEqual(bridge.calls, []);
    await player.stop();
  });
});

describe("RuntimePlayer with audio (the rodio clock)", () => {
  test("the playhead re-anchors to the rodio position while playing", async () => {
    const plan = runtimePlan({ hasAudio: true });
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    let nowMs = 0;
    const rodioSecs = 3;
    const positions: number[] = [];
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
      tickMs: 10,
      readAudioPosition: async () => rodioSecs,
      events: { onTimeUpdate: (p) => positions.push(p) },
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      // The JS clock says 0 (nowMs never moved); the rodio clock says 3.
      assert.equal(player.positionSecs, 0);
      await sleep(40); // several ticks, each re-anchoring to rodio
      assert.equal(player.positionSecs, 3);
      assert.ok(positions.some((p) => p === 3));
    } finally {
      await player.stop();
    }
  });

  test("pause reads the rodio position before stopping; resume respawns from it", async () => {
    const plan = runtimePlan({ hasAudio: true });
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    let nowMs = 0;
    let reads = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
      readAudioPosition: async () => {
        reads++;
        return 4.5;
      },
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      nowMs = 1000; // the JS clock says 1s; rodio says 4.5s — rodio wins
      await player.pause();
      assert.ok(reads >= 1);
      assert.equal(player.positionSecs, 4.5);
      await player.resume();
      assert.equal(
        callsOf(bridge.calls, "start_runtime").at(-1)?.args?.["startAt"],
        4.5,
      );
    } finally {
      await player.stop();
    }
  });

  test("an unreadable rodio position falls back to the JS playhead", async () => {
    const plan = runtimePlan({ hasAudio: true });
    const bridge = mockBridge();
    const channel = new FakeChannel();
    const { canvas } = fakeCanvas();
    let nowMs = 0;
    const player = new RuntimePlayer("a1", {
      invoke: bridge.invoke,
      createChannel: () => channel,
      now: () => nowMs,
      readAudioPosition: async () => null,
    });
    try {
      await player.open(canvas, plan, "/abs/clip.3gp");
      channel.deliver(frameBuffer(plan));
      nowMs = 2000;
      await player.pause();
      assert.equal(player.positionSecs, 2);
    } finally {
      await player.stop();
    }
  });
});
