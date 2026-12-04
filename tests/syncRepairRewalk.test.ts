/**
 * node:test for the round-50 repair re-walk in `src/lib/sync.ts`:
 * when the phone's group-import repair re-files a poisoned 1:1 into
 * its proper group conversation (the MERGE case), the victim 1:1's
 * messages are reparented to the survivor under their OLD ids — below
 * the desktop's per-conversation watermark, so no live push or delta
 * ever carries them and gap-fill skips the complete survivor. The
 * desktop detects the gap by count (the wire `message_count` counts
 * exactly what the cache holds, so wire > cached on a complete
 * thread means missing messages) and re-walks the survivor from "0".
 *
 * Two halves: the `sync_complete` scan (a delta reconnect) and the
 * debounced live re-check (`conversation_updated` must not fire at
 * once — an ordinary new message bumps the wire count BEFORE its
 * `message_new` lands). The engine runs against in-memory `./db` /
 * `./link` stubs (see `tests/sync-reconnect-hooks.mjs`, registered
 * below — the shared hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncRepairRewalk.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { SyncEngine, REPAIR_RECHECK_DELAY_MS } = await import(
  "../src/lib/sync.ts"
);
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

const HUB_ID = "hub-1";
const GROUP_ID = "conv-group";
const VICTIM_ID = "conv-victim";
const PARTNER = "+15551234567";
const HUSBAND = "+15557654321";
const THIRD = "+15559876543";
const GROUP_ADDRESSES = [PARTNER, HUSBAND, THIRD];

function makeCallbacks(uiStates) {
  const noop = () => {};
  return {
    onSyncUi: (state) => uiStates.push(state),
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

/** A known hub that can delta-resume (cursor "5"). */
function seedKnownHub() {
  dbStub.setStoredSyncState({
    hubId: HUB_ID,
    mode: "full",
    globalLastMessageId: "5",
    initialSyncDone: true,
    lastSyncAt: null,
  });
}

/**
 * The poisoned state, as the cache holds it before the repair: a
 * complete survivor group with 5 messages, and a complete victim
 * 1:1 with 2 messages that belong to the group.
 */
function seedRepairScene() {
  dbStub.setStoredConversations([
    {
      id: GROUP_ID,
      title: "Group",
      isGroup: true,
      participants: GROUP_ADDRESSES,
      isContact: false,
      lastMessage: "",
      lastMessageAt: 0,
      unread: 0,
      addresses: GROUP_ADDRESSES,
      messageCount: 5,
      historyComplete: true,
      minSyncedId: "1",
    },
    {
      id: VICTIM_ID,
      title: PARTNER,
      isGroup: false,
      participants: [PARTNER],
      phoneNumber: PARTNER,
      isContact: false,
      lastMessage: "",
      lastMessageAt: 0,
      unread: 0,
      addresses: [PARTNER],
      messageCount: 2,
      historyComplete: true,
      minSyncedId: "6",
    },
  ]);
  dbStub.setStoredMessages([
    { id: "1", conversationId: GROUP_ID, body: "one", timestamp: 1000 },
    { id: "2", conversationId: GROUP_ID, body: "two", timestamp: 2000 },
    { id: "3", conversationId: GROUP_ID, body: "three", timestamp: 3000 },
    { id: "4", conversationId: GROUP_ID, body: "four", timestamp: 4000 },
    { id: "5", conversationId: GROUP_ID, body: "five", timestamp: 5000 },
    { id: "6", conversationId: VICTIM_ID, body: "misfiled one", timestamp: 6000 },
    { id: "7", conversationId: VICTIM_ID, body: "misfiled two", timestamp: 7000 },
  ]);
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

function wireConversation(id, addresses, messageCount) {
  return {
    id,
    addresses,
    message_count: messageCount,
    last_message_preview: "",
    last_message_at: 0,
    unread: 0,
  };
}

function wireMessage(id, conversationId, body, date, address) {
  return {
    id,
    conversation_id: conversationId,
    direction: "incoming",
    body,
    date,
    status: "received",
    address,
    type: "sms",
    read: false,
    starred: false,
  };
}

/** The two reparented messages, as the re-walk page carries them. */
function rewalkBatch() {
  return {
    type: "messages_batch",
    conversation_id: GROUP_ID,
    has_more: false,
    messages: [
      wireMessage("6", GROUP_ID, "misfiled one", 6000, PARTNER),
      wireMessage("7", GROUP_ID, "misfiled two", 7000, PARTNER),
    ],
  };
}

/** Wait out the live re-check debounce, with a margin for timer slop. */
async function waitPastDebounce() {
  await new Promise((resolve) =>
    setTimeout(resolve, REPAIR_RECHECK_DELAY_MS + 1000),
  );
}

describe("repair re-walk", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("the debounce is four seconds", () => {
    assert.equal(REPAIR_RECHECK_DELAY_MS, 4000);
  });

  test("a delta reconnect re-walks a repaired survivor group", async () => {
    seedKnownHub();
    seedRepairScene();
    const engine = new SyncEngine(makeCallbacks([]));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    // Steady state: the counts agree, so the first run walks nothing.
    assert.deepEqual(linkStub.getRequestMessagesCalls(), []);

    // The phone leaves and comes back; the repair happened while away.
    await engine.handleConnection({ state: "disconnected" });
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    const syncCalls = linkStub.getStartSyncCalls();
    assert.equal(syncCalls.length, 2);
    assert.deepEqual(syncCalls[1], { mode: "full", sinceMessageId: "5" });

    await linkStub.emitSyncMessage({
      type: "sync_started",
      mode: "full",
      total_messages: 0,
      hub_is_default_sms: true,
    });
    // The snapshot: the victim is gone, and the survivor carries 7
    // messages (5 of its own + 2 reparented) with corrected addresses.
    await linkStub.emitSyncMessage({
      type: "conversations",
      has_more: false,
      conversations: [
        wireConversation(GROUP_ID, GROUP_ADDRESSES, 7),
      ],
    });
    // The prune already dropped the victim row + its messages.
    assert.equal(await dbStub.getConversation(VICTIM_ID), null);
    assert.equal(await dbStub.countMessages(VICTIM_ID), 0);

    await linkStub.emitSyncMessage({ type: "sync_complete" });

    // The scan found 7 > 5 on the complete survivor and reset its
    // frontier: gap-fill re-walks from "0", not from the old min —
    // the reparented ids interleave anywhere in the id range.
    assert.deepEqual(linkStub.getRequestMessagesCalls(), [
      { conversationId: GROUP_ID, beforeId: "0", limit: 200 },
    ]);

    // The re-walk page carries the reparented messages under the
    // survivor id (their OLD ids — below the old frontier).
    await linkStub.emitSyncMessage(rewalkBatch());

    const all = await dbStub.listAllMessages();
    assert.deepEqual(
      (all[GROUP_ID] ?? []).map((m) => m.id),
      ["1", "2", "3", "4", "5", "6", "7"],
    );
    assert.equal(all[VICTIM_ID], undefined);
    // The walk completed again.
    assert.equal((await dbStub.getConversation(GROUP_ID)).historyComplete, true);
    engine.dispose();
  });

  test("a sync run never re-walks a conversation the phone trimmed", async () => {
    // The scan's less-than branch: the wire count BELOW the cached
    // count is a phone-side deletion, never a trigger.
    seedKnownHub();
    seedRepairScene();
    const engine = new SyncEngine(makeCallbacks([]));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await engine.handleConnection({ state: "disconnected" });
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    await linkStub.emitSyncMessage({
      type: "sync_started",
      mode: "full",
      total_messages: 0,
      hub_is_default_sms: true,
    });
    await linkStub.emitSyncMessage({
      type: "conversations",
      has_more: false,
      conversations: [
        wireConversation(GROUP_ID, GROUP_ADDRESSES, 4),
        wireConversation(VICTIM_ID, [PARTNER], 2),
      ],
    });
    await linkStub.emitSyncMessage({ type: "sync_complete" });
    assert.deepEqual(linkStub.getRequestMessagesCalls(), []);
    engine.dispose();
  });

  test("a live repair re-walks after the debounce", async () => {
    seedKnownHub();
    seedRepairScene();
    const engine = new SyncEngine(makeCallbacks([]));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    assert.deepEqual(linkStub.getRequestMessagesCalls(), []);

    // The repair lands live: victim deleted, survivor count bumped.
    await linkStub.emitSyncMessage({
      type: "conversation_deleted",
      conversation_id: VICTIM_ID,
    });
    assert.equal(await dbStub.getConversation(VICTIM_ID), null);
    assert.equal(await dbStub.countMessages(VICTIM_ID), 0);
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation(GROUP_ID, GROUP_ADDRESSES, 7),
    });
    // Nothing yet: the re-check waits out the debounce.
    assert.deepEqual(linkStub.getRequestMessagesCalls(), []);

    await waitPastDebounce();

    // The gap survived the delay, so the survivor re-walks from "0".
    assert.deepEqual(linkStub.getRequestMessagesCalls(), [
      { conversationId: GROUP_ID, beforeId: "0", limit: 200 },
    ]);

    await linkStub.emitSyncMessage(rewalkBatch());

    const all = await dbStub.listAllMessages();
    assert.deepEqual(
      (all[GROUP_ID] ?? []).map((m) => m.id),
      ["1", "2", "3", "4", "5", "6", "7"],
    );
    assert.equal(all[VICTIM_ID], undefined);
    assert.equal((await dbStub.getConversation(GROUP_ID)).historyComplete, true);
    engine.dispose();
  });

  test("a mismatch surviving a full re-walk does not re-walk again at the same count", async () => {
    // HD-thread freeze guard (Kristin 2026-12-04): if the wire
    // count still exceeds the cache after a complete re-walk, the
    // same count must not trigger another whole-thread walk on
    // the next conversation update.
    seedKnownHub();
    seedRepairScene();
    const engine = new SyncEngine(makeCallbacks([]));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation(GROUP_ID, GROUP_ADDRESSES, 7),
    });
    await waitPastDebounce();
    assert.deepEqual(linkStub.getRequestMessagesCalls(), [
      { conversationId: GROUP_ID, beforeId: "0", limit: 200 },
    ]);
    // The walk completes but carries nothing new: 7 > 5 persists.
    await linkStub.emitSyncMessage({
      type: "messages_batch",
      conversation_id: GROUP_ID,
      has_more: false,
      messages: [],
    });
    assert.equal((await dbStub.getConversation(GROUP_ID)).historyComplete, true);
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation(GROUP_ID, GROUP_ADDRESSES, 7),
    });
    await waitPastDebounce();
    assert.deepEqual(linkStub.getRequestMessagesCalls(), [
      { conversationId: GROUP_ID, beforeId: "0", limit: 200 },
    ]);
    engine.dispose();
  });

  test("an ordinary new message never re-walks", async () => {
    // The phone sends `conversation_updated` (count N+1) BEFORE the
    // `message_new` — the debounce must let the live push close the
    // gap before any re-walk is considered.
    seedKnownHub();
    seedRepairScene();
    const engine = new SyncEngine(makeCallbacks([]));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation(GROUP_ID, GROUP_ADDRESSES, 6),
    });
    await linkStub.emitSyncMessage({
      type: "message_new",
      message: wireMessage("8", GROUP_ID, "hello", 8000, PARTNER),
    });
    assert.equal(await dbStub.countMessages(GROUP_ID), 6);

    await waitPastDebounce();

    assert.deepEqual(linkStub.getRequestMessagesCalls(), []);
    engine.dispose();
  });

  test("matching or lower wire counts never re-walk", async () => {
    // Equal: steady state. Lower: a phone-side deletion. Neither is
    // a gap, so neither even schedules a re-check.
    seedKnownHub();
    seedRepairScene();
    const engine = new SyncEngine(makeCallbacks([]));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation(GROUP_ID, GROUP_ADDRESSES, 5),
    });
    await linkStub.emitSyncMessage({
      type: "conversation_updated",
      conversation: wireConversation(GROUP_ID, GROUP_ADDRESSES, 4),
    });

    await waitPastDebounce();

    assert.deepEqual(linkStub.getRequestMessagesCalls(), []);
    engine.dispose();
  });
});
