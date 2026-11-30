/**
 * node:test for the round-70 typing-indicator SEND
 * (`src/lib/typingSend.ts` — desktop → hub → peer).
 *
 * The `TypingSender` debounces the composer's draft changes into
 * `send_typing` frames: START once when typing starts, a
 * heartbeat re-send while the user keeps typing, STOP once when
 * the user stops (idle), sends, clears, or switches
 * conversation — never one frame per keystroke. The send
 * function is injected, so these tests record frames instead of
 * touching Tauri.
 *
 * Timing uses node:test's fake timers (`mock.timers`, `setTimeout`
 * + `setInterval`), enabled only inside each test and reset in
 * `finally`. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/typingSend.test.ts
 */
import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";

const {
  TypingSender,
  TYPING_SEND_IDLE_MS,
  TYPING_SEND_HEARTBEAT_MS,
} = await import("../src/lib/typingSend.ts");

type Frame = { conversationId: string; typing: boolean };

function makeSender() {
  const frames: Frame[] = [];
  const sender = new TypingSender((conversationId, typing) => {
    frames.push({ conversationId, typing });
  });
  return { sender, frames };
}

describe("TypingSender", () => {
  test("constants: 5s idle, 4s heartbeat, heartbeat inside the 10s peer expiry", () => {
    assert.equal(TYPING_SEND_IDLE_MS, 5_000);
    assert.equal(TYPING_SEND_HEARTBEAT_MS, 4_000);
    assert.ok(TYPING_SEND_HEARTBEAT_MS < 10_000);
  });

  test("first input sends START once; further input sends no duplicate", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.input("123", true);
      sender.input("123", true);
      sender.input("123", true);
      assert.deepEqual(frames, [{ conversationId: "123", typing: true }]);
      assert.equal(sender.active, "123");
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
    // The dispose STOP lands after reset (real timers) — it must
    // still go out once, for the live conversation.
    assert.deepEqual(frames, [
      { conversationId: "123", typing: true },
      { conversationId: "123", typing: false },
    ]);
  });

  test("heartbeat re-sends START while typing; idle STOP ends it", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // t=0: START. Idle fires at t=5000, heartbeat at t=4000.
      sender.input("123", true);
      assert.equal(frames.length, 1);
      // t=2000: nothing yet. Typing again resets the idle to t=7000.
      mock.timers.tick(2000);
      sender.input("123", true);
      assert.equal(frames.length, 1);
      // t=4000: heartbeat re-sends START.
      mock.timers.tick(2000);
      assert.deepEqual(frames[1], { conversationId: "123", typing: true });
      // t=6000: nothing (heartbeat at 8000, idle at 7000).
      // Typing again resets the idle to t=11000.
      mock.timers.tick(2000);
      sender.input("123", true);
      assert.equal(frames.length, 2);
      // t=8000: heartbeat re-sends START.
      mock.timers.tick(2000);
      assert.equal(frames.length, 3);
      // t=10999: still live (idle at 11000, heartbeat at 12000).
      mock.timers.tick(2999);
      assert.equal(frames.length, 3);
      // t=11000: idle fires → STOP.
      mock.timers.tick(1);
      assert.deepEqual(frames[3], { conversationId: "123", typing: false });
      assert.equal(sender.active, null);
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("empty input stops typing; empty input while idle sends nothing", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.input("123", false);
      assert.deepEqual(frames, []);
      sender.input("123", true);
      assert.equal(frames.length, 1);
      sender.input("123", false);
      assert.deepEqual(frames, [
        { conversationId: "123", typing: true },
        { conversationId: "123", typing: false },
      ]);
      assert.equal(sender.active, null);
      // No timers left running: ticking changes nothing.
      mock.timers.tick(TYPING_SEND_IDLE_MS + TYPING_SEND_HEARTBEAT_MS);
      assert.equal(frames.length, 2);
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("switching conversation stops the old one and starts the new one", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.input("123", true);
      sender.input("456", true);
      assert.deepEqual(frames, [
        { conversationId: "123", typing: true },
        { conversationId: "123", typing: false },
        { conversationId: "456", typing: true },
      ]);
      assert.equal(sender.active, "456");
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });

  test("stop() while idle sends nothing; dispose() stops a live START", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      sender.stop();
      assert.deepEqual(frames, []);
      sender.input("123", true);
      sender.dispose();
      assert.deepEqual(frames, [
        { conversationId: "123", typing: true },
        { conversationId: "123", typing: false },
      ]);
      assert.equal(sender.active, null);
      // A second dispose is a no-op.
      sender.dispose();
      assert.equal(frames.length, 2);
    } finally {
      mock.timers.reset();
    }
  });

  test("idle STOP clears the heartbeat: no START after the STOP", () => {
    const { sender, frames } = makeSender();
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // t=0: START. Heartbeat at t=4000, idle at t=5000.
      sender.input("123", true);
      mock.timers.tick(TYPING_SEND_IDLE_MS);
      assert.deepEqual(frames, [
        { conversationId: "123", typing: true },
        { conversationId: "123", typing: true },
        { conversationId: "123", typing: false },
      ]);
      mock.timers.tick(TYPING_SEND_HEARTBEAT_MS * 3);
      assert.equal(frames.length, 3);
    } finally {
      mock.timers.reset();
      sender.dispose();
    }
  });
});
