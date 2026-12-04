/**
 * node:test for the gap-2 presence-indicator SEND
 * (`src/lib/presenceSend.ts` — desktop → hub → peer).
 *
 * The `PresenceSender` turns thread-open / thread-leave into
 * `send_presence` frames: VIEWING once when a thread opens, a
 * 20 s heartbeat re-send while the thread stays open, STOP once
 * when the user leaves (switch, deselect, Settings) or the app
 * unmounts — never one frame per render. The send function is
 * injected, so these tests record frames instead of touching
 * Tauri. The shape is group-capable by construction (same frame
 * for 1:1 and groups; the hub routes by conversation), so no
 * group-specific case is needed here.
 *
 * Timing uses node:test's fake timers (`mock.timers`, `setInterval`),
 * enabled only inside each test and reset in `finally`. Run with
 * plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/presenceSend.test.ts
 */
import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";

const { PresenceSender, PRESENCE_SEND_HEARTBEAT_MS, PRESENCE_IDLE_MS } =
  await import("../src/lib/presenceSend.ts");

type Frame = { conversationId: string; viewing: boolean };

function makeSender() {
  const frames: Frame[] = [];
  const sender = new PresenceSender((conversationId, viewing) => {
    frames.push({ conversationId, viewing });
  });
  return { sender, frames };
}

describe("PresenceSender", () => {
  test("constants: 20s heartbeat, inside the 45s peer expiry", () => {
    assert.equal(PRESENCE_SEND_HEARTBEAT_MS, 20_000);
    assert.ok(PRESENCE_SEND_HEARTBEAT_MS < 45_000);
  });

  test("open sends VIEWING once; re-opening the same thread sends no duplicate", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.open("123");
      sender.open("123");
      sender.open("123");
      assert.deepEqual(frames, [{ conversationId: "123", viewing: true }]);
      assert.equal(sender.active, "123");
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
    // The dispose STOP lands after reset (real timers) — it must
    // still go out once, for the live conversation.
    assert.deepEqual(frames, [
      { conversationId: "123", viewing: true },
      { conversationId: "123", viewing: false },
    ]);
  });

  test("heartbeat re-sends VIEWING while the thread stays open", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // t=0: VIEWING. Heartbeat at t=20000.
      sender.open("123");
      assert.equal(frames.length, 1);
      // t=19999: nothing yet.
      mock.timers.tick(19999);
      assert.equal(frames.length, 1);
      // t=20000: heartbeat re-sends VIEWING.
      mock.timers.tick(1);
      assert.deepEqual(frames[1], { conversationId: "123", viewing: true });
      // t=40000: heartbeat again.
      mock.timers.tick(20000);
      assert.equal(frames.length, 3);
      assert.deepEqual(frames[2], { conversationId: "123", viewing: true });
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("switching conversation stops the old one and starts the new one", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.open("123");
      sender.open("456");
      assert.deepEqual(frames, [
        { conversationId: "123", viewing: true },
        { conversationId: "123", viewing: false },
        { conversationId: "456", viewing: true },
      ]);
      assert.equal(sender.active, "456");
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("stop() while idle sends nothing; dispose() stops a live VIEWING", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.stop();
      assert.deepEqual(frames, []);
      sender.open("123");
      sender.dispose();
      assert.deepEqual(frames, [
        { conversationId: "123", viewing: true },
        { conversationId: "123", viewing: false },
      ]);
      assert.equal(sender.active, null);
      // A second dispose is a no-op.
      sender.dispose();
      assert.equal(frames.length, 2);
    } finally {
      mock.timers.reset();
    }
  });

  test("stop clears the heartbeat: no VIEWING after the STOP", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // t=0: VIEWING. Heartbeat at t=20000.
      sender.open("123");
      sender.stop();
      assert.deepEqual(frames, [
        { conversationId: "123", viewing: true },
        { conversationId: "123", viewing: false },
      ]);
      mock.timers.tick(PRESENCE_SEND_HEARTBEAT_MS * 3);
      assert.equal(frames.length, 2);
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("idle: no input for PRESENCE_IDLE_MS sends STOP and silences the heartbeat; activity resumes", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      assert.equal(PRESENCE_IDLE_MS, 180_000);
      sender.open("123");
      // Heartbeats run, but no activity: at the idle deadline the
      // STOP goes out (after the heartbeats before it).
      mock.timers.tick(PRESENCE_IDLE_MS);
      assert.deepEqual(frames.at(-1), {
        conversationId: "123",
        viewing: false,
      });
      assert.equal(sender.active, null);
      const stoppedAt = frames.length;
      mock.timers.tick(PRESENCE_SEND_HEARTBEAT_MS * 3);
      assert.equal(frames.length, stoppedAt);
      // Fresh input re-sends VIEWING and the heartbeat resumes.
      sender.noteActivity();
      assert.deepEqual(frames.at(-1), {
        conversationId: "123",
        viewing: true,
      });
      assert.equal(sender.active, "123");
      mock.timers.tick(PRESENCE_SEND_HEARTBEAT_MS);
      assert.deepEqual(frames.at(-1), {
        conversationId: "123",
        viewing: true,
      });
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("activity before the deadline keeps presence live past it", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.open("123");
      mock.timers.tick(PRESENCE_IDLE_MS - 1_000);
      sender.noteActivity();
      mock.timers.tick(PRESENCE_IDLE_MS - 1_000);
      // Still live: no STOP anywhere.
      assert.equal(sender.active, "123");
      assert.ok(frames.every((f) => f.viewing));
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("suspended (minimized/unfocused) sends STOP once; returning re-sends VIEWING", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.open("123");
      sender.setSuspended(true);
      sender.setSuspended(true);
      assert.deepEqual(frames, [
        { conversationId: "123", viewing: true },
        { conversationId: "123", viewing: false },
      ]);
      assert.equal(sender.active, null);
      mock.timers.tick(PRESENCE_SEND_HEARTBEAT_MS * 3);
      assert.equal(frames.length, 2);
      // Input while suspended must not resurrect presence.
      sender.noteActivity();
      assert.equal(frames.length, 2);
      sender.setSuspended(false);
      assert.deepEqual(frames.at(-1), {
        conversationId: "123",
        viewing: true,
      });
      assert.equal(sender.active, "123");
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("opening a thread while suspended sends nothing until the window returns", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.setSuspended(true);
      sender.open("123");
      mock.timers.tick(PRESENCE_SEND_HEARTBEAT_MS * 2);
      assert.deepEqual(frames, []);
      sender.setSuspended(false);
      assert.deepEqual(frames, [{ conversationId: "123", viewing: true }]);
      // Leaving while suspended: STOP already out, nothing more.
      sender.setSuspended(true);
      sender.stop();
      assert.deepEqual(frames, [
        { conversationId: "123", viewing: true },
        { conversationId: "123", viewing: false },
      ]);
      sender.setSuspended(false);
      assert.equal(frames.length, 2);
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("switching threads while idle stays silent until activity, then views the new thread", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.open("123");
      mock.timers.tick(PRESENCE_IDLE_MS);
      assert.deepEqual(frames.at(-1), {
        conversationId: "123",
        viewing: false,
      });
      const stoppedAt = frames.length;
      sender.open("456");
      assert.equal(frames.length, stoppedAt);
      sender.noteActivity();
      assert.deepEqual(frames.at(-1), {
        conversationId: "456",
        viewing: true,
      });
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });
});
