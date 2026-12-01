/**
 * node:test for the round-72 background sync in `src/lib/sync.ts`
 * (`set_chat_background` frame): a background picked on one device
 * syncs to the others through the hub.
 *
 * - Parse: a valid image / color / clear frame parses; a malformed
 *   frame (missing conversation id, unknown kind, an image without
 *   `image_b64`, a color without a hex) is null. Brightness clamps
 *   to 0–100; a non-numeric brightness reads as absent.
 * - Outbound: an image pick sends `set_chat_background` with the
 *   base64 JPEG + brightness; a color pick sends the hex; a clear
 *   sends kind=clear; a brightness-only change re-reads the local
 *   file so the hub still gets the full frame. Offline: the send
 *   resolves (no throw, no revert — the local pick stays).
 * - Inbound: a `set_chat_background` image frame writes the bytes
 *   to `chat_backgrounds/<id>.jpg` and fires
 *   `onChatBackgroundChanged`; color and clear fire it too; a
 *   malformed frame is dropped silently.
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). The background files land under a test
 * temp dir via the fs stub root. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncChatBackground.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFsRoot } from "./stubs/root.mjs";

const { SyncEngine, parseSetChatBackground } = await import(
  "../src/lib/sync.ts"
);
const { saveChatBackgroundImage } = await import(
  "../src/lib/chatBackgroundFiles.ts"
);
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

const HUB_ID = "hub-1";
const CONV_ID = "123";

function makeCallbacks() {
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
async function driveToLive(engine, hubId = HUB_ID) {
  await engine.handleConnection({ state: "connected", hub_id: hubId });
  await linkStub.emitSyncMessage({
    type: "sync_started",
    mode: "full",
    total_messages: 0,
    hub_is_default_sms: true,
  });
  await linkStub.emitSyncMessage({ type: "sync_complete" });
}

/** A live engine: init + cache load + first connect + empty sync. */
async function makeLiveEngine(callbacks) {
  const engine = new SyncEngine(callbacks);
  assert.equal(await engine.init(), true);
  await engine.loadCache();
  await driveToLive(engine);
  return engine;
}

function b64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

describe("parseSetChatBackground (round 72)", () => {
  test("an image frame parses (brightness clamped)", () => {
    const parsed = parseSetChatBackground({
      type: "set_chat_background",
      conversation_id: "123",
      kind: "image",
      image_b64: b64(new Uint8Array([1, 2, 3])),
      brightness: 150,
    });
    assert.deepEqual(parsed, {
      conversationId: "123",
      kind: "image",
      imageB64: b64(new Uint8Array([1, 2, 3])),
      brightness: 100,
    });
  });

  test("a color frame parses (hex normalized)", () => {
    const parsed = parseSetChatBackground({
      type: "set_chat_background",
      conversation_id: "123",
      kind: "color",
      color: "#1e4fd8",
    });
    assert.deepEqual(parsed, {
      conversationId: "123",
      kind: "color",
      color: "#1E4FD8",
    });
  });

  test("a clear frame parses", () => {
    assert.deepEqual(
      parseSetChatBackground({
        type: "set_chat_background",
        conversation_id: "123",
        kind: "clear",
      }),
      { conversationId: "123", kind: "clear" },
    );
  });

  test("malformed frames are null", () => {
    // No conversation id.
    assert.equal(
      parseSetChatBackground({ kind: "image", image_b64: "AAE=" }),
      null,
    );
    // Unknown kind.
    assert.equal(
      parseSetChatBackground({
        conversation_id: "123",
        kind: "gradient",
      }),
      null,
    );
    // Image without bytes.
    assert.equal(
      parseSetChatBackground({
        conversation_id: "123",
        kind: "image",
      }),
      null,
    );
    // Color without a hex.
    assert.equal(
      parseSetChatBackground({
        conversation_id: "123",
        kind: "color",
        color: "blue",
      }),
      null,
    );
    // A non-numeric brightness reads as absent, not a rejection.
    const parsed = parseSetChatBackground({
      conversation_id: "123",
      kind: "image",
      image_b64: "AAE=",
      brightness: "high",
    });
    assert.equal(parsed?.brightness, null);
  });
});

describe("background sync send + receive (round 72)", () => {
  let root;
  let changed;

  beforeEach(async () => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    root = await mkdtemp(join(tmpdir(), "relay-bg-sync-"));
    setFsRoot(root);
    changed = [];
  });

  // The temp dir is removed after each test (the fs stub root is
  // re-set by the next test's beforeEach).
  async function cleanup() {
    await rm(root, { recursive: true, force: true });
  }

  function callbacksWithChanged() {
    const callbacks = makeCallbacks();
    callbacks.onChatBackgroundChanged = (id) => {
      changed.push(id);
    };
    return callbacks;
  }

  test("an image pick sends the frame with base64 + brightness", async () => {
    const engine = await makeLiveEngine(makeCallbacks());
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    await engine.setChatBackground(CONV_ID, {
      kind: "image",
      bytes,
      brightness: 60,
    });
    const calls = linkStub.getSetChatBackgroundCalls();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      conversationId: CONV_ID,
      kind: "image",
      color: null,
      imageB64: b64(bytes),
      brightness: 60,
    });
    await cleanup();
  });

  test("a color pick sends the hex; a clear sends kind=clear", async () => {
    const engine = await makeLiveEngine(makeCallbacks());
    await engine.setChatBackground(CONV_ID, {
      kind: "color",
      color: "#1E4FD8",
    });
    await engine.setChatBackground("456", { kind: "clear" });
    const calls = linkStub.getSetChatBackgroundCalls();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      conversationId: CONV_ID,
      kind: "color",
      color: "#1E4FD8",
      imageB64: null,
      brightness: null,
    });
    assert.deepEqual(calls[1], {
      conversationId: "456",
      kind: "clear",
      color: null,
      imageB64: null,
      brightness: null,
    });
    await cleanup();
  });

  test("a brightness-only change re-reads the local file", async () => {
    const engine = await makeLiveEngine(makeCallbacks());
    const bytes = new Uint8Array([9, 9, 9, 9]);
    await saveChatBackgroundImage(CONV_ID, bytes);
    await engine.setChatBackground(CONV_ID, {
      kind: "image",
      brightness: 42,
    });
    const calls = linkStub.getSetChatBackgroundCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, "image");
    assert.equal(calls[0].imageB64, b64(bytes));
    assert.equal(calls[0].brightness, 42);
    await cleanup();
  });

  test("an offline pick resolves (no throw, no revert)", async () => {
    const engine = await makeLiveEngine(makeCallbacks());
    linkStub.failNextSetChatBackground();
    // The local pick already applied and stays — the send just
    // doesn't leave. No throw, no `onActionReverted`.
    await engine.setChatBackground(CONV_ID, {
      kind: "color",
      color: "#1E4FD8",
    });
    assert.equal(linkStub.getSetChatBackgroundCalls().length, 0);
    await cleanup();
  });

  test("a received image frame writes the file + fires the callback", async () => {
    const engine = await makeLiveEngine(callbacksWithChanged());
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7]);
    await linkStub.emitSyncMessage({
      type: "set_chat_background",
      conversation_id: CONV_ID,
      kind: "image",
      image_b64: b64(bytes),
      brightness: 55,
    });
    const onDisk = await readFile(
      join(root, "chat_backgrounds", `${CONV_ID}.jpg`),
    );
    assert.deepEqual(new Uint8Array(onDisk), bytes);
    assert.deepEqual(changed, [CONV_ID]);
    await cleanup();
  });

  test("a received color / clear frame fires the callback", async () => {
    const engine = await makeLiveEngine(callbacksWithChanged());
    await linkStub.emitSyncMessage({
      type: "set_chat_background",
      conversation_id: CONV_ID,
      kind: "color",
      color: "#1E4FD8",
    });
    await linkStub.emitSyncMessage({
      type: "set_chat_background",
      conversation_id: "456",
      kind: "clear",
    });
    assert.deepEqual(changed, [CONV_ID, "456"]);
    await cleanup();
  });

  test("a malformed received frame is dropped silently", async () => {
    const engine = await makeLiveEngine(callbacksWithChanged());
    await linkStub.emitSyncMessage({
      type: "set_chat_background",
      conversation_id: CONV_ID,
      kind: "image",
      image_b64: "!!!not-base64!!!",
    });
    await linkStub.emitSyncMessage({
      type: "set_chat_background",
      conversation_id: CONV_ID,
      kind: "gradient",
    });
    assert.deepEqual(changed, []);
    await cleanup();
  });
});
