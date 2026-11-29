/**
 * node:test for the round-62 read/unarchive receive path in
 * `src/lib/sync.ts`:
 *
 * - Item 2: the phone's read signal is the `conversation_updated`
 *   frame carrying `unread: 0` (no new frame type — see
 *   SYNC_PROTOCOL.md). The engine must fire `onConversationRead`
 *   for it (App clears the row badge, the sidebar tally, the
 *   app-icon badge via the unread total, and dismisses the shown
 *   popups), and must NOT fire it for an unread > 0 update.
 * - Item 1: the phone clears `archived` when a new message lands
 *   in an archived conversation; the desktop follows the
 *   `conversation_updated` push, so the upsert must carry the
 *   phone's `archived` flag through unchanged.
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncReadDismiss.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { SyncEngine } = await import("../src/lib/sync.ts");
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

const HUB_ID = "hub-1";
const CONV_ID = "conv-1";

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

function wireConversation(overrides) {
  return {
    id: CONV_ID,
    addresses: ["+15551234567"],
    title: "Marie",
    message_count: 0,
    last_message_preview: "Hello",
    last_message_at: 1_700_000_000_000,
    unread: 2,
    archived: false,
    pinned: false,
    muted: false,
    blocked: false,
    ...overrides,
  };
}

describe("round 62 — read + unarchive receive path", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("unread:0 fires onConversationRead and upserts unread 0", async () => {
    const captured = { upserts: [], reads: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation({ unread: 0 }),
    });

    assert.deepEqual(captured.reads, [CONV_ID]);
    assert.equal(captured.upserts.length, 1);
    assert.equal(captured.upserts[0].id, CONV_ID);
    assert.equal(captured.upserts[0].unread, 0);
    engine.dispose();
  });

  test("unread > 0 does not fire onConversationRead", async () => {
    const captured = { upserts: [], reads: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation({ unread: 2 }),
    });

    assert.deepEqual(captured.reads, []);
    assert.equal(captured.upserts[0].unread, 2);
    engine.dispose();
  });

  test("archived:false rides the upsert through (phone unarchived on new message)", async () => {
    const captured = { upserts: [], reads: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation({ unread: 0, archived: false }),
    });

    assert.equal(captured.upserts[0].archived, false);
    engine.dispose();
  });

  test("archived:true rides the upsert through (phone archived it)", async () => {
    const captured = { upserts: [], reads: [] };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation({ unread: 0, archived: true }),
    });

    assert.equal(captured.upserts[0].archived, true);
    engine.dispose();
  });
});
