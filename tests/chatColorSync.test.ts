/**
 * node:test for the round-62 per-chat accent sync (`set_chat_color`
 * frame + `chat_color` CONVERSATION field — see SYNC_PROTOCOL.md,
 * "Chat color sync"):
 *
 * - Wire parse: `mapWireConversation` normalizes a valid
 *   `chat_color` to uppercase `#RRGGBB`, reads an absent field as
 *   `undefined` (the desktop leaves its local override alone
 *   then), and reads a present-but-invalid value as null (no
 *   override — the same fail-soft rule as `chatColors.ts`). A
 *   `chat_gradient` (bare preset id) reads as `gradient:<id>`,
 *   wins over `chat_color` when both are present, and an unknown
 *   id reads as null (never a dropped conversation).
 * - Engine send: `setChatColor` invokes `set_chat_color` with the
 *   id + color (null clears), and an invoke failure fires
 *   `onActionReverted` at once (the `setFlag` immediate-revert
 *   rule), so App reverts the optimistic pick. A gradient pick
 *   sends `gradient` (the bare id) with `color` null; an invalid
 *   value sends both null (clear).
 * - Engine receive: a `conversation_updated` carrying `chat_color`
 *   rides the upsert through unchanged, so App applies it — and
 *   a `chat_gradient` rides through as `gradient:<id>`.
 * - Link wrapper: `setChatColor` invokes the `set_chat_color`
 *   command with camelCase keys (`conversationId`, `color`,
 *   `gradient`).
 * - Item 14 (archive marks read): `setFlag("set_archived", true)`
 *   also sends `mark_read`; unarchiving and other flags do not.
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/chatColorSync.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { SyncEngine, mapWireConversation } = await import(
  "../src/lib/sync.ts"
);
const { ContactDirectory } = await import("../src/lib/contacts.ts");
const { setChatColor, renameConversation } = await import(
  "../src/lib/link.ts"
);
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");
const coreStub = await import("./stubs/tauri-api-core.mjs");

const HUB_ID = "hub-1";
const CONV_ID = "conv-1";
const directory = new ContactDirectory();

function makeCallbacks(captured) {
  const noop = () => {};
  return {
    onSyncUi: noop,
    onConversations: noop,
    onMessages: noop,
    onThreadMessages: noop,
    onConversationUpsert: (conv) => captured.upserts.push(conv),
    onConversationDeleted: noop,
    onConversationCreated: noop,
    onConversationCreateFailed: noop,
    onMessageNew: noop,
    onMessageUpdated: noop,
    onConversationRead: (id) => captured.reads.push(id),
    onOptimisticMessage: noop,
    onSendReconciled: noop,
    onSendFailed: noop,
    onActionReverted: (info) => captured.reverts.push(info),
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

function wireConversation(overrides) {
  return {
    id: CONV_ID,
    addresses: ["+15551234567"],
    title: "Marie",
    message_count: 0,
    last_message_preview: "Hello",
    last_message_at: 1_700_000_000_000,
    unread: 0,
    archived: false,
    pinned: false,
    muted: false,
    blocked: false,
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

describe("round 62 — per-chat accent sync", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
  });

  test("mapWireConversation normalizes a valid chat_color", () => {
    const conv = mapWireConversation(
      wireConversation({ chat_color: "#c2185b" }),
      directory,
    );
    assert.equal(conv.chatColor, "#C2185B");
  });

  test("mapWireConversation reads an absent chat_color as undefined", () => {
    const wire = wireConversation({});
    delete wire.chat_color;
    const conv = mapWireConversation(wire, directory);
    assert.equal(conv.chatColor, undefined);
  });

  test("mapWireConversation reads a null chat_color as null (clear)", () => {
    const conv = mapWireConversation(
      wireConversation({ chat_color: null }),
      directory,
    );
    assert.equal(conv.chatColor, null);
  });

  test("mapWireConversation reads an invalid chat_color as null", () => {
    const conv = mapWireConversation(
      wireConversation({ chat_color: "not-a-color" }),
      directory,
    );
    assert.equal(conv.chatColor, null);
  });

  test("mapWireConversation reads a chat_gradient as gradient:<id>", () => {
    const conv = mapWireConversation(
      wireConversation({ chat_color: null, chat_gradient: "olive" }),
      directory,
    );
    assert.equal(conv.chatColor, "gradient:olive");
  });

  test("mapWireConversation reads an unknown chat_gradient id as null", () => {
    const conv = mapWireConversation(
      wireConversation({ chat_color: null, chat_gradient: "nope" }),
      directory,
    );
    assert.equal(conv.chatColor, null);
  });

  test("mapWireConversation prefers chat_gradient over chat_color", () => {
    const conv = mapWireConversation(
      wireConversation({ chat_color: "#1E4FD8", chat_gradient: "blue" }),
      directory,
    );
    assert.equal(conv.chatColor, "gradient:blue");
  });

  test("a missing chat_gradient falls through to chat_color", () => {
    const wire = wireConversation({ chat_color: null });
    delete wire.chat_gradient;
    const conv = mapWireConversation(wire, directory);
    assert.equal(conv.chatColor, null);
  });

  test("setChatColor sends set_chat_color with the id and color", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    await engine.setChatColor(CONV_ID, "#C2185B");
    assert.deepEqual(linkStub.getSetChatColorCalls(), [
      { conversationId: CONV_ID, color: "#C2185B", gradient: null },
    ]);
    assert.deepEqual(captured.reverts, []);
  });

  test("setChatColor sends a null color to clear", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    await engine.setChatColor(CONV_ID, null);
    assert.deepEqual(linkStub.getSetChatColorCalls(), [
      { conversationId: CONV_ID, color: null, gradient: null },
    ]);
  });

  test("setChatColor sends a gradient with color null", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    await engine.setChatColor(CONV_ID, "gradient:olive");
    assert.deepEqual(linkStub.getSetChatColorCalls(), [
      { conversationId: CONV_ID, color: null, gradient: "olive" },
    ]);
    assert.deepEqual(captured.reverts, []);
  });

  test("setChatColor sends an invalid value as a clear", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    await engine.setChatColor(CONV_ID, "gradient:nope");
    assert.deepEqual(linkStub.getSetChatColorCalls(), [
      { conversationId: CONV_ID, color: null, gradient: null },
    ]);
    assert.deepEqual(captured.reverts, []);
  });

  test("setChatColor failure reverts at once", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    linkStub.failNextSetChatColor();
    await engine.setChatColor(CONV_ID, "#C2185B");
    assert.equal(captured.reverts.length, 1);
    assert.equal(captured.reverts[0].action, "set_chat_color");
    assert.equal(captured.reverts[0].conversationId, CONV_ID);
    assert.equal(captured.reverts[0].code, "not_connected");
  });

  test("conversation_updated carries chat_color through the upsert", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation({ chat_color: "#6D4AFF" }),
    });
    assert.equal(captured.upserts.length, 1);
    assert.equal(captured.upserts[0].chatColor, "#6D4AFF");
    engine.dispose();
  });

  test("conversation_updated carries chat_gradient through the upsert", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation({
        chat_color: null,
        chat_gradient: "violet",
      }),
    });
    assert.equal(captured.upserts.length, 1);
    assert.equal(captured.upserts[0].chatColor, "gradient:violet");
    engine.dispose();
  });

  test("link setChatColor invokes set_chat_color with camelCase keys", async () => {
    installFakeBridge();
    try {
      await assert.rejects(setChatColor(CONV_ID, "#C2185B", null));
      assert.deepEqual(coreStub.getInvokeCalls(), [
        {
          cmd: "set_chat_color",
          args: {
            conversationId: CONV_ID,
            color: "#C2185B",
            gradient: null,
          },
        },
      ]);
    } finally {
      removeFakeBridge();
    }
  });

  test("link setChatColor invokes a gradient with color null", async () => {
    installFakeBridge();
    try {
      await assert.rejects(setChatColor(CONV_ID, null, "olive"));
      assert.deepEqual(coreStub.getInvokeCalls(), [
        {
          cmd: "set_chat_color",
          args: { conversationId: CONV_ID, color: null, gradient: "olive" },
        },
      ]);
    } finally {
      removeFakeBridge();
    }
  });

  test("setFlag archive sends mark_read; unarchive and pin do not", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    await engine.setFlag("set_archived", CONV_ID, true);
    await engine.setFlag("set_archived", CONV_ID, false);
    await engine.setFlag("set_pin", CONV_ID, true);
    assert.deepEqual(linkStub.getConversationActionCalls(), [
      { action: "set_archived", conversationId: CONV_ID, value: true },
      { action: "set_archived", conversationId: CONV_ID, value: false },
      { action: "set_pin", conversationId: CONV_ID, value: true },
    ]);
    // Only the archive (not the unarchive, not the pin) also
    // marks the conversation read.
    assert.deepEqual(linkStub.getMarkReadCalls(), [
      { conversationId: CONV_ID },
    ]);
  });
});

describe("round 71 — group rename sync", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
  });

  test("renameConversation sends rename_conversation with the id and name", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    const result = await engine.renameConversation(CONV_ID, "Family");
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(linkStub.getRenameConversationCalls(), [
      { conversationId: CONV_ID, name: "Family" },
    ]);
    assert.deepEqual(captured.reverts, []);
  });

  test("renameConversation trims the name", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    await engine.renameConversation(CONV_ID, "  Family  ");
    assert.deepEqual(linkStub.getRenameConversationCalls(), [
      { conversationId: CONV_ID, name: "Family" },
    ]);
  });

  test("renameConversation refuses a blank name without sending", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    const result = await engine.renameConversation(CONV_ID, "   ");
    assert.deepEqual(result, {
      ok: false,
      message: "Give the group a name first.",
    });
    assert.deepEqual(linkStub.getRenameConversationCalls(), []);
    assert.deepEqual(captured.reverts, []);
  });

  test("renameConversation failure reports at once (not_connected)", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    linkStub.failNextRenameConversation();
    const result = await engine.renameConversation(CONV_ID, "Family");
    assert.equal(result.ok, false);
    assert.equal(captured.reverts.length, 1);
    assert.equal(captured.reverts[0].action, "rename_conversation");
    assert.equal(captured.reverts[0].conversationId, CONV_ID);
    assert.equal(captured.reverts[0].code, "not_connected");
  });

  test("a conversation_updated carrying custom_name rides the upsert through", async () => {
    const captured = { upserts: [], reads: [], reverts: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation({ custom_name: "Family" }),
    });
    assert.equal(captured.upserts.length, 1);
    assert.equal(captured.upserts[0].customName, "Family");
    engine.dispose();
  });

  test("link renameConversation invokes rename_conversation with camelCase keys", async () => {
    installFakeBridge();
    try {
      await assert.rejects(renameConversation(CONV_ID, "Family"));
      assert.deepEqual(coreStub.getInvokeCalls(), [
        {
          cmd: "rename_conversation",
          args: { conversationId: CONV_ID, name: "Family" },
        },
      ]);
    } finally {
      removeFakeBridge();
    }
  });
});
