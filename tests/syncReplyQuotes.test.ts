/**
 * node:test for the round-72 reply-quote sender fix in `src/lib/sync.ts`
 * (`resolveQuotes`): a 1:1 incoming message carries no `senderName`
 * at map time (the thread header already says who it is), so the
 * quote fell back to the FORMATTED NUMBER. The fix resolves the
 * quoted sender's display name through the contact directory, then
 * the 1:1 conversation title, before falling back to the number.
 *
 * - 1:1, sender in the directory → the contact name (not the number).
 * - 1:1, sender NOT in the directory → the 1:1 conversation title.
 * - Group → unchanged (the sender name set at map time).
 * - Quoting your own outgoing message → "You".
 * - Quoting a missing original → "Message unavailable".
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncReplyQuotes.test.ts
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
const ALICE = "+15551234567";
const BOB = "+15559876543";
const CAROL = "+15551112222";
const DAVE = "+15553334444";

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
async function driveToLive(engine, hubId = HUB_ID, contacts = []) {
  await engine.handleConnection({ state: "connected", hub_id: hubId });
  await linkStub.emitSyncMessage({
    type: "sync_started",
    mode: "full",
    total_messages: 0,
    hub_is_default_sms: true,
  });
  // The connect clears the directory (the launch cache is stale
  // until the phone re-sends it) — the `contacts` snapshot rebuilds
  // it, as in a real sync, before any message batch renders.
  if (contacts.length > 0) {
    await linkStub.emitSyncMessage({
      type: "contacts",
      contacts,
      has_more: false,
    });
  }
  await linkStub.emitSyncMessage({ type: "sync_complete" });
}

/** One wire contact row, as the phone sends it in a `contacts` frame. */
function wireContact(displayName, number) {
  return { display_name: displayName, phones: [number], has_photo: false };
}

function wireMessage(id, conversationId, direction, body, address, extra = {}) {
  return {
    id,
    conversation_id: conversationId,
    direction,
    body,
    date: 1000 + Number(id) * 100,
    status: "received",
    address,
    type: "sms",
    read: false,
    starred: false,
    ...extra,
  };
}

/** The reply's resolved quote, read back from the stub DB. */
async function replyQuote(conversationId, replyId) {
  const all = await dbStub.listAllMessages();
  const rows = all[conversationId] ?? [];
  const reply = rows.find((m) => m.id === replyId);
  assert.ok(reply, `reply ${replyId} should be stored`);
  return reply.replyTo;
}

describe("reply quote sender name (round 72)", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("1:1 quote shows the contact name, not the number", async () => {
    // Alice is in the contact directory, but the phone sent no
    // title for the thread (the title is just the number) — the
    // name must come from the directory, not the title.
    dbStub.setContactPhones([
      {
        number: ALICE,
        displayName: "Alice",
        hasPhoto: false,
        photoUpdatedAt: null,
        avatarLocalPath: null,
      },
    ]);
    dbStub.setStoredConversations([
      {
        id: "conv-alice",
        title: ALICE,
        isGroup: false,
        participants: [ALICE],
        phoneNumber: ALICE,
        isContact: true,
        lastMessage: "",
        lastMessageAt: 0,
        unread: 0,
        addresses: [ALICE],
        historyComplete: true,
      },
    ]);
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    await driveToLive(engine, HUB_ID, [wireContact("Alice", ALICE)]);

    await linkStub.emitSyncMessage({
      type: "messages_batch",
      conversation_id: "conv-alice",
      has_more: false,
      messages: [
        wireMessage("2", "conv-alice", "outgoing", "Sounds good", ALICE, {
          reply_to_message_id: "1",
        }),
        wireMessage("1", "conv-alice", "incoming", "Hello tonight", ALICE),
      ],
    });

    const quote = await replyQuote("conv-alice", "2");
    assert.equal(quote.sender, "Alice");
    assert.equal(quote.body, "Hello tonight");
    engine.dispose();
  });

  test("1:1 quote falls back to the conversation title when the sender is not a contact", async () => {
    // Bob is NOT in the contact directory; the thread title is his
    // name, so the quote shows it instead of the number.
    dbStub.setStoredConversations([
      {
        id: "conv-bob",
        title: "Bob",
        isGroup: false,
        participants: [BOB],
        phoneNumber: BOB,
        isContact: false,
        lastMessage: "",
        lastMessageAt: 0,
        unread: 0,
        addresses: [BOB],
        historyComplete: true,
      },
    ]);
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "messages_batch",
      conversation_id: "conv-bob",
      has_more: false,
      messages: [
        wireMessage("2", "conv-bob", "outgoing", "Got it", BOB, {
          reply_to_message_id: "1",
        }),
        wireMessage("1", "conv-bob", "incoming", "See you at noon", BOB),
      ],
    });

    const quote = await replyQuote("conv-bob", "2");
    assert.equal(quote.sender, "Bob");
    assert.equal(quote.body, "See you at noon");
    engine.dispose();
  });

  test("group quote is unchanged (sender name set at map time)", async () => {
    dbStub.setContactPhones([
      {
        number: CAROL,
        displayName: "Carol",
        hasPhoto: false,
        photoUpdatedAt: null,
        avatarLocalPath: null,
      },
    ]);
    dbStub.setStoredConversations([
      {
        id: "conv-group",
        title: "Family",
        isGroup: true,
        participants: [CAROL, DAVE],
        isContact: true,
        lastMessage: "",
        lastMessageAt: 0,
        unread: 0,
        addresses: [CAROL, DAVE],
        historyComplete: true,
      },
    ]);
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    await driveToLive(engine, HUB_ID, [wireContact("Carol", CAROL)]);

    await linkStub.emitSyncMessage({
      type: "messages_batch",
      conversation_id: "conv-group",
      has_more: false,
      messages: [
        wireMessage("2", "conv-group", "outgoing", "On my way", CAROL, {
          reply_to_message_id: "1",
        }),
        wireMessage("1", "conv-group", "incoming", "Dinner is ready", CAROL),
      ],
    });

    const quote = await replyQuote("conv-group", "2");
    assert.equal(quote.sender, "Carol");
    assert.equal(quote.body, "Dinner is ready");
    engine.dispose();
  });

  test("quoting your own message shows You", async () => {
    dbStub.setStoredConversations([
      {
        id: "conv-alice",
        title: ALICE,
        isGroup: false,
        participants: [ALICE],
        phoneNumber: ALICE,
        isContact: false,
        lastMessage: "",
        lastMessageAt: 0,
        unread: 0,
        addresses: [ALICE],
        historyComplete: true,
      },
    ]);
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "messages_batch",
      conversation_id: "conv-alice",
      has_more: false,
      messages: [
        wireMessage("2", "conv-alice", "outgoing", "As I said", ALICE, {
          reply_to_message_id: "1",
        }),
        wireMessage("1", "conv-alice", "outgoing", "I will be late", ALICE),
      ],
    });

    const quote = await replyQuote("conv-alice", "2");
    assert.equal(quote.sender, "You");
    assert.equal(quote.body, "I will be late");
    engine.dispose();
  });

  test("quoting a missing original shows Message unavailable", async () => {
    dbStub.setStoredConversations([
      {
        id: "conv-alice",
        title: ALICE,
        isGroup: false,
        participants: [ALICE],
        phoneNumber: ALICE,
        isContact: false,
        lastMessage: "",
        lastMessageAt: 0,
        unread: 0,
        addresses: [ALICE],
        historyComplete: true,
      },
    ]);
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "messages_batch",
      conversation_id: "conv-alice",
      has_more: false,
      messages: [
        wireMessage("2", "conv-alice", "outgoing", "What did you mean?", ALICE, {
          reply_to_message_id: "999",
        }),
      ],
    });

    const quote = await replyQuote("conv-alice", "2");
    assert.equal(quote.sender, "");
    assert.equal(quote.body, "Message unavailable");
    engine.dispose();
  });
});

describe("reply quotes re-resolved on DB loads (launch / sync-complete)", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  /** Seed a cached original + a reply (id only, no snapshot) plus the 1:1 thread. */
  function seedCachedReply() {
    dbStub.setContactPhones([
      {
        number: ALICE,
        displayName: "Alice",
        hasPhoto: false,
        photoUpdatedAt: null,
        avatarLocalPath: null,
      },
    ]);
    dbStub.setStoredConversations([
      {
        id: "conv-alice",
        title: "Alice",
        isGroup: false,
        participants: [ALICE],
        phoneNumber: ALICE,
        isContact: true,
        lastMessage: "",
        lastMessageAt: 0,
        unread: 0,
        addresses: [ALICE],
        historyComplete: true,
      },
    ]);
    // The cache keeps only `replyToMessageId` — the snapshot is
    // resolved at load time, never stored. Neither row carries
    // `replyTo` here, exactly like a real `relay.db` after restart.
    dbStub.setStoredMessages([
      {
        id: "1",
        conversationId: "conv-alice",
        body: "Hello tonight",
        isOutgoing: false,
        timestamp: 1000,
        address: ALICE,
      },
      {
        id: "2",
        conversationId: "conv-alice",
        body: "Sounds good",
        isOutgoing: true,
        timestamp: 1100,
        address: ALICE,
        replyToMessageId: "1",
      },
    ]);
  }

  /** Capture every `onMessages` payload the engine hands to the UI. */
  function capturingCallbacks() {
    const callbacks = makeCallbacks();
    const emitted = [];
    callbacks.onMessages = (byId) => {
      emitted.push(byId);
    };
    return { callbacks, emitted };
  }

  /** The reply's resolved quote, from any captured `onMessages` payload. */
  function emittedQuote(emitted, conversationId, replyId) {
    for (const byId of emitted) {
      const reply = (byId[conversationId] ?? []).find((m) => m.id === replyId);
      if (reply?.replyTo) return reply.replyTo;
    }
    return undefined;
  }

  test("launch load (loadCache) re-resolves the quote", async () => {
    seedCachedReply();
    const { callbacks, emitted } = capturingCallbacks();
    const engine = new SyncEngine(callbacks);
    assert.equal(await engine.init(), true);
    await engine.loadCache();

    const quote = emittedQuote(emitted, "conv-alice", "2");
    assert.ok(quote, "loadCache should emit the reply with a resolved quote");
    assert.equal(quote.sender, "Alice");
    assert.equal(quote.body, "Hello tonight");

    // The snapshot is never persisted — the stored rows still carry
    // only the id, so the next launch re-resolves it the same way.
    const stored = await dbStub.listAllMessages();
    const storedReply = (stored["conv-alice"] ?? []).find((m) => m.id === "2");
    assert.equal(storedReply?.replyTo, undefined);
    engine.dispose();
  });

  test("sync-complete refresh re-resolves the quote", async () => {
    seedCachedReply();
    const { callbacks, emitted } = capturingCallbacks();
    const engine = new SyncEngine(callbacks);
    assert.equal(await engine.init(), true);
    await driveToLive(engine, HUB_ID, [wireContact("Alice", ALICE)]);

    const quote = emittedQuote(emitted, "conv-alice", "2");
    assert.ok(quote, "sync_complete should emit the reply with a resolved quote");
    assert.equal(quote.sender, "Alice");
    assert.equal(quote.body, "Hello tonight");
    engine.dispose();
  });
});
