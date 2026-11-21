/**
 * node:test for the scheduled-message clear paths in `src/lib/sync.ts`:
 * a fired schedule must clear its Scheduled-view record whether the
 * fired message arrives as a live `message_new` push, as a sync
 * `messages_batch` (fired while the desktop was away), or — after a
 * restart, when the in-memory maps are empty — via `restoreSchedules`
 * reaping the already-cached fired message. The engine runs against
 * in-memory `./db` / `./link` stubs (see `tests/sync-reconnect-hooks.mjs`,
 * registered below — the shared hook file is untouched). Run with plain
 * node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncSchedules.test.ts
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
const CONVERSATION_ID = "conv-1";
const BODY = "Pack the boxes to put in the car!";

function makeCallbacks(firedKeys) {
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
    onScheduleFired: (key) => firedKeys.push(key),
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

/** The wire shape of a fired scheduled message. */
function firedWireMessage(key, date) {
  return {
    id: "9001",
    conversation_id: CONVERSATION_ID,
    direction: "outgoing",
    body: BODY,
    date,
    client_message_id: key,
  };
}

describe("scheduled-message clearing", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a fired message arriving in a sync batch clears the schedule", async () => {
    const firedKeys = [];
    const engine = new SyncEngine(makeCallbacks(firedKeys));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    const scheduled = await engine.scheduleMessage(
      CONVERSATION_ID,
      BODY,
      Date.now() + 3_600_000,
    );
    assert.equal(scheduled.ok, true);
    const key = scheduled.key;

    // The schedule fires while the desktop is away: the fired
    // message arrives in a sync batch, not a live push.
    await linkStub.emitSyncMessage({
      type: "messages_batch",
      conversation_id: CONVERSATION_ID,
      has_more: false,
      messages: [firedWireMessage(key, Date.now())],
    });

    assert.deepEqual(firedKeys, [key]);
    engine.dispose();
  });

  test("restore reaps a past-due schedule whose fired message is cached", async () => {
    const firedKeys = [];
    const engine = new SyncEngine(makeCallbacks(firedKeys));
    const sendAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
    // The phone sent it a minute after the send time; the desktop
    // synced it before the restart, so it sits in the cache.
    dbStub.setStoredMessages([
      {
        id: "9001",
        conversationId: CONVERSATION_ID,
        body: BODY,
        isOutgoing: true,
        timestamp: sendAt + 60_000,
      },
    ]);

    await engine.restoreSchedules([
      {
        id: "sched-1",
        conversationId: CONVERSATION_ID,
        title: "WI",
        body: BODY,
        sendAt,
        clientMessageId: "key-1",
        messageId: "77",
      },
    ]);

    assert.deepEqual(firedKeys, ["key-1"]);
    engine.dispose();
  });

  test("restore repopulates the maps so a later live push clears the schedule", async () => {
    const firedKeys = [];
    const engine = new SyncEngine(makeCallbacks(firedKeys));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    // Future send time: no reap — the schedule is still waiting.
    const sendAt = Date.now() + 3_600_000;
    await engine.restoreSchedules([
      {
        id: "sched-1",
        conversationId: CONVERSATION_ID,
        title: "WI",
        body: BODY,
        sendAt,
        clientMessageId: "key-2",
      },
    ]);
    assert.deepEqual(firedKeys, []);

    // The schedule fires; the live push carries the key.
    await linkStub.emitSyncMessage({
      type: "message_new",
      message: firedWireMessage("key-2", sendAt),
    });

    assert.deepEqual(firedKeys, ["key-2"]);
    engine.dispose();
  });

  test("restore leaves a past-due schedule with no cached fired message alone", async () => {
    const firedKeys = [];
    const engine = new SyncEngine(makeCallbacks(firedKeys));
    const sendAt = Date.now() - 60_000;
    // No matching message in the cache (the phone has not sent yet,
    // or the desktop has not synced it): the record stays, and the
    // batch check covers it when the fired message arrives.
    await engine.restoreSchedules([
      {
        id: "sched-1",
        conversationId: CONVERSATION_ID,
        title: "WI",
        body: BODY,
        sendAt,
        clientMessageId: "key-3",
        messageId: "77",
      },
      // A legacy local-only record has no client key: nothing to
      // restore, and it must not crash the restore.
      {
        id: "sched-legacy",
        conversationId: CONVERSATION_ID,
        title: "WI",
        body: BODY,
        sendAt,
      },
    ]);

    assert.deepEqual(firedKeys, []);
    engine.dispose();
  });

  test("restore does not reap a message outside the 24h window", async () => {
    const firedKeys = [];
    const engine = new SyncEngine(makeCallbacks(firedKeys));
    const sendAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
    // The same body was sent to the same conversation, but two days
    // after the send time — outside the reap window, so it is a
    // different message, not the fired schedule.
    dbStub.setStoredMessages([
      {
        id: "9001",
        conversationId: CONVERSATION_ID,
        body: BODY,
        isOutgoing: true,
        timestamp: sendAt + 2 * 24 * 60 * 60 * 1000,
      },
    ]);

    await engine.restoreSchedules([
      {
        id: "sched-1",
        conversationId: CONVERSATION_ID,
        title: "WI",
        body: BODY,
        sendAt,
        clientMessageId: "key-4",
        messageId: "77",
      },
    ]);

    assert.deepEqual(firedKeys, []);
    engine.dispose();
  });
});
