/**
 * node:test for the round-35 sticky category in the sync engine
 * (`src/lib/sync.ts`): a live `message_new` updates the stored value
 * from the full body, a plain follow-up leaves it Promotional, an
 * outgoing message clears it, a `messages_batch` folds oldest-first,
 * and `sync_complete` backfills from the cached messages. The engine
 * runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/stickySync.test.ts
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
const CONV_ID = "conv-hero";
const SENDER = "+15551234567";

const HERO_HOMES_FIRST =
  "Hey 'my name'! Just passing through and saw 'my address'. I'm a local investor and reaching out to see if it's available to own? -Hero Homes";

const PLAIN_FOLLOWUP =
  "'my name', Adam here with Hero Homes. Just checking if you saw my message about 'my address'.";

const OTP_BODY = "Your verification code is 123456";

function makeCallbacks(record) {
  const noop = () => {};
  return {
    onSyncUi: noop,
    onConversations: (list) => record.conversations.push(list),
    onMessages: noop,
    onThreadMessages: noop,
    onConversationUpsert: (conv) => record.upserts.push(conv),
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

/** A stranger 1:1 conversation row, as the cache would hold it. */
function seedConversation(stickyCategory = null) {
  dbStub.setStoredConversations([
    {
      id: CONV_ID,
      title: "Unknown",
      isGroup: false,
      participants: [SENDER],
      phoneNumber: SENDER,
      isContact: false,
      lastMessage: "",
      lastMessageAt: 0,
      unread: 0,
      addresses: [SENDER],
      historyComplete: true,
      stickyCategory,
    },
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

function messageNew(id, body, timestamp, direction = "incoming") {
  return {
    type: "message_new",
    message: {
      id,
      conversation_id: CONV_ID,
      direction,
      body,
      date: timestamp,
      status: "received",
      address: SENDER,
      type: "sms",
      read: false,
      starred: false,
    },
  };
}

describe("sticky category in the sync engine", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("live message_new sticks Promotional, follow-up keeps it, outgoing clears it", async () => {
    seedConversation();
    const record = { conversations: [], upserts: [] };
    const engine = new SyncEngine(makeCallbacks(record));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    // 1. The Hero Homes pitch arrives live: stored Promotional, and
    // React state gets the updated row at once.
    await linkStub.emitSyncMessage(messageNew("101", HERO_HOMES_FIRST, 1000));
    assert.equal(
      (await dbStub.getConversation(CONV_ID)).stickyCategory,
      "promotional",
    );
    assert.equal(record.upserts.length, 1);
    assert.equal(record.upserts[0].stickyCategory, "promotional");

    // 2. A plain follow-up is Personal on its own — the stored value
    // STAYS Promotional, so no write and no upsert happen.
    await linkStub.emitSyncMessage(messageNew("102", PLAIN_FOLLOWUP, 2000));
    assert.equal(
      (await dbStub.getConversation(CONV_ID)).stickyCategory,
      "promotional",
    );
    assert.equal(record.upserts.length, 1);

    // 3. The user replies (from the phone): the outgoing message
    // clears the sticky value.
    await linkStub.emitSyncMessage(
      messageNew("103", "Sorry, not interested", 3000, "outgoing"),
    );
    assert.equal(
      (await dbStub.getConversation(CONV_ID)).stickyCategory,
      null,
    );
    assert.equal(record.upserts.length, 2);
    assert.equal(record.upserts[1].stickyCategory, null);
  });

  test("a messages_batch folds oldest-first", async () => {
    seedConversation();
    const record = { conversations: [], upserts: [] };
    const engine = new SyncEngine(makeCallbacks(record));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    // The wire sends newest-first: the OTP (newer) arrives before
    // the pitch (older). The fold must sort oldest-first, so the
    // OTP — the latest message — wins over the earlier promo.
    await linkStub.emitSyncMessage({
      type: "messages_batch",
      conversation_id: CONV_ID,
      has_more: false,
      messages: [
        {
          id: "102",
          conversation_id: CONV_ID,
          direction: "incoming",
          body: OTP_BODY,
          date: 2000,
          status: "received",
          address: SENDER,
          type: "sms",
          read: false,
          starred: false,
        },
        {
          id: "101",
          conversation_id: CONV_ID,
          direction: "incoming",
          body: HERO_HOMES_FIRST,
          date: 1000,
          status: "received",
          address: SENDER,
          type: "sms",
          read: false,
          starred: false,
        },
      ],
    });
    assert.equal(
      (await dbStub.getConversation(CONV_ID)).stickyCategory,
      "otp",
    );
  });

  test("sync_complete backfills from the cached messages", async () => {
    // The conversation arrived before this round (no sticky value)
    // and its messages are already cached: the backfill must move
    // it to Promotional on the next sync.
    seedConversation();
    dbStub.setStoredMessages([
      {
        id: "101",
        conversationId: CONV_ID,
        body: HERO_HOMES_FIRST,
        isOutgoing: false,
        timestamp: 1000,
        status: "received",
      },
      {
        id: "102",
        conversationId: CONV_ID,
        body: PLAIN_FOLLOWUP,
        isOutgoing: false,
        timestamp: 2000,
        status: "received",
      },
    ]);
    const record = { conversations: [], upserts: [] };
    const engine = new SyncEngine(makeCallbacks(record));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);

    assert.equal(
      (await dbStub.getConversation(CONV_ID)).stickyCategory,
      "promotional",
    );
    // The refresh emitted by sync_complete already carries the new
    // value — the list re-files without a second refresh.
    const lastList = record.conversations.at(-1);
    assert.equal(lastList?.length, 1);
    assert.equal(lastList?.[0].stickyCategory, "promotional");
  });
});
