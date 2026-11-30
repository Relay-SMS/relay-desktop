/**
 * node:test for the round-36 notes cache functions in `src/lib/db.ts`:
 * the REAL SQL against a real SQLite database in node (see
 * `tests/sync-contacts-db-hooks.mjs`, registered below — the shared
 * hook file is untouched), with a fake notes-crypto invoke impl
 * (a reversible `"v1:" + base64` envelope — NOT real AES, just enough
 * to prove the encrypt-on-write / decrypt-on-read boundary and the
 * tamper fallback). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/notesDb.test.ts
 */
import { register } from "node:module";

register("./sync-contacts-db-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const db = await import("../src/lib/db.ts");
const { getSqliteDb } = await import("./stubs/plugin-sql-sqlite.mjs");
const { setInvokeImpl } = await import("./stubs/tauri-api-core.mjs");

// The production schema, verbatim from `src-tauri/src/db.rs`
// (migration 6: the notes tables; migration 11: the `restored`
// flag on notes; migration 15: `reply_to_message_id` on
// note_messages for round-71 note replies; `sync_state` carries
// the note cursor — its v1 shape is inlined here, the notes tests
// only need the cursor column).
const SCHEMA = `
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
  CREATE TABLE IF NOT EXISTS sync_state (
      hub_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      global_last_message_id TEXT NOT NULL DEFAULT '0',
      initial_sync_done INTEGER NOT NULL DEFAULT 0,
      last_sync_at INTEGER,
      note_last_message_id TEXT NOT NULL DEFAULT '0'
  );
`;

/** The fake envelope: `"v1:"` + base64(plaintext). */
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
  sqlite.exec("DROP TABLE IF EXISTS notes");
  sqlite.exec("DROP TABLE IF EXISTS note_messages");
  sqlite.exec("DROP TABLE IF EXISTS note_attachments");
  sqlite.exec("DROP TABLE IF EXISTS sync_state");
  sqlite.exec(SCHEMA);
  // The Rust batch decrypt fails the whole batch on one bad envelope
  // (the TS layer then retries per item) — the fake mirrors that.
  setInvokeImpl((cmd, args) => {
    if (cmd === "notes_encrypt") return fakeEncrypt(args.plaintext);
    if (cmd === "notes_decrypt") return fakeDecrypt(args.ciphertext);
    if (cmd === "notes_decrypt_many") {
      return args.ciphertexts.map((c) => fakeDecrypt(c));
    }
    throw new Error(`unexpected invoke ${cmd}`);
  });
});

function note(id, overrides = {}) {
  return {
    id,
    title: `Note ${id}`,
    createdAt: 1000,
    updatedAt: 2000,
    lastMessageAt: 2000,
    lastMessagePreview: "hello",
    pinned: false,
    archived: false,
    messageCount: 1,
    bubbleColorArgb: null,
    ...overrides,
  };
}

function noteMessage(id, noteId, overrides = {}) {
  return {
    id,
    noteId,
    body: `entry ${id}`,
    timestamp: 3000,
    ...overrides,
  };
}

/** A complete `SyncAttachment` (the wire mapper always sets every field). */
function noteAttachment(id, messageId, overrides = {}) {
  return {
    id,
    messageId,
    mimeType: "image/jpeg",
    fileName: null,
    sizeBytes: 100,
    width: null,
    height: null,
    durationMs: null,
    localPath: null,
    isNote: true,
    ...overrides,
  };
}

describe("notes upsert + read", () => {
  test("titles and previews are ciphertext at rest, plaintext on read", async () => {
    await db.upsertNotes([note("1", { title: "Secret title" })]);

    const raw = getSqliteDb()
      .prepare("SELECT title, last_message_preview FROM notes WHERE id = ?")
      .get("1");
    assert.equal(raw.title.includes("Secret title"), false);
    assert.equal(raw.title.startsWith("v1:"), true);
    assert.equal(raw.last_message_preview.startsWith("v1:"), true);

    const found = await db.getNote("1");
    assert.equal(found?.title, "Secret title");
    assert.equal(found?.lastMessagePreview, "hello");
  });

  test("a null preview stays null (it is not ciphertext)", async () => {
    await db.upsertNotes([note("1", { lastMessagePreview: null })]);
    const found = await db.getNote("1");
    assert.equal(found?.lastMessagePreview, null);
  });

  test("listNotes returns plaintext titles, most recent first", async () => {
    await db.upsertNotes([
      note("1", { title: "Older", lastMessageAt: 100 }),
      note("2", { title: "Newer", lastMessageAt: 200 }),
    ]);
    const notes = await db.listNotes();
    assert.deepEqual(
      notes.map((n) => n.title),
      ["Newer", "Older"],
    );
  });

  test("an upsert never resets the walk frontier", async () => {
    await db.upsertNotes([note("1")]);
    await db.setNoteFrontier("1", "10", true);
    // A fresh snapshot row for the same note (no frontier fields).
    await db.upsertNotes([note("1", { title: "Refreshed" })]);
    const found = await db.getNote("1");
    assert.equal(found?.title, "Refreshed");
    assert.equal(found?.historyComplete, true);
    assert.equal(found?.minSyncedId, "10");
  });

  test("a tampered row degrades to the placeholder, not the whole list", async () => {
    await db.upsertNotes([
      note("1", { title: "Readable" }),
      note("2", { title: "Also readable" }),
    ]);
    // Corrupt one title in place (a lost key / a torn write).
    getSqliteDb()
      .prepare("UPDATE notes SET title = 'garbage-not-an-envelope' WHERE id = ?")
      .run("2");
    const notes = await db.listNotes();
    const byId = Object.fromEntries(notes.map((n) => [n.id, n.title]));
    assert.equal(byId["1"], "Readable");
    assert.equal(byId["2"], "This note couldn't be decrypted.");
  });
});

describe("note messages", () => {
  test("bodies are ciphertext at rest, plaintext on read, oldest first", async () => {
    await db.upsertNotes([note("1")]);
    await db.upsertNoteMessages([
      noteMessage("11", "1", { body: "second", timestamp: 3001 }),
      noteMessage("10", "1", { body: "first", timestamp: 3000 }),
    ]);

    const raw = getSqliteDb()
      .prepare("SELECT body FROM note_messages WHERE id = ?")
      .get("10");
    assert.equal(raw.body.includes("first"), false);

    const messages = await db.listNoteMessages("1");
    assert.deepEqual(
      messages.map((m) => m.body),
      ["first", "second"],
    );
    assert.equal(await db.countNoteMessages("1"), 2);
  });

  test("the edited flag persists and reads back", async () => {
    await db.upsertNotes([note("1")]);
    await db.upsertNoteMessages([
      noteMessage("10", "1", { body: "edited entry", edited: true }),
      noteMessage("11", "1", { body: "plain entry" }),
    ]);

    const messages = await db.listNoteMessages("1");
    assert.equal(messages[0].edited, true);
    assert.equal(messages[1].edited, undefined);

    // An edit broadcast re-upserts the row with the flag set.
    await db.upsertNoteMessages([
      noteMessage("11", "1", { body: "plain entry, revised", edited: true }),
    ]);
    const revised = await db.getNoteMessageById("11");
    assert.equal(revised?.edited, true);
    assert.equal(revised?.body, "plain entry, revised");
  });

  test("the reply link persists and reads back (round 71, item 18)", async () => {
    await db.upsertNotes([note("1")]);
    await db.upsertNoteMessages([
      noteMessage("10", "1", { body: "original entry" }),
      noteMessage("11", "1", {
        body: "replying to the original",
        replyToMessageId: "10",
      }),
      noteMessage("12", "1", { body: "no reply here" }),
    ]);

    const messages = await db.listNoteMessages("1");
    assert.equal(messages[1].replyToMessageId, "10");
    assert.equal(messages[2].replyToMessageId, undefined);

    const found = await db.getNoteMessageById("11");
    assert.equal(found?.replyToMessageId, "10");
  });

  test("attachments ride along and group under their message", async () => {
    await db.upsertNotes([note("1")]);
    await db.upsertNoteMessages([
      noteMessage("10", "1", {
        body: "",
        syncAttachments: [
          noteAttachment("3", "10", {
            fileName: "photo.jpg",
            width: 800,
            height: 600,
          }),
        ],
      }),
    ]);

    const messages = await db.listNoteMessages("1");
    assert.equal(messages[0].syncAttachments?.length, 1);
    assert.equal(messages[0].syncAttachments?.[0].id, "3");
    assert.equal(messages[0].syncAttachments?.[0].isNote, true);
    assert.equal(messages[0].syncAttachments?.[0].fileName, "photo.jpg");

    const byId = await db.getNoteMessageById("10");
    assert.equal(byId?.syncAttachments?.[0].mimeType, "image/jpeg");
  });

  test("a metadata-only upsert never clobbers a stored local path", async () => {
    await db.upsertNotes([note("1")]);
    await db.upsertNoteMessages([
      noteMessage("10", "1", {
        syncAttachments: [noteAttachment("3", "10")],
      }),
    ]);
    await db.setNoteAttachmentLocalPath("3", "attachments/hub/note-3.jpg");
    // The phone re-sends the metadata (no path — it never knows it).
    await db.upsertNoteAttachments([noteAttachment("3", "10")]);
    const byId = await db.getNoteMessageById("10");
    assert.equal(
      byId?.syncAttachments?.[0].localPath,
      "attachments/hub/note-3.jpg",
    );
  });

  test("listAllNoteMessages groups by note, oldest first", async () => {
    await db.upsertNotes([note("1"), note("2")]);
    await db.upsertNoteMessages([
      noteMessage("10", "1", { timestamp: 3000 }),
      noteMessage("11", "1", { timestamp: 3001 }),
      noteMessage("20", "2", { timestamp: 3000 }),
    ]);
    const all = await db.listAllNoteMessages();
    assert.deepEqual(Object.keys(all).sort(), ["1", "2"]);
    assert.deepEqual(
      all["1"].map((m) => m.id),
      ["10", "11"],
    );
    assert.deepEqual(
      all["2"].map((m) => m.id),
      ["20"],
    );
  });
});

describe("note deletes + prune + frontier", () => {
  test("deleteNote removes the note, its messages, and its attachments", async () => {
    await db.upsertNotes([note("1"), note("2")]);
    await db.upsertNoteMessages([
      noteMessage("10", "1", {
        syncAttachments: [noteAttachment("3", "10", { sizeBytes: 1 })],
      }),
      noteMessage("20", "2"),
    ]);
    await db.deleteNote("1");
    assert.equal(await db.getNote("1"), null);
    assert.equal(await db.getNoteMessageById("10"), null);
    assert.equal((await db.listNotes()).length, 1);
    assert.equal(
      getSqliteDb()
        .prepare("SELECT COUNT(*) AS n FROM note_attachments")
        .get().n,
      0,
    );
  });

  test("deleteNoteMessage removes one entry and its attachments", async () => {
    await db.upsertNotes([note("1")]);
    await db.upsertNoteMessages([
      noteMessage("10", "1", {
        syncAttachments: [noteAttachment("3", "10", { sizeBytes: 1 })],
      }),
      noteMessage("11", "1"),
    ]);
    await db.deleteNoteMessage("1", "10");
    assert.equal(await db.getNoteMessageById("10"), null);
    assert.equal((await db.listNoteMessages("1")).length, 1);
    // The other note's entry is untouched (the note_id guard).
    await db.deleteNoteMessage("2", "11");
    assert.equal((await db.listNoteMessages("1")).length, 1);
  });

  test("pruneNotes keeps only the snapshot ids", async () => {
    await db.upsertNotes([note("1"), note("2"), note("3")]);
    await db.upsertNoteMessages([
      noteMessage("10", "1"),
      noteMessage("20", "2"),
      noteMessage("30", "3"),
    ]);
    await db.pruneNotes(["1", "3"]);
    assert.deepEqual(
      (await db.listNotes()).map((n) => n.id),
      ["1", "3"],
    );
    assert.equal(await db.getNoteMessageById("20"), null);
    assert.equal((await db.getNoteMessageById("30"))?.id, "30");
  });

  test("pruneNotes with an empty keep list wipes everything", async () => {
    await db.upsertNotes([note("1")]);
    await db.upsertNoteMessages([noteMessage("10", "1")]);
    await db.pruneNotes([]);
    assert.deepEqual(await db.listNotes(), []);
    assert.deepEqual(await db.listAllNoteMessages(), {});
  });

  test("setNoteFrontier advances the walk frontier", async () => {
    await db.upsertNotes([note("1")]);
    await db.setNoteFrontier("1", "10", false);
    let found = await db.getNote("1");
    assert.equal(found?.minSyncedId, "10");
    assert.equal(found?.historyComplete, false);
    await db.setNoteFrontier("1", "5", true);
    found = await db.getNote("1");
    assert.equal(found?.minSyncedId, "5");
    assert.equal(found?.historyComplete, true);
  });

  test("updateNoteFields encrypts the title patch", async () => {
    await db.upsertNotes([note("1", { title: "Before" })]);
    await db.updateNoteFields("1", { title: "After", pinned: true });
    const raw = getSqliteDb()
      .prepare("SELECT title, pinned FROM notes WHERE id = ?")
      .get("1");
    assert.equal(raw.title.includes("After"), false);
    assert.equal(raw.pinned, 1);
    assert.equal((await db.getNote("1"))?.title, "After");
    assert.equal((await db.getNote("1"))?.pinned, true);
  });

  test("updateNoteMessageFields encrypts the edited body", async () => {
    await db.upsertNotes([note("1")]);
    await db.upsertNoteMessages([noteMessage("10", "1", { body: "before" })]);
    await db.updateNoteMessageFields("10", { body: "after" });
    assert.equal((await db.getNoteMessageById("10"))?.body, "after");
  });
});

describe("note sync cursor", () => {
  test("saveSyncState / getSyncState round-trip the note cursor", async () => {
    await db.saveSyncState({
      hubId: "hub-1",
      mode: "full",
      globalLastMessageId: "5",
      noteLastMessageId: "42",
      initialSyncDone: true,
      lastSyncAt: null,
    });
    const state = await db.getSyncState("hub-1");
    assert.equal(state?.noteLastMessageId, "42");
    assert.equal(state?.globalLastMessageId, "5");
  });

  test("a state row without the note cursor reads as '0'", async () => {
    // An install from before migration 6 (the column defaults to '0').
    getSqliteDb()
      .prepare(
        "INSERT INTO sync_state (hub_id, mode, global_last_message_id, initial_sync_done) VALUES (?, ?, ?, ?)",
      )
      .run("hub-1", "full", "5", 1);
    const state = await db.getSyncState("hub-1");
    assert.equal(state?.noteLastMessageId, "0");
  });
});
