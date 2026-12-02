/**
 * node:test for the round-36 notes engine paths in `src/lib/sync.ts`:
 * the `notes` snapshot (+ prune on final batch), `note_messages_batch`
 * (+ frontier + note cursor), the live note pushes, the create / save
 * / edit / action request flows with their acks and refusals, note
 * gap-fill, fetch-on-open, and the note-attachment id namespacing.
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-notes-hooks.mjs`, registered below — the shared hook
 * file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncNotes.test.ts
 */
import { register } from "node:module";

register("./sync-notes-hooks.mjs", import.meta.url);

import { beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";

// The downloader uses `window.setTimeout` for its stall timer —
// node has no `window`, so the global stands in (same pattern as
// `tests/attachments.test.ts`).
(globalThis as unknown as { window: unknown }).window = globalThis;

const {
  SyncEngine,
  NOTE_ATTACHMENT_REFRESH_DELAY_MS,
  NOTE_ATTACHMENT_REFRESH_RETRY_DELAY_MS,
} = await import("../src/lib/sync.ts");
const dbStub = await import("./stubs/sync-notes-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

const HUB_ID = "hub-1";

/** Every callback, recording the note ones the tests assert on. */
function makeCallbacks(events) {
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
    onNotes: (notes) => events.notes.push(notes.map((n) => n.id)),
    onNoteMessages: (messages) =>
      events.noteMessages.push(
        Object.fromEntries(
          Object.entries(messages).map(([id, rows]) => [
            id,
            rows.map((m) => m.id),
          ]),
        ),
      ),
    onNoteThreadMessages: (noteId, messages) =>
      events.noteThread.push({
        noteId,
        ids: messages.map((m) => m.id),
      }),
    onNoteUpsert: (note) => events.noteUpsert.push(note.id),
    onNoteDeleted: (noteId) => events.noteDeleted.push(noteId),
    onNoteCreated: (noteId) => events.noteCreated.push(noteId),
    onNoteCreateFailed: (info) => events.noteCreateFailed.push(info),
    onNoteMessageNew: (message) => events.noteMessageNew.push(message.id),
    onNoteMessageUpdated: (noteId, message) =>
      events.noteMessageUpdated.push({ noteId, id: message.id }),
    onNoteMessageDeleted: (noteId, messageId) =>
      events.noteMessageDeleted.push({ noteId, messageId }),
    onOptimisticNoteMessage: (message) =>
      events.optimistic.push(message.id),
    onNoteMessageReconciled: (localId, message) =>
      events.reconciled.push({ localId, id: message.id }),
    onNoteMessageFailed: (info) => events.noteMessageFailed.push(info),
    onNoteActionReverted: (info) => events.noteActionReverted.push(info),
    onNoteAttachmentReady: noop,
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
    onCallDialFailed: noop,
  };
}

function freshEvents() {
  return {
    notes: [],
    noteMessages: [],
    noteThread: [],
    noteUpsert: [],
    noteDeleted: [],
    noteCreated: [],
    noteCreateFailed: [],
    noteMessageNew: [],
    noteMessageUpdated: [],
    noteMessageDeleted: [],
    optimistic: [],
    reconciled: [],
    noteMessageFailed: [],
    noteActionReverted: [],
  };
}

async function makeEngine(events) {
  const engine = new SyncEngine(makeCallbacks(events));
  assert.equal(await engine.init(), true);
  return engine;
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

function wireNote(id, overrides = {}) {
  return {
    id,
    title: `Note ${id}`,
    created_at: 1000,
    updated_at: 2000,
    last_message_at: 2000,
    last_message_preview: "hello",
    pinned: false,
    archived: false,
    message_count: 1,
    ...overrides,
  };
}

function wireNoteMessage(id, noteId, overrides = {}) {
  return {
    id,
    note_id: noteId,
    body: `entry ${id}`,
    date: 3000,
    ...overrides,
  };
}

/** Seed a synced state so the engine resumes (and persists cursors). */
function seedSyncedState() {
  dbStub.setStoredSyncState({
    hubId: HUB_ID,
    mode: "full",
    globalLastMessageId: "0",
    noteLastMessageId: "0",
    initialSyncDone: true,
    lastSyncAt: null,
  });
  cacheHubStub.setCacheHubId(HUB_ID);
}

describe("notes snapshot", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a final notes batch upserts and prunes stale notes", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    // A note from a previous sync, gone from the phone now.
    dbStub.setStoredNotes([
      {
        id: "9",
        title: "Gone",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
      },
    ]);

    await linkStub.emitSyncMessage({
      type: "notes",
      has_more: false,
      notes: [wireNote("1"), wireNote("2")],
    });

    assert.deepEqual(
      dbStub.getStoredNotes().map((n) => n.id),
      ["1", "2"],
    );
    // The final batch refreshes the list (the earlier emissions are
    // the empty load-cache + sync-complete refreshes).
    assert.deepEqual(events.notes.at(-1), ["1", "2"]);
    engine.dispose();
  });

  test("a partial notes batch upserts without pruning", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNotes([
      {
        id: "9",
        title: "Stays for now",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
      },
    ]);

    const emissionsBefore = events.notes.length;
    await linkStub.emitSyncMessage({
      type: "notes",
      has_more: true,
      notes: [wireNote("1")],
    });

    assert.deepEqual(
      dbStub.getStoredNotes().map((n) => n.id),
      ["1", "9"],
    );
    // No refresh until the final batch lands.
    assert.equal(events.notes.length, emissionsBefore);
    engine.dispose();
  });

  test("a malformed note row is dropped, not fatal", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "notes",
      has_more: false,
      notes: [{ title: "no id" }, wireNote("1")],
    });

    assert.deepEqual(
      dbStub.getStoredNotes().map((n) => n.id),
      ["1"],
    );
    engine.dispose();
  });
});

describe("note message batches", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a batch upserts entries and completes the frontier", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNotes([
      {
        id: "1",
        title: "Note 1",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
        historyComplete: false,
        minSyncedId: null,
      },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: false,
      messages: [
        wireNoteMessage("10", "1"),
        wireNoteMessage("11", "1"),
      ],
    });

    assert.deepEqual(
      dbStub.getStoredNoteMessages().map((m) => m.id),
      ["10", "11"],
    );
    const note = await dbStub.getNote("1");
    assert.equal(note.historyComplete, true);
    assert.equal(note.minSyncedId, "10");
    engine.dispose();
  });

  test("an edited flag on the wire survives the batch mapping", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNotes([
      {
        id: "1",
        title: "Note 1",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
        historyComplete: false,
        minSyncedId: null,
      },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: false,
      messages: [
        wireNoteMessage("10", "1", { edited: true }),
        wireNoteMessage("11", "1"),
      ],
    });

    // The phone omits `edited` when false — only the edited entry
    // carries the flag.
    const stored = dbStub.getStoredNoteMessages();
    assert.equal(stored.find((m) => m.id === "10")?.edited, true);
    assert.equal(stored.find((m) => m.id === "11")?.edited, undefined);
    engine.dispose();
  });

  test("a partial batch advances the frontier without completing it", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNotes([
      {
        id: "1",
        title: "Note 1",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
        historyComplete: false,
        minSyncedId: null,
      },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: true,
      next_before_id: "10",
      messages: [wireNoteMessage("10", "1"), wireNoteMessage("11", "1")],
    });

    const note = await dbStub.getNote("1");
    assert.equal(note.historyComplete, false);
    assert.equal(note.minSyncedId, "10");
    engine.dispose();
  });

  test("sync_complete persists the note cursor", async () => {
    const events = freshEvents();
    seedSyncedState();
    const engine = await makeEngine(events);
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    await linkStub.emitSyncMessage({
      type: "sync_started",
      mode: "full",
      total_messages: 0,
      hub_is_default_sms: true,
    });
    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: false,
      messages: [wireNoteMessage("42", "1")],
    });
    await linkStub.emitSyncMessage({ type: "sync_complete" });

    assert.equal(
      dbStub.getStoredSyncState().noteLastMessageId,
      "42",
    );
    engine.dispose();
  });

  test("a resume passes the stored note cursor to startSync", async () => {
    const events = freshEvents();
    dbStub.setStoredSyncState({
      hubId: HUB_ID,
      mode: "full",
      globalLastMessageId: "5",
      noteLastMessageId: "42",
      initialSyncDone: true,
      lastSyncAt: null,
    });
    cacheHubStub.setCacheHubId(HUB_ID);
    const engine = await makeEngine(events);

    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });

    assert.deepEqual(linkStub.getStartSyncNoteCursors(), ["42"]);
    engine.dispose();
  });
});

describe("live note pushes", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("note_new and note_updated upsert; note_deleted removes", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "note_new",
      note: wireNote("1", { title: "Fresh" }),
    });
    assert.deepEqual(events.noteUpsert, ["1"]);
    assert.equal((await dbStub.getNote("1")).title, "Fresh");

    await linkStub.emitSyncMessage({
      type: "note_updated",
      note: wireNote("1", { title: "Renamed", pinned: true }),
    });
    assert.deepEqual(events.noteUpsert, ["1", "1"]);
    assert.equal((await dbStub.getNote("1")).title, "Renamed");
    assert.equal((await dbStub.getNote("1")).pinned, true);

    await linkStub.emitSyncMessage({ type: "note_deleted", note_id: "1" });
    assert.deepEqual(events.noteDeleted, ["1"]);
    assert.equal(await dbStub.getNote("1"), null);
    engine.dispose();
  });

  test("note_message_new appends and advances the cursor", async () => {
    const events = freshEvents();
    seedSyncedState();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await linkStub.emitSyncMessage({
      type: "note_message_new",
      message: wireNoteMessage("7", "1"),
    });

    assert.deepEqual(events.noteMessageNew, ["7"]);
    assert.equal(
      dbStub.getStoredNoteMessages().some((m) => m.id === "7"),
      true,
    );
    assert.equal(dbStub.getStoredSyncState().noteLastMessageId, "7");
    engine.dispose();
  });

  test("note_message_updated edits the entry in place", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNoteMessages([
      {
        id: "7",
        noteId: "1",
        body: "before",
        timestamp: 3000,
      },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_message_updated",
      message: wireNoteMessage("7", "1", { body: "after" }),
    });

    assert.deepEqual(events.noteMessageUpdated, [
      { noteId: "1", id: "7" },
    ]);
    assert.equal(
      (await dbStub.getNoteMessageById("7")).body,
      "after",
    );
    engine.dispose();
  });

  test("note_message_deleted removes the entry", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNoteMessages([
      { id: "7", noteId: "1", body: "gone", timestamp: 3000 },
      { id: "8", noteId: "1", body: "stays", timestamp: 3001 },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_message_deleted",
      note_id: "1",
      message_id: "7",
    });

    assert.deepEqual(events.noteMessageDeleted, [
      { noteId: "1", messageId: "7" },
    ]);
    assert.deepEqual(
      dbStub.getStoredNoteMessages().map((m) => m.id),
      ["8"],
    );
    engine.dispose();
  });

  test("note_message_ids prunes entries deleted while away", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNoteMessages([
      { id: "7", noteId: "1", body: "deleted away", timestamp: 3000 },
      { id: "8", noteId: "1", body: "stays", timestamp: 3001 },
      { id: "local-abc", noteId: "1", body: "optimistic", timestamp: 3002 },
    ]);

    // First chunk: no prune until the set is whole.
    await linkStub.emitSyncMessage({
      type: "note_message_ids",
      note_id: "1",
      message_ids: [],
      has_more: true,
    });
    assert.deepEqual(events.noteMessageDeleted, []);

    await linkStub.emitSyncMessage({
      type: "note_message_ids",
      note_id: "1",
      message_ids: ["8"],
      has_more: false,
    });

    assert.deepEqual(events.noteMessageDeleted, [
      { noteId: "1", messageId: "7" },
    ]);
    assert.deepEqual(
      dbStub.getStoredNoteMessages().map((m) => m.id),
      ["8", "local-abc"],
    );
    engine.dispose();
  });
});

describe("note create", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("createNote sends the frame and note_created opens the note", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const result = await engine.createNote("Groceries");
    assert.deepEqual(result, { ok: true });
    assert.equal(linkStub.getCreateNoteCalls().length, 1);
    assert.equal(linkStub.getCreateNoteCalls()[0].title, "Groceries");
    assert.equal(
      typeof linkStub.getCreateNoteCalls()[0].clientNoteId,
      "string",
    );

    await linkStub.emitSyncMessage({
      type: "note_created",
      note: wireNote("3", { title: "Groceries" }),
    });

    assert.deepEqual(events.noteCreated, ["3"]);
    assert.equal((await dbStub.getNote("3")).title, "Groceries");
    engine.dispose();
  });

  test("a blank title is refused without a frame", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const result = await engine.createNote("   ");
    assert.equal(result.ok, false);
    assert.equal(linkStub.getCreateNoteCalls().length, 0);
    engine.dispose();
  });

  test("an offline create returns { ok: false } and sends nothing", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    linkStub.failNextNoteCommand();

    const result = await engine.createNote("Groceries");
    assert.equal(result.ok, false);
    engine.dispose();
  });

  test("an action_result refusal fails the create", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    await engine.createNote("Groceries");

    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "create_note",
      ok: false,
      code: "internal",
      message: "The phone said no.",
    });

    assert.equal(events.noteCreateFailed.length, 1);
    assert.equal(events.noteCreateFailed[0].code, "internal");
    assert.equal(events.noteCreateFailed[0].message, "The phone said no.");
    engine.dispose();
  });
});

describe("note message save", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("saveNoteMessage is optimistic and the ack reconciles it", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await engine.saveNoteMessage("1", "milk");
    assert.equal(events.optimistic.length, 1);
    const localId = events.optimistic[0];
    assert.equal(localId.startsWith("local-"), true);
    const calls = linkStub.getSaveNoteMessageCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].noteId, "1");
    assert.equal(calls[0].body, "milk");

    await linkStub.emitSyncMessage({
      type: "note_message_saved",
      client_message_id: calls[0].clientMessageId,
      note_id: "1",
      message_id: "55",
    });

    assert.deepEqual(events.reconciled, [{ localId, id: "55" }]);
    assert.equal(
      (await dbStub.getNoteMessageById("55")).body,
      "milk",
    );
    engine.dispose();
  });

  test("a live push with the same client key reconciles instead of duplicating", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await engine.saveNoteMessage("1", "milk");
    const localId = events.optimistic[0];
    const key = linkStub.getSaveNoteMessageCalls()[0].clientMessageId;

    await linkStub.emitSyncMessage({
      type: "note_message_new",
      message: wireNoteMessage("55", "1", {
        body: "milk",
        client_message_id: key,
      }),
    });

    assert.deepEqual(events.reconciled, [{ localId, id: "55" }]);
    // No duplicate: the push reconciled, it did not append.
    assert.deepEqual(events.noteMessageNew, []);
    assert.deepEqual(
      dbStub.getStoredNoteMessages().map((m) => m.id),
      ["55"],
    );
    engine.dispose();
  });

  test("a failed save keeps the entry for retry; unknown_note drops it", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await engine.saveNoteMessage("1", "milk");
    const localId = events.optimistic[0];
    const key = linkStub.getSaveNoteMessageCalls()[0].clientMessageId;

    await linkStub.emitSyncMessage({
      type: "note_message_failed",
      client_message_id: key,
      code: "internal",
      message: "Try again.",
    });
    assert.equal(events.noteMessageFailed.length, 1);
    assert.equal(events.noteMessageFailed[0].messageId, localId);

    // The retry reuses the same key (the phone dedups on it).
    await engine.retryNoteSave(localId);
    assert.equal(linkStub.getSaveNoteMessageCalls().length, 2);
    assert.equal(
      linkStub.getSaveNoteMessageCalls()[1].clientMessageId,
      key,
    );

    // But a note that no longer exists ends the retry chain.
    await linkStub.emitSyncMessage({
      type: "note_message_failed",
      client_message_id: key,
      code: "unknown_note",
      message: "That note is gone.",
    });
    await engine.retryNoteSave(localId);
    assert.equal(linkStub.getSaveNoteMessageCalls().length, 2);
    engine.dispose();
  });

  test("a blank body is refused without a frame", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await engine.saveNoteMessage("1", "   ");
    assert.deepEqual(events.optimistic, []);
    assert.equal(linkStub.getSaveNoteMessageCalls().length, 0);
    engine.dispose();
  });

  test("a disconnect fails pending saves (the entries stay for retry)", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await engine.saveNoteMessage("1", "milk");
    const localId = events.optimistic[0];

    await engine.handleConnection({ state: "disconnected" });

    assert.equal(events.noteMessageFailed.length, 1);
    assert.equal(events.noteMessageFailed[0].messageId, localId);
    assert.equal(events.noteMessageFailed[0].code, "not_connected");
    // The entry survived: the retry still finds it.
    await engine.retryNoteSave(localId);
    assert.equal(linkStub.getSaveNoteMessageCalls().length, 2);
    engine.dispose();
  });
});

describe("note replies (round 71, item 18)", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  /** The note row a batch needs before its entries land. */
  function seedNote() {
    dbStub.setStoredNotes([
      {
        id: "1",
        title: "Note 1",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
        historyComplete: false,
        minSyncedId: null,
      },
    ]);
  }

  test("a batch resolves a same-batch quote with sender You", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    seedNote();

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: false,
      messages: [
        wireNoteMessage("10", "1", { body: "original entry" }),
        wireNoteMessage("11", "1", {
          body: "replying to the original",
          reply_to_message_id: "10",
        }),
      ],
    });

    const stored = dbStub.getStoredNoteMessages();
    // The quoted entry itself carries no quote.
    assert.equal(stored.find((m) => m.id === "10")?.replyTo, undefined);
    assert.deepEqual(stored.find((m) => m.id === "11")?.replyTo, {
      sender: "You",
      body: "original entry",
    });
    engine.dispose();
  });

  test("a batch resolves a quote from the cache when the original is not in the batch", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    seedNote();
    dbStub.setStoredNoteMessages([
      { id: "10", noteId: "1", body: "cached original", timestamp: 3000 },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: false,
      messages: [
        wireNoteMessage("11", "1", {
          body: "replying to the cached entry",
          reply_to_message_id: "10",
        }),
      ],
    });

    const stored = dbStub.getStoredNoteMessages();
    assert.deepEqual(stored.find((m) => m.id === "11")?.replyTo, {
      sender: "You",
      body: "cached original",
    });
    engine.dispose();
  });

  test("a reply to a missing entry gets the unavailable placeholder", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    seedNote();

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: false,
      messages: [
        wireNoteMessage("11", "1", {
          body: "replying to a deleted entry",
          reply_to_message_id: "99",
        }),
      ],
    });

    const stored = dbStub.getStoredNoteMessages();
    assert.deepEqual(stored.find((m) => m.id === "11")?.replyTo, {
      sender: "",
      body: "Message unavailable",
    });
    engine.dispose();
  });

  test("a live note_message_new resolves its quote", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNoteMessages([
      { id: "10", noteId: "1", body: "live original", timestamp: 3000 },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_message_new",
      message: wireNoteMessage("12", "1", {
        body: "live reply",
        reply_to_message_id: "10",
      }),
    });

    assert.deepEqual(events.noteMessageNew, ["12"]);
    const stored = dbStub.getStoredNoteMessages();
    assert.deepEqual(stored.find((m) => m.id === "12")?.replyTo, {
      sender: "You",
      body: "live original",
    });
    engine.dispose();
  });

  test("saveNoteMessage with a reply sends the quoted id and keeps the snapshot on reconcile", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await engine.saveNoteMessage("1", "reply body", "10", {
      sender: "You",
      body: "original",
    });
    const calls = linkStub.getSaveNoteMessageCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].replyToMessageId, "10");
    // Only the id crosses the wire — never the snapshot.
    assert.equal("replyTo" in calls[0], false);

    await linkStub.emitSyncMessage({
      type: "note_message_saved",
      client_message_id: calls[0].clientMessageId,
      note_id: "1",
      message_id: "55",
    });

    const reconciled = await dbStub.getNoteMessageById("55");
    assert.deepEqual(reconciled?.replyTo, {
      sender: "You",
      body: "original",
    });
    assert.equal(reconciled?.replyToMessageId, "10");
    engine.dispose();
  });

  test("a failed reply save retries with the same quoted id", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await engine.saveNoteMessage("1", "reply body", "10", {
      sender: "You",
      body: "original",
    });
    const localId = events.optimistic[0];
    const key = linkStub.getSaveNoteMessageCalls()[0].clientMessageId;

    await linkStub.emitSyncMessage({
      type: "note_message_failed",
      client_message_id: key,
      code: "internal",
      message: "Try again.",
    });
    await engine.retryNoteSave(localId);

    const calls = linkStub.getSaveNoteMessageCalls();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].replyToMessageId, "10");
    engine.dispose();
  });
});

describe("note actions", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("editNoteMessage sends the frame; a refusal reverts", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const result = await engine.editNoteMessage("1", "7", "edited");
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(linkStub.getEditNoteMessageCalls(), [
      { noteId: "1", messageId: "7", body: "edited" },
    ]);

    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "edit_note_message",
      ok: false,
      note_id: "1",
      message_id: "7",
      code: "unknown_message",
      message: "That entry is gone.",
    });

    assert.equal(events.noteActionReverted.length, 1);
    assert.equal(events.noteActionReverted[0].action, "edit_note_message");
    assert.equal(events.noteActionReverted[0].noteId, "1");
    assert.equal(events.noteActionReverted[0].messageId, "7");
    engine.dispose();
  });

  test("rename / delete / delete-entry send their frames", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    assert.deepEqual(await engine.renameNote("1", "New name"), {
      ok: true,
    });
    assert.deepEqual(await engine.deleteNote("1"), { ok: true });
    assert.deepEqual(await engine.deleteNoteMessage("1", "7"), {
      ok: true,
    });
    assert.deepEqual(linkStub.getRenameNoteCalls(), [
      { noteId: "1", title: "New name" },
    ]);
    assert.deepEqual(linkStub.getDeleteNoteCalls(), [{ noteId: "1" }]);
    assert.deepEqual(linkStub.getDeleteNoteMessageCalls(), [
      { noteId: "1", messageId: "7" },
    ]);
    engine.dispose();
  });

  test("a rename refusal reverts the optimistic rename", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    await engine.renameNote("1", "New name");

    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "rename_note",
      ok: false,
      note_id: "1",
      code: "internal",
      message: "Nope.",
    });

    assert.equal(events.noteActionReverted.length, 1);
    assert.equal(events.noteActionReverted[0].action, "rename_note");
    engine.dispose();
  });

  test("setNoteFlag sends the action; an invoke failure reverts", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    await engine.setNoteFlag("set_note_pin", "1", true);
    assert.deepEqual(linkStub.getNoteActionCalls(), [
      { action: "set_note_pin", noteId: "1", value: true },
    ]);

    linkStub.failNextNoteCommand();
    await engine.setNoteFlag("set_note_archived", "1", true);
    assert.equal(events.noteActionReverted.length, 1);
    assert.equal(
      events.noteActionReverted[0].action,
      "set_note_archived",
    );
    engine.dispose();
  });
});

describe("note gap-fill and fetch-on-open", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("sync_complete gap-fills incomplete notes", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    dbStub.setStoredNotes([
      {
        id: "1",
        title: "Note 1",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
        historyComplete: false,
        minSyncedId: null,
      },
    ]);
    await driveToLive(engine);

    const calls = linkStub.getRequestNoteMessagesCalls();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { noteId: "1", beforeId: "0", limit: 200 });
    engine.dispose();
  });

  test("fetchNoteMessages walks an incomplete note and pushes the thread", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNotes([
      {
        id: "1",
        title: "Note 1",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
        historyComplete: false,
        minSyncedId: null,
      },
    ]);

    await engine.fetchNoteMessages("1");
    assert.equal(linkStub.getRequestNoteMessagesCalls().length, 1);

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: false,
      messages: [wireNoteMessage("10", "1")],
    });

    assert.deepEqual(events.noteThread, [{ noteId: "1", ids: ["10"] }]);
    // A second open does not re-walk: the note is complete now, so
    // it re-pulls only the newest page (the attachment refresh).
    await engine.fetchNoteMessages("1");
    assert.deepEqual(linkStub.getRequestNoteMessagesCalls(), [
      { noteId: "1", beforeId: "0", limit: 200 },
      { noteId: "1", beforeId: "0", limit: 200 },
    ]);
    engine.dispose();
  });

  test("fetchNoteMessages re-pulls the newest page of a complete note and heals a missing .vcf", async () => {
    // Kristin's report: a .vcf added to a note on mobile showed on
    // desktop as an empty bubble with a timestamp, and was missing
    // from the note's Files tab. The live push predated the
    // attachment row on the phone and nothing re-sent it, so the
    // cache holds the entry attachment-less — opening the note
    // must re-pull the newest page, whatever the file type.
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNotes([
      {
        id: "1",
        title: "Note 1",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: 3000,
        lastMessagePreview: "👤 ada.vcf",
        pinned: false,
        archived: false,
        messageCount: 1,
        bubbleColorArgb: null,
        historyComplete: true,
        minSyncedId: "10",
      },
    ]);
    dbStub.setStoredNoteMessages([
      { id: "10", noteId: "1", body: "", timestamp: 3000 },
    ]);

    await engine.fetchNoteMessages("1");
    assert.deepEqual(linkStub.getRequestNoteMessagesCalls(), [
      { noteId: "1", beforeId: "0", limit: 200 },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: true,
      next_before_id: "10",
      messages: [
        wireNoteMessage("10", "1", {
          body: "",
          attachments: [
            {
              id: "3",
              mime_type: "text/x-vcard",
              file_name: "ada.vcf",
              size_bytes: 212,
              width: null,
              height: null,
              duration_ms: null,
            },
          ],
        }),
      ],
    });

    const stored = await dbStub.getNoteMessageById("10");
    assert.deepEqual(
      (stored?.syncAttachments ?? []).map((a) => ({
        id: a.id,
        mimeType: a.mimeType,
        fileName: a.fileName,
        isNote: a.isNote,
      })),
      [
        {
          id: "3",
          mimeType: "text/x-vcard",
          fileName: "ada.vcf",
          isNote: true,
        },
      ],
    );
    // The healed thread reaches React state (thread + Files tab
    // read the same entries), and the walk frontier never moved
    // for a newest-page refresh.
    assert.deepEqual(events.noteThread, [{ noteId: "1", ids: ["10"] }]);
    const note = await dbStub.getNote("1");
    assert.equal(note.historyComplete, true);
    assert.equal(note.minSyncedId, "10");
    engine.dispose();
  });
});

describe("note attachment refresh after a live entry", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  /** Drain queued microtasks (the engine's frame dispatch). */
  async function flush() {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  test("a push that predates its attachments re-pulls the newest page, then once more", async () => {
    // The phone inserts the entry, pushes it, and only then writes
    // the attachment rows — so this push carries no attachments
    // for a captioned entry (any type, any origin device). The
    // engine must re-pull after a delay, land the attachments in
    // the cache + React state, and pull once more for a file
    // still being written at the first pull.
    const events = freshEvents();
    seedSyncedState();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const push = linkStub.emitSyncMessage({
        type: "note_message_new",
        message: wireNoteMessage("10", "1", {
          body: "caption",
          attachments: [],
        }),
      });
      mock.timers.tick(10);
      await push;
      await flush();
      assert.deepEqual(events.noteMessageNew, ["10"]);
      assert.deepEqual(linkStub.getRequestNoteMessagesCalls(), []);

      mock.timers.tick(NOTE_ATTACHMENT_REFRESH_DELAY_MS);
      await flush();
      assert.deepEqual(linkStub.getRequestNoteMessagesCalls(), [
        { noteId: "1", beforeId: "0", limit: 200 },
      ]);

      const batch = linkStub.emitSyncMessage({
        type: "note_messages_batch",
        note_id: "1",
        has_more: false,
        messages: [
          wireNoteMessage("10", "1", {
            body: "caption",
            attachments: [
              {
                id: "3",
                mime_type: "audio/ogg",
                file_name: "voice.ogg",
                size_bytes: 4096,
                width: null,
                height: null,
                duration_ms: 3000,
              },
              {
                id: "4",
                mime_type: "application/pdf",
                file_name: "report.pdf",
                size_bytes: 84000,
                width: null,
                height: null,
                duration_ms: null,
              },
            ],
          }),
        ],
      });
      mock.timers.tick(10);
      await batch;
      await flush();

      const stored = await dbStub.getNoteMessageById("10");
      assert.deepEqual(
        (stored?.syncAttachments ?? []).map((a) => a.mimeType),
        ["audio/ogg", "application/pdf"],
      );
      assert.deepEqual(events.noteThread, [{ noteId: "1", ids: ["10"] }]);

      // The one follow-up pull, for attachments still landing.
      mock.timers.tick(NOTE_ATTACHMENT_REFRESH_RETRY_DELAY_MS);
      await flush();
      assert.equal(linkStub.getRequestNoteMessagesCalls().length, 2);
    } finally {
      mock.timers.reset();
      engine.dispose();
    }
  });
});

describe("note attachment routing", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("requesting a note attachment sends the PREFIXED ids on the wire", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNoteMessages([
      {
        id: "7",
        noteId: "1",
        body: "",
        timestamp: 3000,
        syncAttachments: [
          {
            id: "3",
            messageId: "7",
            mimeType: "image/jpeg",
            sizeBytes: 100,
            fileName: "photo.jpg",
            isNote: true,
          },
        ],
      },
    ]);

    await engine.requestAttachment("3", "7");

    // The phone routes on the `note:` prefix (hub note-attachment
    // ids and MMS attachment ids are independent sequences, so
    // bare ids are ambiguous) — both ids carry it on the wire.
    assert.deepEqual(linkStub.getRequestAttachmentCalls(), [
      { attachmentId: "note:3", messageId: "note:7" },
    ]);
    // End the download cleanly — otherwise its 30 s stall timer (and
    // the retry's) holds the test process open. Chunk frames echo
    // the prefixed id, so the error carries it too.
    await linkStub.emitSyncMessage({
      type: "attachment_error",
      attachment_id: "note:3",
    });
    engine.dispose();
  });
});

describe("note voice attachments (round 60)", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a voice-only note entry keeps its audio attachment through the batch mapping", async () => {
    // Kristin's report: a voice message recorded on mobile for a
    // note showed on desktop as only a bubble with a timestamp.
    // The entry carries a blank body and one audio/3gpp attachment
    // (the phone records AMR-NB in 3GP); the thread renders the
    // voice player off that attachment, so the mapping must carry
    // it through with its duration and the note flag — dropping it
    // leaves exactly the reported timestamp-only bubble.
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNotes([
      {
        id: "1",
        title: "Note 1",
        createdAt: 1,
        updatedAt: 1,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: false,
        archived: false,
        messageCount: 0,
        bubbleColorArgb: null,
        historyComplete: false,
        minSyncedId: null,
      },
    ]);

    await linkStub.emitSyncMessage({
      type: "note_messages_batch",
      note_id: "1",
      has_more: false,
      messages: [
        wireNoteMessage("10", "1", {
          body: "",
          attachments: [
            {
              id: "3",
              mime_type: "audio/3gpp",
              file_name: "Voice message",
              size_bytes: 18300,
              width: null,
              height: null,
              duration_ms: 4000,
            },
          ],
        }),
      ],
    });

    const stored = dbStub.getStoredNoteMessages();
    assert.equal(stored.length, 1);
    assert.equal(stored[0].body, "");
    assert.deepEqual(
      (stored[0].syncAttachments ?? []).map((a) => ({
        id: a.id,
        mimeType: a.mimeType,
        durationMs: a.durationMs,
        isNote: a.isNote,
      })),
      [
        {
          id: "3",
          mimeType: "audio/3gpp",
          durationMs: 4000,
          isNote: true,
        },
      ],
    );
    engine.dispose();
  });

  test("requesting a note voice attachment sends the PREFIXED ids", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);
    dbStub.setStoredNoteMessages([
      {
        id: "7",
        noteId: "1",
        body: "",
        timestamp: 3000,
        syncAttachments: [
          {
            id: "3",
            messageId: "7",
            mimeType: "audio/3gpp",
            sizeBytes: 18300,
            fileName: "Voice message",
            durationMs: 4000,
            isNote: true,
          },
        ],
      },
    ]);

    await engine.requestAttachment("3", "7");

    assert.deepEqual(linkStub.getRequestAttachmentCalls(), [
      { attachmentId: "note:3", messageId: "note:7" },
    ]);
    await linkStub.emitSyncMessage({
      type: "attachment_error",
      attachment_id: "note:3",
    });
    engine.dispose();
  });
});
