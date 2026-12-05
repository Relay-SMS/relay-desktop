/**
 * node:test for the round-50 backup cache functions in `src/lib/db.ts`
 * (insert-ignore, prune-with-restored-flag, flag merge) and the
 * restore importers in `src/lib/backup.ts` — the REAL SQL against a
 * real SQLite database in node (see `tests/sync-contacts-db-hooks.mjs`,
 * registered below — the shared hook file is untouched), with the
 * same fake notes-crypto invoke impl as `tests/notesDb.test.ts`.
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/backupDb.test.ts
 */
import { register } from "node:module";

register("./sync-contacts-db-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const db = await import("../src/lib/db.ts");
const backup = await import("../src/lib/backup.ts");
const { getSqliteDb } = await import("./stubs/plugin-sql-sqlite.mjs");
const { setInvokeImpl } = await import("./stubs/tauri-api-core.mjs");

// The production schema, verbatim from `src-tauri/src/db.rs`
// (v1 + v2 + v5 + v7 + v11 for conversations/messages/attachments;
// v6 + v11 for the notes tables).
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      is_group INTEGER NOT NULL DEFAULT 0,
      last_message TEXT,
      last_message_at INTEGER,
      unread INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE conversations ADD COLUMN thread_id INTEGER;
  ALTER TABLE conversations ADD COLUMN addresses TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE conversations ADD COLUMN display_name TEXT;
  ALTER TABLE conversations ADD COLUMN custom_name TEXT;
  ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversations ADD COLUMN muted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversations ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversations ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversations ADD COLUMN pinned_message_id TEXT;
  ALTER TABLE conversations ADD COLUMN pinned_message_at INTEGER;
  ALTER TABLE conversations ADD COLUMN history_complete INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversations ADD COLUMN min_synced_id TEXT;
  ALTER TABLE conversations ADD COLUMN sticky_category TEXT;
  ALTER TABLE conversations ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversations ADD COLUMN restored INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      body TEXT NOT NULL,
      is_outgoing INTEGER NOT NULL DEFAULT 0,
      timestamp INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'sent'
  );
  CREATE INDEX IF NOT EXISTS messages_conversation_idx
      ON messages(conversation_id, timestamp);
  ALTER TABLE messages ADD COLUMN address TEXT NOT NULL DEFAULT '';
  ALTER TABLE messages ADD COLUMN type TEXT NOT NULL DEFAULT 'sms';
  ALTER TABLE messages ADD COLUMN date_sent INTEGER;
  ALTER TABLE messages ADD COLUMN read INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN error_code INTEGER;
  ALTER TABLE messages ADD COLUMN reply_to_message_id TEXT;
  ALTER TABLE messages ADD COLUMN reaction TEXT;
  ALTER TABLE messages ADD COLUMN reaction_by TEXT;
  ALTER TABLE messages ADD COLUMN reaction_is_own INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN attachments_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN decrypt_failed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN e2e_message_id TEXT;
  ALTER TABLE messages ADD COLUMN edited_at INTEGER;
  ALTER TABLE messages ADD COLUMN edit_revision INTEGER;
  ALTER TABLE messages ADD COLUMN read_at INTEGER; -- schema v14: first-read time for read receipts
  CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id),
      mime_type TEXT NOT NULL,
      file_name TEXT,
      size_bytes INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      duration_ms INTEGER,
      local_path TEXT
  );
  CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_message_at INTEGER,
      last_message_preview TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      bubble_color_argb INTEGER,
      history_complete INTEGER NOT NULL DEFAULT 0,
      min_synced_id TEXT
  );
  ALTER TABLE notes ADD COLUMN restored INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS note_messages (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      attachments_count INTEGER NOT NULL DEFAULT 0,
      edited INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE note_messages ADD COLUMN reply_to_message_id TEXT; -- schema v15: round 71 note replies
  CREATE INDEX IF NOT EXISTS note_messages_note_idx
      ON note_messages(note_id, timestamp);
  CREATE TABLE IF NOT EXISTS note_attachments (
      id TEXT PRIMARY KEY,
      note_message_id TEXT NOT NULL REFERENCES note_messages(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL,
      file_name TEXT,
      size_bytes INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      duration_ms INTEGER,
      local_path TEXT
  );
  CREATE INDEX IF NOT EXISTS note_attachments_message_idx
      ON note_attachments(note_message_id);
`;

/** The fake envelope: `"v1:"` + base64(plaintext) — same as notesDb.test.ts. */
function fakeEncrypt(plaintext) {
  return `v1:${Buffer.from(plaintext, "utf8").toString("base64")}`;
}

function fakeDecrypt(ciphertext) {
  if (typeof ciphertext !== "string" || !ciphertext.startsWith("v1:")) {
    throw new Error("decrypt failed");
  }
  return Buffer.from(ciphertext.slice(3), "base64").toString("utf8");
}

beforeEach(() => {
  const sqlite = getSqliteDb();
  // Children first: `messages` references `conversations` with no
  // cascade, so dropping the parent while rows exist fails the FK
  // check (the notes tables cascade, but the same order is kept
  // for symmetry).
  sqlite.exec("DROP TABLE IF EXISTS attachments");
  sqlite.exec("DROP TABLE IF EXISTS messages");
  sqlite.exec("DROP TABLE IF EXISTS conversations");
  sqlite.exec("DROP TABLE IF EXISTS note_attachments");
  sqlite.exec("DROP TABLE IF EXISTS note_messages");
  sqlite.exec("DROP TABLE IF EXISTS notes");
  sqlite.exec(SCHEMA);
  setInvokeImpl((cmd, args) => {
    if (cmd === "notes_encrypt") return fakeEncrypt(args.plaintext);
    if (cmd === "notes_decrypt") return fakeDecrypt(args.ciphertext);
    if (cmd === "notes_decrypt_many") {
      return args.ciphertexts.map((c) => fakeDecrypt(c));
    }
    throw new Error(`unexpected invoke ${cmd}`);
  });
});

function seedConversation(id, overrides = {}) {
  const row = {
    title: `Conv ${id}`,
    isGroup: 0,
    lastMessage: "",
    lastMessageAt: 1000,
    unread: 0,
    addresses: JSON.stringify(["+16100000001"]),
    restored: 0,
    historyComplete: 0,
    minSyncedId: null,
    ...overrides,
  };
  getSqliteDb()
    .prepare(
      `INSERT INTO conversations
        (id, title, is_group, last_message, last_message_at, unread,
         addresses, restored, history_complete, min_synced_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      row.title,
      row.isGroup,
      row.lastMessage,
      row.lastMessageAt,
      row.unread,
      row.addresses,
      row.restored,
      row.historyComplete,
      row.minSyncedId,
    );
}

function seedMessage(id, conversationId, overrides = {}) {
  const row = {
    body: `msg ${id}`,
    isOutgoing: 0,
    timestamp: 1000,
    status: "sent",
    starred: 0,
    reaction: null,
    attachmentsCount: 0,
    ...overrides,
  };
  getSqliteDb()
    .prepare(
      `INSERT INTO messages
        (id, conversation_id, body, is_outgoing, timestamp, status,
         starred, reaction, attachments_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      conversationId,
      row.body,
      row.isOutgoing,
      row.timestamp,
      row.status,
      row.starred,
      row.reaction,
      row.attachmentsCount,
    );
}

function seedNote(id, overrides = {}) {
  const row = {
    title: "Groceries",
    createdAt: 1000,
    updatedAt: 2000,
    lastMessageAt: 2000,
    lastMessagePreview: "milk",
    messageCount: 1,
    historyComplete: 1,
    restored: 0,
    ...overrides,
  };
  getSqliteDb()
    .prepare(
      `INSERT INTO notes
        (id, title, created_at, updated_at, last_message_at,
         last_message_preview, message_count, history_complete, restored)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      fakeEncrypt(row.title),
      row.createdAt,
      row.updatedAt,
      row.lastMessageAt,
      row.lastMessagePreview === null
        ? null
        : fakeEncrypt(row.lastMessagePreview),
      row.messageCount,
      row.historyComplete,
      row.restored,
    );
}

function seedNoteMessage(id, noteId, overrides = {}) {
  const row = { body: "milk", timestamp: 2000, ...overrides };
  getSqliteDb()
    .prepare(
      `INSERT INTO note_messages (id, note_id, body, timestamp)
        VALUES (?, ?, ?, ?)`,
    )
    .run(id, noteId, fakeEncrypt(row.body), row.timestamp);
}

function seedNoteAttachment(id, messageId, overrides = {}) {
  const row = {
    mimeType: "image/png",
    fileName: "a.png",
    sizeBytes: 4,
    localPath: "attachments/hub/note-1.png",
    ...overrides,
  };
  getSqliteDb()
    .prepare(
      `INSERT INTO note_attachments
        (id, note_message_id, mime_type, file_name, size_bytes, local_path)
        VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, messageId, row.mimeType, row.fileName, row.sizeBytes, row.localPath);
}

function conversationRow(overrides = {}) {
  return {
    id: "7",
    title: "Marie",
    isGroup: false,
    participants: ["Marie"],
    lastMessage: "hello",
    lastMessageAt: 1795197000000,
    unread: 2,
    ...overrides,
  };
}

function messageRow(overrides = {}) {
  return {
    id: "11",
    conversationId: "7",
    body: "hello",
    isOutgoing: false,
    timestamp: 1795197000000,
    status: "sent",
    ...overrides,
  };
}

function noteRow(overrides = {}) {
  return {
    id: "3",
    title: "Groceries",
    createdAt: 1000,
    updatedAt: 2000,
    lastMessageAt: 2000,
    lastMessagePreview: "milk",
    pinned: false,
    archived: false,
    messageCount: 1,
    bubbleColorArgb: null,
    ...overrides,
  };
}

/** A mobile-shaped `.smsbk` payload (see tests/backup.test.ts). */
function mobileSmsPayload(overrides = {}) {
  return {
    header: {
      createdAt: 1795197000000,
      app: "Relay",
      version: 1,
      sourceDeviceId: "deadbeef",
    },
    conversations: [
      {
        id: 7,
        threadId: 42,
        addressesCsv: "+16100000001",
        displayName: "Marie",
        lastMessageAt: 1795197000000,
        lastMessagePreview: "hello",
        unreadCount: 2,
        pinned: true,
        archived: false,
        muted: false,
        inVault: false,
        draft: null,
        notificationChannelId: null,
        bubbleColorArgb: null,
        avatarUri: null,
        customName: "M",
        pinnedMessageId: null,
        pinnedMessageAt: null,
      },
    ],
    messages: [
      {
        id: 11,
        conversationId: 7,
        telephonyUri: "content://sms/11",
        address: "+16100000001",
        body: "hello",
        type: 0,
        direction: 0,
        date: 1795197000000,
        dateSent: 1795196999000,
        read: true,
        starred: true,
        status: 4,
        errorCode: null,
        subId: 1,
        scheduledAt: null,
        attachmentsCount: 1,
        replyToMessageId: null,
        mmsSystemId: null,
        reactionEmoji: "👍",
        sendAttempt: 0,
        hidden: false,
      },
    ],
    ...overrides,
  };
}

function mobileNotesPayload(overrides = {}) {
  return {
    header: { createdAt: 1795197000000, app: "Relay", version: 1 },
    notes: [
      {
        uuid: "11111111-1111-4111-8111-111111111111",
        title: "Groceries",
        createdAt: 1000,
        updatedAt: 2000,
        pinned: false,
        archived: false,
        bubbleColorArgb: null,
      },
    ],
    messages: [
      {
        uuid: "22222222-2222-4222-8222-222222222222",
        noteUuid: "11111111-1111-4111-8111-111111111111",
        body: "milk",
        date: 2000,
      },
    ],
    attachments: [
      {
        uuid: "33333333-3333-4333-8333-333333333333",
        messageUuid: "22222222-2222-4222-8222-222222222222",
        mimeType: "image/png",
        fileName: "list.png",
        sizeBytes: 4,
        width: 10,
        height: 10,
        durationMs: null,
        dataBase64: Buffer.from([1, 2, 3, 4]).toString("base64"),
      },
    ],
    ...overrides,
  };
}

/** The fake attachment store: records the bytes, returns the path. */
function fakeStore() {
  const stored = new Map();
  return {
    stored,
    store: async (uuid, mimeType, plaintext) => {
      stored.set(uuid, { mimeType, plaintext: [...plaintext] });
      return backup.restoredNoteAttachmentPath(uuid, mimeType);
    },
  };
}

describe("pruneConversations with the restored flag", () => {
  test("keeps restored rows, clears the flag for kept ids", async () => {
    seedConversation("1", { restored: 1 });
    seedConversation("2", { restored: 1 });
    seedConversation("3", { restored: 0 });
    seedConversation("4", { restored: 0 });
    seedMessage("m1", "1");
    seedMessage("m2", "2");
    seedMessage("m3", "3");
    seedMessage("m4", "4");
    await db.pruneConversations(["1", "4"]);
    const remaining = (await db.listConversations()).map((c) => c.id);
    assert.deepEqual([...remaining].sort(), ["1", "2", "4"]);
    const byId = new Map(
      (await db.listConversations()).map((c) => [c.id, c]),
    );
    // "1" was claimed by the phone — its flag cleared.
    assert.equal(byId.get("1").restored, false);
    // "2" was not in the snapshot — kept, flag intact.
    assert.equal(byId.get("2").restored, true);
    // The pruned conversation's messages went with it; the kept
    // restored row's messages survived.
    assert.equal((await db.listMessages("3")).length, 0);
    assert.equal((await db.listMessages("2")).length, 1);
  });

  test("an empty keep list wipes only non-restored rows", async () => {
    seedConversation("1", { restored: 1 });
    seedConversation("2", { restored: 0 });
    await db.pruneConversations([]);
    assert.deepEqual(
      (await db.listConversations()).map((c) => c.id),
      ["1"],
    );
  });
});

describe("pruneNotes with the restored flag", () => {
  test("keeps restored notes, clears the flag for kept ids", async () => {
    seedNote("1", { restored: 1 });
    seedNote("2", { restored: 1 });
    seedNote("3", { restored: 0 });
    seedNoteMessage("n1", "1");
    seedNoteMessage("n2", "2");
    seedNoteMessage("n3", "3");
    await db.pruneNotes(["1"]);
    const remaining = (await db.listNotes()).map((n) => n.id);
    assert.deepEqual([...remaining].sort(), ["1", "2"]);
    const byId = new Map((await db.listNotes()).map((n) => [n.id, n]));
    assert.equal(byId.get("1").restored, false);
    assert.equal(byId.get("2").restored, true);
    assert.equal((await db.listNoteMessages("3")).length, 0);
    assert.equal((await db.listNoteMessages("2")).length, 1);
  });

  test("an empty keep list wipes only non-restored notes", async () => {
    seedNote("1", { restored: 1 });
    seedNote("2", { restored: 0 });
    await db.pruneNotes([]);
    assert.deepEqual(
      (await db.listNotes()).map((n) => n.id),
      ["1"],
    );
  });
});

describe("insert-ignore functions", () => {
  test("insertConversationsIgnore counts inserts and never overwrites", async () => {
    assert.equal(
      await db.insertConversationsIgnore([
        conversationRow(),
        conversationRow({ id: "8", title: "Other" }),
      ]),
      2,
    );
    assert.equal(
      await db.insertConversationsIgnore([
        conversationRow({ title: "CHANGED" }),
        conversationRow({ id: "9", title: "Third" }),
      ]),
      1,
    );
    const row = await db.getConversation("7");
    assert.equal(row?.title, "Marie");
  });

  test("insertMessagesIgnore counts inserts and zeroes attachments_count", async () => {
    seedConversation("7");
    const withAttachment = messageRow({
      syncAttachments: [
        {
          id: "a1",
          messageId: "11",
          mimeType: "image/png",
          fileName: null,
          sizeBytes: 10,
          width: null,
          height: null,
          durationMs: null,
          localPath: null,
        },
      ],
    });
    assert.equal(
      await db.insertMessagesIgnore([withAttachment]),
      1,
    );
    assert.equal(await db.insertMessagesIgnore([withAttachment]), 0);
    const rows = await db.listMessages("7");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].syncAttachments?.length ?? 0, 0);
  });

  test("insertNotesIgnore encrypts and never overwrites", async () => {
    assert.equal(await db.insertNotesIgnore([noteRow()]), 1);
    assert.equal(
      await db.insertNotesIgnore([noteRow({ title: "CHANGED" })]),
      0,
    );
    const notes = await db.listNotes();
    assert.equal(notes.length, 1);
    assert.equal(notes[0].title, "Groceries");
  });

  test("insertNoteMessagesIgnore + insertNoteAttachmentsIgnore count inserts", async () => {
    seedNote("3");
    const entry = {
      id: "5",
      noteId: "3",
      body: "milk",
      timestamp: 2000,
    };
    assert.equal(await db.insertNoteMessagesIgnore([entry]), 1);
    assert.equal(await db.insertNoteMessagesIgnore([entry]), 0);
    const attachment = {
      id: "8",
      messageId: "5",
      mimeType: "image/png",
      fileName: "a.png",
      sizeBytes: 4,
      width: null,
      height: null,
      durationMs: null,
      localPath: "attachments/restored/note-8.png",
      isNote: true,
    };
    assert.equal(await db.insertNoteAttachmentsIgnore([attachment]), 1);
    assert.equal(await db.insertNoteAttachmentsIgnore([attachment]), 0);
    const entries = await db.listNoteMessages("3");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].syncAttachments?.length, 1);
  });
});

describe("mergeRestoredMessageFlags", () => {
  test("starred OR-merges; a reaction lands only when the row has none", async () => {
    seedConversation("7");
    seedMessage("1", "7", { starred: 0, reaction: null });
    seedMessage("2", "7", { starred: 1, reaction: "❤️" });
    seedMessage("3", "7", { starred: 0, reaction: null });
    await db.mergeRestoredMessageFlags(
      ["1", "2"],
      [
        { id: "1", reaction: "👍" },
        { id: "2", reaction: "👍" },
      ],
    );
    const rows = new Map(
      (await db.listMessages("7")).map((m) => [m.id, m]),
    );
    assert.equal(rows.get("1").starred, true);
    assert.equal(rows.get("1").reaction, "👍");
    assert.equal(rows.get("2").starred, true);
    assert.equal(rows.get("2").reaction, "❤️");
    assert.equal(rows.get("3").starred, false);
  });
});

describe("mark restored + find existing + attachment paths", () => {
  test("markConversationsRestored / markNotesRestored set the flag", async () => {
    seedConversation("7");
    seedNote("3");
    await db.markConversationsRestored(["7"]);
    await db.markNotesRestored(["3"]);
    await db.markConversationsRestored([]);
    await db.markNotesRestored([]);
    assert.equal((await db.getConversation("7"))?.restored, true);
    assert.equal((await db.getNote("3"))?.restored, true);
  });

  test("findExistingMessageIds / findExistingNoteAttachmentIds", async () => {
    seedConversation("7");
    seedMessage("11", "7");
    seedNote("3");
    seedNoteMessage("5", "3");
    seedNoteAttachment("8", "5");
    assert.deepEqual(
      [...(await db.findExistingMessageIds(["11", "12"]))],
      ["11"],
    );
    assert.deepEqual(
      [...(await db.findExistingNoteAttachmentIds(["8", "9"]))],
      ["8"],
    );
    assert.deepEqual([...(await db.findExistingMessageIds([]))], []);
  });

  test("getNoteAttachmentPaths returns only that note's paths", async () => {
    seedNote("3");
    seedNote("4");
    seedNoteMessage("5", "3");
    seedNoteMessage("6", "4");
    seedNoteAttachment("8", "5", { localPath: "attachments/x/a.png" });
    seedNoteAttachment("9", "6", { localPath: "attachments/x/b.png" });
    seedNoteAttachment("10", "5", { localPath: null });
    assert.deepEqual(await db.getNoteAttachmentPaths("3"), [
      "attachments/x/a.png",
    ]);
  });
});

describe("importSmsBackupPayload", () => {
  test("same-device restore creates flagged rows; re-import is a no-op", async () => {
    const first = await backup.importSmsBackupPayload(mobileSmsPayload());
    assert.deepEqual(first, {
      conversationsReused: 0,
      conversationsCreated: 1,
      messagesImported: 1,
      messagesSkipped: 0,
      messagesWithoutAttachments: 1,
      foreignIds: false,
    });
    const conv = await db.getConversation("7");
    assert.equal(conv?.title, "M");
    assert.equal(conv?.restored, true);
    assert.equal(conv?.historyComplete, false);
    const rows = await db.listMessages("7");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].body, "hello");
    assert.equal(rows[0].starred, true);
    assert.equal(rows[0].reaction, "👍");
    assert.equal(rows[0].status, "read");
    assert.equal(rows[0].syncAttachments?.length ?? 0, 0);

    const second = await backup.importSmsBackupPayload(mobileSmsPayload());
    assert.deepEqual(second, {
      conversationsReused: 1,
      conversationsCreated: 0,
      messagesImported: 0,
      messagesSkipped: 1,
      messagesWithoutAttachments: 0,
      foreignIds: false,
    });
    assert.equal((await db.listMessages("7")).length, 1);
  });

  test("foreign restore namespaces every id and stays local-only", async () => {
    seedConversation("7", {
      addresses: JSON.stringify(["+19999999999"]),
    });
    const result = await backup.importSmsBackupPayload(mobileSmsPayload());
    assert.equal(result.foreignIds, true);
    assert.equal(result.conversationsCreated, 1);
    assert.equal(result.messagesImported, 1);
    const restored = await db.getConversation("restored:7");
    assert.equal(restored?.restored, true);
    assert.equal(restored?.historyComplete, true);
    assert.equal((await db.listMessages("restored:7")).length, 1);
    // The live row is untouched.
    assert.equal((await db.getConversation("7"))?.restored, false);
    assert.equal((await db.listMessages("7")).length, 0);
  });

  test("merges flags onto existing rows; skips hidden rows and orphans", async () => {
    seedConversation("7");
    seedMessage("11", "7", { starred: 0, reaction: null });
    const payload = mobileSmsPayload({
      messages: [
        ...mobileSmsPayload().messages,
        {
          ...mobileSmsPayload().messages[0],
          id: 12,
          hidden: true,
        },
        {
          ...mobileSmsPayload().messages[0],
          id: 13,
          conversationId: 999,
          hidden: false,
        },
      ],
    });
    const result = await backup.importSmsBackupPayload(payload);
    assert.equal(result.messagesImported, 0);
    // Existing + hidden + orphan.
    assert.equal(result.messagesSkipped, 3);
    const rows = await db.listMessages("7");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].starred, true);
    assert.equal(rows[0].reaction, "👍");
  });
});

describe("importNotesBackupPayload", () => {
  test("creates a flagged note with its entries + attachment files", async () => {
    const { stored, store } = fakeStore();
    const result = await backup.importNotesBackupPayload(
      mobileNotesPayload(),
      store,
    );
    assert.deepEqual(result, {
      notesReused: 0,
      notesCreated: 1,
      messagesImported: 1,
      messagesSkipped: 0,
      attachmentsImported: 1,
      attachmentsSkipped: 0,
    });
    const note = await db.getNote("11111111-1111-4111-8111-111111111111");
    assert.equal(note?.title, "Groceries");
    assert.equal(note?.restored, true);
    assert.equal(note?.historyComplete, true);
    assert.equal(note?.lastMessagePreview, "milk");
    const entries = await db.listNoteMessages(
      "11111111-1111-4111-8111-111111111111",
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0].body, "milk");
    assert.equal(entries[0].syncAttachments?.length, 1);
    assert.equal(
      entries[0].syncAttachments?.[0].localPath,
      "attachments/restored/note-33333333-3333-4333-8333-333333333333.png",
    );
    assert.deepEqual(
      stored.get("33333333-3333-4333-8333-333333333333"),
      { mimeType: "image/png", plaintext: [1, 2, 3, 4] },
    );

    // Re-import is a no-op: the restored note twins itself.
    const second = await backup.importNotesBackupPayload(
      mobileNotesPayload(),
      store,
    );
    assert.deepEqual(second, {
      notesReused: 1,
      notesCreated: 0,
      messagesImported: 0,
      messagesSkipped: 1,
      attachmentsImported: 0,
      attachmentsSkipped: 1,
    });
  });

  test("twin note: imports only entries the phone hasn't delivered", async () => {
    // A synced note with the same title + createdAt and a complete
    // history — the backup entry is already here, so it skips.
    seedNote("3", { historyComplete: 1 });
    seedNoteMessage("5", "3", { body: "milk", timestamp: 2000 });
    const { store } = fakeStore();
    const result = await backup.importNotesBackupPayload(
      mobileNotesPayload(),
      store,
    );
    assert.deepEqual(result, {
      notesReused: 1,
      notesCreated: 0,
      messagesImported: 0,
      messagesSkipped: 1,
      attachmentsImported: 0,
      attachmentsSkipped: 1,
    });
    assert.equal((await db.listNotes()).length, 1);
    assert.equal((await db.listNoteMessages("3")).length, 1);
  });

  test("twin note with incomplete history skips new entries too", async () => {
    // The phone may still deliver this entry under its Room id —
    // importing it now would duplicate it.
    seedNote("3", { historyComplete: 0 });
    const { store } = fakeStore();
    const result = await backup.importNotesBackupPayload(
      mobileNotesPayload(),
      store,
    );
    assert.equal(result.notesReused, 1);
    assert.equal(result.messagesImported, 0);
    assert.equal(result.messagesSkipped, 1);
    assert.equal((await db.listNoteMessages("3")).length, 0);
  });

  test("a corrupt attachment fails before any row is written", async () => {
    const payload = mobileNotesPayload({
      attachments: [
        {
          ...mobileNotesPayload().attachments[0],
          dataBase64: "!!!not-base64!!!",
        },
      ],
    });
    const { store } = fakeStore();
    await assert.rejects(
      () => backup.importNotesBackupPayload(payload, store),
      /invalid payload/,
    );
    assert.equal((await db.listNotes()).length, 0);
  });
});
