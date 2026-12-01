/**
 * node:test for round 71, item 19 — the phone → desktop scheduled
 * listing — and round 72, item 1 — the live scheduled updates:
 *
 * - `parseScheduledMessagesSnapshot` (`src/lib/sync.ts`): the phone's
 *   full pending set. Malformed entries are dropped (missing row id
 *   or conversation id, non-string body, bad send time, non-pending
 *   state); a payload with no `entries` array is not a snapshot and
 *   yields null; a valid empty snapshot yields [].
 * - `SyncEngine.onPhoneSchedulesSnapshot`: a snapshot frame replaces
 *   the desktop's view of phone-originated schedules wholesale (a
 *   second snapshot with fewer entries replaces the first); a
 *   malformed frame is dropped silently.
 * - `parseScheduledMessageNew` (round 72, item 1): one live entry,
 *   the same shape flat — a valid entry parses, a malformed one
 *   yields null, never a throw.
 * - `SyncEngine.onPhoneScheduleNew` (round 72, item 1): a
 *   `scheduled_message_new` frame fires the entry (the app upserts
 *   it by row id); a malformed frame is dropped silently.
 * - `SyncEngine.onPhoneScheduleCancelledLive` (round 72, item 1): a
 *   `scheduled_message_cancelled` frame fires the row id — whether
 *   this desktop asked for the cancel or another device did; a blank
 *   row id is dropped silently.
 * - `SyncEngine.cancelScheduleById`: the `cancel_scheduled_by_id`
 *   frame goes out once per row id; an invoke failure refuses at
 *   once; a blank row id refuses without sending.
 * - `schedule_cancelled` carrying `message_id` (no client key)
 *   clears the phone-originated record — whether this desktop asked
 *   for the cancel or another device did. The key-carrying ack keeps
 *   its existing path (a desktop-created schedule).
 * - `message_failed` answering a by-id cancel surfaces the failure
 *   (and only for a row id this desktop actually tried to cancel).
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncScheduledMessages.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { SyncEngine, parseScheduledMessagesSnapshot, parseScheduledMessageNew } =
  await import("../src/lib/sync.ts");
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

const HUB_ID = "hub-1";
const CONVERSATION_ID = "123";
const OTHER_CONVERSATION_ID = "456";
const BODY = "Happy birthday!";
const SEND_AT = 1_800_000_000_000;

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
    onTypingChanged: noop,
    onPresenceChanged: noop,
    onOptimisticMessage: noop,
    onSendReconciled: noop,
    onSendFailed: noop,
    onActionReverted: noop,
    onCategoryMutes: noop,
    onScheduleConfirmed: noop,
    onScheduleFailed: noop,
    onScheduleFired: noop,
    onScheduleCancelled: (key) => captured.cancelledKeys.push(key),
    onScheduleCancelFailed: noop,
    onPhoneSchedules: (entries) => captured.phoneSchedules.push(entries),
    onPhoneScheduleNew: (entry) => captured.phoneNew.push(entry),
    onPhoneScheduleCancelled: (messageId) =>
      captured.phoneCancelled.push(messageId),
    onPhoneScheduleCancelFailed: (messageId, code, message) =>
      captured.phoneCancelFailed.push({ messageId, code, message }),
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

function snapshotFrame(entries) {
  return { type: "scheduled_messages", entries };
}

describe("parseScheduledMessagesSnapshot", () => {
  test("a valid entries array parses, title carried through", () => {
    const parsed = parseScheduledMessagesSnapshot({
      entries: [
        {
          message_id: "4242",
          conversation_id: CONVERSATION_ID,
          body: BODY,
          send_at: SEND_AT,
          state: "pending",
          title: "Michelle",
        },
        {
          message_id: "4243",
          conversation_id: OTHER_CONVERSATION_ID,
          body: "Second",
          send_at: SEND_AT + 1_000,
        },
      ],
    });
    assert.deepEqual(parsed, [
      {
        messageId: "4242",
        conversationId: CONVERSATION_ID,
        body: BODY,
        sendAt: SEND_AT,
        title: "Michelle",
      },
      {
        messageId: "4243",
        conversationId: OTHER_CONVERSATION_ID,
        body: "Second",
        sendAt: SEND_AT + 1_000,
      },
    ]);
  });

  test("malformed entries are dropped, the rest survive", () => {
    const parsed = parseScheduledMessagesSnapshot({
      entries: [
        { conversation_id: CONVERSATION_ID, body: BODY, send_at: SEND_AT },
        { message_id: "1", body: BODY, send_at: SEND_AT },
        { message_id: "2", conversation_id: CONVERSATION_ID, send_at: SEND_AT },
        {
          message_id: "3",
          conversation_id: CONVERSATION_ID,
          body: BODY,
          send_at: 0,
        },
        {
          message_id: "4",
          conversation_id: CONVERSATION_ID,
          body: BODY,
          send_at: SEND_AT,
          state: "fired",
        },
        {
          message_id: "5",
          conversation_id: CONVERSATION_ID,
          body: BODY,
          send_at: SEND_AT,
          state: "pending",
        },
      ],
    });
    assert.deepEqual(parsed, [
      {
        messageId: "5",
        conversationId: CONVERSATION_ID,
        body: BODY,
        sendAt: SEND_AT,
      },
    ]);
  });

  test("a duplicate row id keeps the last entry", () => {
    const parsed = parseScheduledMessagesSnapshot({
      entries: [
        {
          message_id: "4242",
          conversation_id: CONVERSATION_ID,
          body: "old",
          send_at: SEND_AT,
        },
        {
          message_id: "4242",
          conversation_id: CONVERSATION_ID,
          body: "new",
          send_at: SEND_AT + 1_000,
        },
      ],
    });
    assert.deepEqual(parsed, [
      {
        messageId: "4242",
        conversationId: CONVERSATION_ID,
        body: "new",
        sendAt: SEND_AT + 1_000,
      },
    ]);
  });

  test("a valid empty snapshot yields an empty array", () => {
    assert.deepEqual(parseScheduledMessagesSnapshot({ entries: [] }), []);
  });

  test("no entries array is not a snapshot", () => {
    assert.equal(parseScheduledMessagesSnapshot({}), null);
    assert.equal(parseScheduledMessagesSnapshot({ entries: "nope" }), null);
    assert.equal(parseScheduledMessagesSnapshot({ entries: null }), null);
  });

  test("a non-record entry is skipped, never a throw", () => {
    assert.deepEqual(
      parseScheduledMessagesSnapshot({ entries: ["nope", null, 42] }),
      [],
    );
  });
});

describe("parseScheduledMessageNew (round 72, item 1)", () => {
  const valid = {
    message_id: "4242",
    conversation_id: CONVERSATION_ID,
    body: BODY,
    send_at: SEND_AT,
    state: "pending",
    title: "Mom",
  };

  test("a valid live entry parses, title carried through", () => {
    assert.deepEqual(parseScheduledMessageNew(valid), {
      messageId: "4242",
      conversationId: CONVERSATION_ID,
      body: BODY,
      sendAt: SEND_AT,
      title: "Mom",
    });
  });

  test("state and title are optional; a blank title is dropped", () => {
    const { state, title, ...rest } = valid;
    assert.deepEqual(parseScheduledMessageNew(rest), {
      messageId: "4242",
      conversationId: CONVERSATION_ID,
      body: BODY,
      sendAt: SEND_AT,
    });
    assert.deepEqual(parseScheduledMessageNew({ ...rest, title: "" }), {
      messageId: "4242",
      conversationId: CONVERSATION_ID,
      body: BODY,
      sendAt: SEND_AT,
    });
  });

  test("malformed entries yield null, never a throw", () => {
    assert.equal(parseScheduledMessageNew({ ...valid, message_id: "" }), null);
    assert.equal(
      parseScheduledMessageNew({ ...valid, conversation_id: "" }),
      null,
    );
    assert.equal(parseScheduledMessageNew({ ...valid, body: 42 }), null);
    assert.equal(parseScheduledMessageNew({ ...valid, send_at: 0 }), null);
    assert.equal(
      parseScheduledMessageNew({ ...valid, send_at: Number.NaN }),
      null,
    );
    assert.equal(
      parseScheduledMessageNew({ ...valid, state: "fired" }),
      null,
    );
    assert.equal(parseScheduledMessageNew({}), null);
  });
});

describe("scheduled-messages snapshot + by-id cancel", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a snapshot frame replaces the phone-originated view wholesale", async () => {
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage(
      snapshotFrame([
        {
          message_id: "4242",
          conversation_id: CONVERSATION_ID,
          body: BODY,
          send_at: SEND_AT,
          state: "pending",
        },
        {
          message_id: "4243",
          conversation_id: OTHER_CONVERSATION_ID,
          body: "Second",
          send_at: SEND_AT + 1_000,
        },
      ]),
    );
    assert.equal(captured.phoneSchedules.length, 1);
    assert.deepEqual(
      captured.phoneSchedules[0].map((e) => e.messageId),
      ["4242", "4243"],
    );

    // A second snapshot with fewer entries replaces the first —
    // the dropped entry is gone, not merged.
    await linkStub.emitSyncMessage(
      snapshotFrame([
        {
          message_id: "4243",
          conversation_id: OTHER_CONVERSATION_ID,
          body: "Second",
          send_at: SEND_AT + 1_000,
        },
      ]),
    );
    assert.equal(captured.phoneSchedules.length, 2);
    assert.deepEqual(
      captured.phoneSchedules[1].map((e) => e.messageId),
      ["4243"],
    );
    engine.dispose();
  });

  test("a malformed snapshot is dropped silently, an empty one clears", async () => {
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({ type: "scheduled_messages" });
    assert.deepEqual(captured.phoneSchedules, []);

    await linkStub.emitSyncMessage(snapshotFrame([]));
    assert.deepEqual(captured.phoneSchedules, [[]]);
    engine.dispose();
  });

  test("cancelScheduleById sends the frame once per row id", async () => {
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    const result = await engine.cancelScheduleById("4242");
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(linkStub.getCancelScheduledByIdCalls(), [
      { messageId: "4242" },
    ]);
    engine.dispose();
  });

  test("cancelScheduleById refuses a blank row id and an invoke failure", async () => {
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    const blank = await engine.cancelScheduleById("");
    assert.equal(blank.ok, false);
    assert.deepEqual(linkStub.getCancelScheduledByIdCalls(), []);

    linkStub.failNextCancelScheduledById();
    const failed = await engine.cancelScheduleById("4242");
    assert.equal(failed.ok, false);
    assert.deepEqual(linkStub.getCancelScheduledByIdCalls(), []);
    engine.dispose();
  });

  test("a schedule_cancelled ack by row id clears the record", async () => {
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await engine.cancelScheduleById("4242");
    await linkStub.emitSyncMessage({
      type: "schedule_cancelled",
      message_id: "4242",
    });
    assert.deepEqual(captured.phoneCancelled, ["4242"]);
    assert.deepEqual(captured.cancelledKeys, []);
    engine.dispose();
  });

  test("a schedule_cancelled ack by row id clears even without a pending cancel", async () => {
    // Another linked device cancelled it — the schedule is gone
    // either way, so the record clears without this desktop having
    // asked.
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "schedule_cancelled",
      message_id: "4242",
    });
    assert.deepEqual(captured.phoneCancelled, ["4242"]);
    engine.dispose();
  });

  test("a schedule_cancelled ack by client key keeps its existing path", async () => {
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    const scheduled = await engine.scheduleMessage(
      CONVERSATION_ID,
      BODY,
      SEND_AT,
    );
    assert.equal(scheduled.ok, true);
    const key = scheduled.key;
    const cancelled = await engine.cancelSchedule(key);
    assert.deepEqual(cancelled, { ok: true });
    await linkStub.emitSyncMessage({
      type: "schedule_cancelled",
      client_message_id: key,
    });
    assert.deepEqual(captured.cancelledKeys, [key]);
    assert.deepEqual(captured.phoneCancelled, []);
    engine.dispose();
  });

  test("a message_failed answering a by-id cancel surfaces the failure", async () => {
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await engine.cancelScheduleById("4242");
    await linkStub.emitSyncMessage({
      type: "message_failed",
      message_id: "4242",
      code: "internal",
      message: "The phone couldn't cancel it.",
    });
    assert.deepEqual(captured.phoneCancelFailed, [
      {
        messageId: "4242",
        code: "internal",
        message: "The phone couldn't cancel it.",
      },
    ]);
    engine.dispose();
  });

  test("a message_failed for a row id never cancelled is silent", async () => {
    const captured = {
      phoneSchedules: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "message_failed",
      message_id: "9999",
      code: "internal",
      message: "Some other device's failure.",
    });
    assert.deepEqual(captured.phoneCancelFailed, []);
    engine.dispose();
  });
});

describe("live scheduled updates (round 72, item 1)", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a scheduled_message_new frame fires the entry", async () => {
    const captured = {
      phoneSchedules: [],
      phoneNew: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "scheduled_message_new",
      message_id: "4242",
      conversation_id: CONVERSATION_ID,
      body: BODY,
      send_at: SEND_AT,
      state: "pending",
      title: "Mom",
    });
    assert.deepEqual(captured.phoneNew, [
      {
        messageId: "4242",
        conversationId: CONVERSATION_ID,
        body: BODY,
        sendAt: SEND_AT,
        title: "Mom",
      },
    ]);
    // A re-sent frame for the same row id fires again — the app
    // upserts it by id, so it replaces, never duplicates.
    await linkStub.emitSyncMessage({
      type: "scheduled_message_new",
      message_id: "4242",
      conversation_id: CONVERSATION_ID,
      body: "Edited body",
      send_at: SEND_AT + 60_000,
    });
    assert.equal(captured.phoneNew.length, 2);
    assert.equal(captured.phoneNew[1].body, "Edited body");
    engine.dispose();
  });

  test("a malformed scheduled_message_new frame is dropped silently", async () => {
    const captured = {
      phoneSchedules: [],
      phoneNew: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "scheduled_message_new",
      message_id: "",
      conversation_id: CONVERSATION_ID,
      body: BODY,
      send_at: SEND_AT,
    });
    await linkStub.emitSyncMessage({
      type: "scheduled_message_new",
      message_id: "4242",
      conversation_id: CONVERSATION_ID,
      body: BODY,
      send_at: 0,
    });
    assert.deepEqual(captured.phoneNew, []);
    engine.dispose();
  });

  test("a scheduled_message_cancelled frame fires the row id", async () => {
    const captured = {
      phoneSchedules: [],
      phoneNew: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    // No pending cancel for this row id — a live cancel from the
    // phone (or another device) still clears the record.
    await linkStub.emitSyncMessage({
      type: "scheduled_message_cancelled",
      message_id: "4242",
    });
    assert.deepEqual(captured.phoneCancelled, ["4242"]);
    engine.dispose();
  });

  test("a scheduled_message_cancelled with a blank row id is silent", async () => {
    const captured = {
      phoneSchedules: [],
      phoneNew: [],
      phoneCancelled: [],
      phoneCancelFailed: [],
      cancelledKeys: [],
    };
    const engine = new SyncEngine(makeCallbacks(captured));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "scheduled_message_cancelled",
      message_id: "",
    });
    await linkStub.emitSyncMessage({ type: "scheduled_message_cancelled" });
    assert.deepEqual(captured.phoneCancelled, []);
    engine.dispose();
  });
});
