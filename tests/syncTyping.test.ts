/**
 * node:test for the round-66 typing-indicator display (hub → desktop
 * only). Two halves:
 *
 * - Engine state (`SyncEngine.onTyping` in `src/lib/sync.ts`):
 *   START adds a sender (emits a snapshot), STOP removes one, a
 *   heartbeat refreshes the expiry without re-emitting, the 1s
 *   sweep drops senders past TYPING_EXPIRY_MS (10s, on the
 *   desktop's own clock from receipt — the frame's `t` is never
 *   used for expiry), snapshots list senders in first-seen order
 *   and omit conversations with no live typist, and malformed
 *   frames are dropped silently.
 * - Display half (`src/lib/typing.ts`): name resolution (1:1 uses
 *   the conversation's display name, groups resolve each sender
 *   via the contact directory with a raw-address fallback) and the
 *   phone's wording ("Alice is typing" / "Alice, Bob are typing").
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Expiry uses node:test's fake timers
 * (`mock.timers`, Date + setInterval), enabled only inside the
 * expiry tests and reset in `finally`. `setTimeout` stays real:
 * the link stub's `emitSyncMessage` waits on a 10ms `setTimeout`,
 * and mocking it would hang every `await` on an emit. Run with
 * plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncTyping.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";

const { SyncEngine, TYPING_EXPIRY_MS } = await import(
  "../src/lib/sync.ts"
);
const { formatTypingText, resolveTypingNames } = await import(
  "../src/lib/typing.ts"
);
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");
const coreStub = await import("./stubs/tauri-api-core.mjs");

const HUB_ID = "hub-1";
const CONV_1 = "123";
const CONV_2 = "456";
const ALICE = "+14845551234";
const BOB = "+14845555678";

function makeCallbacks(captured) {
  const noop = () => {};
  return {
    onSyncUi: noop,
    onConversations: noop,
    onMessages: noop,
    onThreadMessages: noop,
    onConversationUpsert: noop,
    onConversationDeleted: noop,
    onConversationCreated: noop,
    onConversationCreateFailed: noop,
    onMessageNew: noop,
    onMessageUpdated: noop,
    onConversationRead: noop,
    onTypingChanged: (typing) => captured.typing.push({ ...typing }),
    onOptimisticMessage: noop,
    onSendReconciled: noop,
    onSendFailed: noop,
    onActionReverted: noop,
    onCategoryMutes: noop,
    onScheduleConfirmed: noop,
    onScheduleFailed: noop,
    onScheduleFired: noop,
    onScheduleCancelled: noop,
    onScheduleCancelFailed: noop,
    onAttachmentReady: noop,
    onAttachmentProgress: noop,
    onAttachmentFailed: noop,
    onAttachmentEmpty: noop,
    onContactsChanged: noop,
    onContactPhotoFailed: noop,
    onContactPhotoSaved: noop,
    onIncomingCall: noop,
  };
}

/** First connect + an empty sync run, leaving the engine `live`. */
async function driveToLive(engine) {
  await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
  await linkStub.emitSyncMessage({
    type: "sync_started",
    mode: "full",
    total_messages: 0,
    hub_is_default_sms: true,
  });
  await linkStub.emitSyncMessage({ type: "sync_complete" });
}

function typingFrame(overrides) {
  return {
    type: "typing",
    conversation_id: CONV_1,
    sender: ALICE,
    typing: true,
    t: 1732800000000,
    ...overrides,
  };
}

/** Fake the Tauri webview so `isTauri()` passes (link wrappers). */
function installFakeBridge() {
  globalThis.window = { __TAURI_INTERNALS__: {} };
}

function removeFakeBridge() {
  delete globalThis.window;
}

describe("round 66 — typing engine state", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    installFakeBridge();
  });

  test("START adds the sender and emits a snapshot", async () => {
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(typingFrame({}));
    assert.deepEqual(captured.typing, [{ [CONV_1]: [ALICE] }]);
    engine.dispose();
    removeFakeBridge();
  });

  test("STOP removes the sender and emits an empty snapshot", async () => {
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(typingFrame({}));
    await linkStub.emitSyncMessage(typingFrame({ typing: false }));
    assert.deepEqual(captured.typing, [
      { [CONV_1]: [ALICE] },
      {},
    ]);
    engine.dispose();
    removeFakeBridge();
  });

  test("STOP for an unknown sender is a no-op (no emit)", async () => {
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(typingFrame({ typing: false }));
    await linkStub.emitSyncMessage(
      typingFrame({ sender: BOB, typing: false }),
    );
    assert.deepEqual(captured.typing, []);
    engine.dispose();
    removeFakeBridge();
  });

  test("snapshot keeps first-seen order across conversations", async () => {
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(typingFrame({ sender: BOB }));
    await linkStub.emitSyncMessage(typingFrame({ sender: ALICE }));
    await linkStub.emitSyncMessage(
      typingFrame({ conversation_id: CONV_2, sender: ALICE }),
    );
    assert.deepEqual(captured.typing.at(-1), {
      [CONV_1]: [BOB, ALICE],
      [CONV_2]: [ALICE],
    });
    // Stopping the only typist drops that conversation from the
    // snapshot outright — it never appears empty.
    await linkStub.emitSyncMessage(
      typingFrame({ conversation_id: CONV_2, typing: false }),
    );
    assert.deepEqual(captured.typing.at(-1), {
      [CONV_1]: [BOB, ALICE],
    });
    engine.dispose();
    removeFakeBridge();
  });

  test("a heartbeat refreshes the expiry without re-emitting", async () => {
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    mock.timers.enable({
      apis: ["Date", "setInterval"],
    });
    try {
      await linkStub.emitSyncMessage(typingFrame({}));
      assert.equal(captured.typing.length, 1);
      // 9s in: still live. Heartbeat (a repeat START) refreshes
      // the expiry to now + 10s — and emits nothing, the snapshot
      // keys did not change.
      mock.timers.tick(9000);
      await linkStub.emitSyncMessage(typingFrame({}));
      assert.equal(captured.typing.length, 1);
      // 9s more (18s after the first START, 9s after the
      // heartbeat): still live — the heartbeat, not the first
      // frame, is what the expiry counts from.
      mock.timers.tick(9000);
      assert.equal(captured.typing.length, 1);
      assert.deepEqual(captured.typing.at(-1), { [CONV_1]: [ALICE] });
      // 2s more (11s after the heartbeat): the sweep drops the
      // sender and emits the empty snapshot.
      mock.timers.tick(2000);
      assert.deepEqual(captured.typing.at(-1), {});
    } finally {
      mock.timers.reset();
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("the sweep drops only the expired sender", async () => {
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    mock.timers.enable({
      apis: ["Date", "setInterval"],
    });
    try {
      await linkStub.emitSyncMessage(typingFrame({ sender: ALICE }));
      mock.timers.tick(5000);
      await linkStub.emitSyncMessage(typingFrame({ sender: BOB }));
      // 6s more: Alice is 11s past her START (expired), Bob 6s
      // past his (live). The sweep drops Alice only.
      mock.timers.tick(6000);
      assert.deepEqual(captured.typing.at(-1), { [CONV_1]: [BOB] });
    } finally {
      mock.timers.reset();
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a heartbeat does not reorder first-seen senders", async () => {
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(typingFrame({ sender: BOB }));
    await linkStub.emitSyncMessage(typingFrame({ sender: ALICE }));
    // Heartbeat for Bob, then a third sender joins: Bob stays
    // first — refreshing an expiry never moves the sender.
    await linkStub.emitSyncMessage(typingFrame({ sender: BOB }));
    await linkStub.emitSyncMessage(
      typingFrame({ sender: "+14845559999" }),
    );
    assert.deepEqual(captured.typing.at(-1), {
      [CONV_1]: [BOB, ALICE, "+14845559999"],
    });
    engine.dispose();
    removeFakeBridge();
  });

  test("malformed frames are dropped silently (no emit, no throw)", async () => {
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({ type: "typing" });
    await linkStub.emitSyncMessage({ type: "typing", sender: ALICE });
    await linkStub.emitSyncMessage({
      type: "typing",
      conversation_id: CONV_1,
    });
    await linkStub.emitSyncMessage(
      typingFrame({ conversation_id: "" }),
    );
    await linkStub.emitSyncMessage(typingFrame({ sender: "" }));
    // A non-boolean `typing` is malformed — it must not read as a
    // STOP for a live sender, nor a START.
    await linkStub.emitSyncMessage(typingFrame({}));
    await linkStub.emitSyncMessage(typingFrame({ typing: "yes" }));
    assert.deepEqual(captured.typing, [{ [CONV_1]: [ALICE] }]);
    engine.dispose();
    removeFakeBridge();
  });

  test("the frame's t is never used for expiry", async () => {
    // A frame stamped far in the past (or future) still lives the
    // full window from receipt: expiry counts from Date.now(), not t.
    const captured = { typing: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    mock.timers.enable({
      apis: ["Date", "setInterval"],
    });
    try {
      await linkStub.emitSyncMessage(typingFrame({ t: 1000 }));
      mock.timers.tick(TYPING_EXPIRY_MS - 1000);
      assert.deepEqual(captured.typing.at(-1), { [CONV_1]: [ALICE] });
      mock.timers.tick(2000);
      assert.deepEqual(captured.typing.at(-1), {});
    } finally {
      mock.timers.reset();
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("TYPING_EXPIRY_MS is 10 seconds", () => {
    assert.equal(TYPING_EXPIRY_MS, 10_000);
  });
});

describe("round 66 — typing names and wording", () => {
  const oneToOne = {
    id: CONV_1,
    title: "Alice",
    displayName: "Alice",
    isGroup: false,
    participants: ["Alice"],
    lastMessage: "",
    lastMessageAt: 0,
    unread: 0,
  };
  const group = {
    ...oneToOne,
    id: CONV_2,
    title: "Family",
    displayName: "Family",
    isGroup: true,
  };

  test("1:1 uses the conversation's display name", () => {
    assert.deepEqual(resolveTypingNames(oneToOne, [ALICE]), ["Alice"]);
  });

  test("1:1 falls back to the title when there is no display name", () => {
    assert.deepEqual(
      resolveTypingNames({ ...oneToOne, displayName: null }, [ALICE]),
      ["Alice"],
    );
    assert.deepEqual(
      resolveTypingNames(
        { ...oneToOne, displayName: null, title: "+14845551234" },
        [ALICE],
      ),
      ["+14845551234"],
    );
  });

  test("groups resolve each sender via the contact directory", () => {
    const resolve = (address) =>
      address === ALICE ? "Alice" : address === BOB ? "Bob" : null;
    assert.deepEqual(
      resolveTypingNames(group, [ALICE, BOB], resolve),
      ["Alice", "Bob"],
    );
  });

  test("groups fall back to the raw address without a contact name", () => {
    assert.deepEqual(resolveTypingNames(group, [ALICE, BOB], () => null), [
      ALICE,
      BOB,
    ]);
    assert.deepEqual(resolveTypingNames(group, [ALICE]), [ALICE]);
  });

  test("groups dedupe a repeated sender", () => {
    assert.deepEqual(
      resolveTypingNames(group, [ALICE, ALICE, BOB], () => null),
      [ALICE, BOB],
    );
  });

  test("no senders resolves to no names", () => {
    assert.deepEqual(resolveTypingNames(oneToOne, []), []);
    assert.deepEqual(resolveTypingNames(group, [], () => "Alice"), []);
  });

  test("one sender: 'Name is typing'", () => {
    assert.equal(formatTypingText(["Alice"]), "Alice is typing");
  });

  test("two senders: 'Name, Name are typing'", () => {
    assert.equal(
      formatTypingText(["Alice", "Bob"]),
      "Alice, Bob are typing",
    );
  });

  test("no senders: null", () => {
    assert.equal(formatTypingText([]), null);
  });
});
