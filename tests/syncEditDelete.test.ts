/**
 * node:test for E2E edit/delete in the sync engine
 * (`src/lib/sync.ts`): initial-sync fields, live `message_updated`
 * edits, `message_deleted`, optimistic edit/delete with refusal
 * restore, and tombstones keeping deleted rows deleted. Run:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncEditDelete.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

(globalThis as unknown as { window: unknown }).window = globalThis;

const { SyncEngine, mapWireMessage } = await import("../src/lib/sync.ts");
const { ContactDirectory } = await import("../src/lib/contacts.ts");
const dbStub = await import("./stubs/sync-notes-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

const HUB_ID = "hub-1";
const CONV = "123";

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
    onMessageNew: (message) => captured.newMessages.push(message.id),
    onMessageUpdated: (conversationId, messageId, patch) =>
      captured.updated.push({ conversationId, messageId, patch }),
    onMessageDeleted: (conversationId, messageId, attachmentIds) =>
      captured.deleted.push({ conversationId, messageId, attachmentIds }),
    onConversationRead: noop,
    onOptimisticMessage: noop,
    onSendReconciled: noop,
    onSendFailed: noop,
    onActionReverted: (info) => captured.reverted.push(info),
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
    onCallDialFailed: noop,
  };
}

function freshCaptured() {
  return { newMessages: [], updated: [], deleted: [], reverted: [] };
}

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

function storedMessage(overrides = {}) {
  return {
    id: "10",
    conversationId: CONV,
    body: "hello",
    isOutgoing: true,
    timestamp: 1000,
    status: "delivered",
    encrypted: true,
    e2eMessageId: "e2e-10",
    ...overrides,
  };
}

function seedConversation(lastMessage = "hello", lastMessageAt = 1000) {
  dbStub.setStoredConversations([
    {
      id: CONV,
      title: "Alice",
      isGroup: false,
      lastMessage,
      lastMessageAt,
      unread: 0,
      addresses: [],
      messageCount: 1,
      historyComplete: true,
    },
  ]);
}

describe("E2E edit/delete sync", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("initial sync maps e2e_message_id / edited_at / edit_revision", async () => {
    const mapped = mapWireMessage(
      {
        id: "10",
        conversation_id: CONV,
        direction: "outgoing",
        body: "edited",
        date: 1000,
        status: "delivered",
        encrypted: true,
        e2e_message_id: "e2e-10",
        edited_at: 2000,
        edit_revision: 2,
      },
      false,
      new ContactDirectory(),
    );
    assert.equal(mapped.e2eMessageId, "e2e-10");
    assert.equal(mapped.editedAt, 2000);
    assert.equal(mapped.edited, true);
    assert.equal(mapped.editRevision, 2);

    // And a batch stores them.
    const captured = freshCaptured();
    const engine = new SyncEngine(makeCallbacks(captured));
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage({
        type: "messages_batch",
        conversation_id: CONV,
        has_more: false,
        messages: [
          {
            id: "10",
            conversation_id: CONV,
            direction: "outgoing",
            body: "edited",
            date: 1000,
            status: "delivered",
            encrypted: true,
            e2e_message_id: "e2e-10",
            edited_at: 2000,
            edit_revision: 2,
          },
        ],
      });
      const stored = dbStub.getStoredMessages();
      assert.equal(stored.length, 1);
      assert.equal(stored[0].e2eMessageId, "e2e-10");
      assert.equal(stored[0].editedAt, 2000);
      assert.equal(stored[0].editRevision, 2);
    } finally {
      engine.dispose();
    }
  });

  test("live message_updated edit patches body, marker and preview", async () => {
    seedConversation();
    dbStub.setStoredMessages([storedMessage()]);
    const captured = freshCaptured();
    const engine = new SyncEngine(makeCallbacks(captured));
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage({
        type: "message_updated",
        message_id: "10",
        conversation_id: CONV,
        body: "hello again",
        edited_at: 3000,
        edit_revision: 1,
        e2e_message_id: "e2e-10",
      });
      assert.deepEqual(captured.updated, [
        {
          conversationId: CONV,
          messageId: "10",
          patch: {
            body: "hello again",
            editedAt: 3000,
            edited: true,
            editRevision: 1,
            e2eMessageId: "e2e-10",
          },
        },
      ]);
      const stored = dbStub.getStoredMessages()[0];
      assert.equal(stored.body, "hello again");
      assert.equal(stored.edited, true);
      assert.equal(dbStub.getStoredConversations()[0].lastMessage, "hello again");

      // A stale revision never overwrites the newer body.
      await linkStub.emitSyncMessage({
        type: "message_updated",
        message_id: "10",
        conversation_id: CONV,
        body: "hello",
        edited_at: 2000,
        edit_revision: 0,
      });
      assert.equal(dbStub.getStoredMessages()[0].body, "hello again");
      assert.equal(captured.updated.length, 1);
    } finally {
      engine.dispose();
    }
  });

  test("message_deleted removes row, preview falls back, no resurrection", async () => {
    seedConversation();
    dbStub.setStoredMessages([
      storedMessage({ id: "9", body: "older", timestamp: 900 }),
      storedMessage(),
    ]);
    const captured = freshCaptured();
    const engine = new SyncEngine(makeCallbacks(captured));
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage({
        type: "message_deleted",
        message_id: "10",
        conversation_id: CONV,
      });
      assert.deepEqual(captured.deleted, [
        { conversationId: CONV, messageId: "10", attachmentIds: [] },
      ]);
      assert.deepEqual(
        dbStub.getStoredMessages().map((m) => m.id),
        ["9"],
      );
      const conversation = dbStub.getStoredConversations()[0];
      assert.equal(conversation.lastMessage, "older");
      assert.equal(conversation.lastMessageAt, 900);

      // A late batch / push / update for the deleted id is dropped.
      await linkStub.emitSyncMessage({
        type: "messages_batch",
        conversation_id: CONV,
        has_more: false,
        messages: [
          {
            id: "10",
            conversation_id: CONV,
            direction: "outgoing",
            body: "hello",
            date: 1000,
            status: "delivered",
            encrypted: true,
            e2e_message_id: "e2e-10",
          },
        ],
      });
      await linkStub.emitSyncMessage({
        type: "message_new",
        message: {
          id: "10",
          conversation_id: CONV,
          direction: "outgoing",
          body: "hello",
          date: 1000,
          status: "delivered",
          encrypted: true,
          e2e_message_id: "e2e-10",
        },
      });
      await linkStub.emitSyncMessage({
        type: "message_updated",
        message_id: "10",
        conversation_id: CONV,
        body: "zombie",
        edited_at: 4000,
        edit_revision: 3,
      });
      assert.deepEqual(
        dbStub.getStoredMessages().map((m) => m.id),
        ["9"],
      );
      assert.deepEqual(captured.newMessages, []);
      assert.deepEqual(captured.updated, []);
    } finally {
      engine.dispose();
    }
  });

  test("own edit is optimistic and a refusal restores it", async () => {
    seedConversation();
    const message = storedMessage();
    dbStub.setStoredMessages([message]);
    const captured = freshCaptured();
    const engine = new SyncEngine(makeCallbacks(captured));
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      const result = await engine.editMessage(message, "edited text");
      assert.deepEqual(result, { ok: true });
      assert.deepEqual(linkStub.getEditMessageCalls(), [
        { messageId: "10", body: "edited text" },
      ]);
      assert.equal(dbStub.getStoredMessages()[0].body, "edited text");
      assert.equal(dbStub.getStoredMessages()[0].edited, true);

      await linkStub.emitSyncMessage({
        type: "action_result",
        action: "edit_message",
        message_id: "10",
        ok: false,
        code: "not_editable",
        message: "That message can't be edited.",
      });
      assert.equal(dbStub.getStoredMessages()[0].body, "hello");
      assert.equal(dbStub.getStoredMessages()[0].edited, undefined);
      assert.equal(captured.reverted.length, 1);
      assert.equal(captured.reverted[0].action, "edit_message");
      assert.equal(captured.reverted[0].conversationId, CONV);
    } finally {
      engine.dispose();
    }
  });

  test("own edit invoke failure restores and reports not-ok", async () => {
    seedConversation();
    const message = storedMessage();
    dbStub.setStoredMessages([message]);
    const captured = freshCaptured();
    const engine = new SyncEngine(makeCallbacks(captured));
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      linkStub.failNextEditDelete();
      const result = await engine.editMessage(message, "edited text");
      assert.equal(result.ok, false);
      assert.equal(dbStub.getStoredMessages()[0].body, "hello");
      assert.deepEqual(captured.reverted, []);
    } finally {
      engine.dispose();
    }
  });

  test("own delete-for-everyone is optimistic; refusal restores row + media", async () => {
    seedConversation();
    const message = storedMessage({
      syncAttachments: [
        {
          id: "a1",
          messageId: "10",
          mimeType: "image/png",
          fileName: null,
          sizeBytes: 10,
          width: null,
          height: null,
          durationMs: null,
          localPath: "attachments/a1.png",
        },
      ],
    });
    dbStub.setStoredMessages([message]);
    const captured = freshCaptured();
    const engine = new SyncEngine(makeCallbacks(captured));
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      const result = await engine.deleteMessage(message, "everyone");
      assert.deepEqual(result, { ok: true });
      assert.deepEqual(linkStub.getDeleteMessageCalls(), [
        { messageId: "10", scope: "everyone" },
      ]);
      assert.deepEqual(dbStub.getStoredMessages(), []);

      await linkStub.emitSyncMessage({
        type: "action_result",
        action: "delete_message",
        message_id: "10",
        ok: false,
        code: "not_deletable",
        message: "That message can't be deleted for everyone.",
      });
      const restored = dbStub.getStoredMessages();
      assert.equal(restored.length, 1);
      assert.equal(restored[0].syncAttachments[0].localPath, "attachments/a1.png");
      assert.equal(captured.reverted[0].action, "delete_message");
      assert.equal(captured.reverted[0].conversationId, CONV);
    } finally {
      engine.dispose();
    }
  });

  test("own delete-for-me confirms via action_result ok", async () => {
    seedConversation();
    const message = storedMessage();
    dbStub.setStoredMessages([message]);
    const captured = freshCaptured();
    const engine = new SyncEngine(makeCallbacks(captured));
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      assert.deepEqual(await engine.deleteMessage(message, "me"), { ok: true });
      await linkStub.emitSyncMessage({
        type: "action_result",
        action: "delete_message",
        message_id: "10",
        ok: true,
      });
      assert.deepEqual(dbStub.getStoredMessages(), []);
      assert.deepEqual(captured.deleted, [
        { conversationId: CONV, messageId: "10", attachmentIds: [] },
      ]);
      assert.deepEqual(captured.reverted, []);
    } finally {
      engine.dispose();
    }
  });
});
