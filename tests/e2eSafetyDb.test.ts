/**
 * node:test for the round-42 E2E cache tables in `src/lib/db.ts`
 * (schema v8, v10 for the `e2e_notices.subject` column): the
 * `e2e_peers` / `e2e_notices` tables round-trip
 * through the replace + list accessors, a wholesale replace drops
 * rows the phone no longer lists, and `wipeCache` clears both
 * tables. The test exercises the REAL `db.ts` SQL against a real
 * SQLite database in node (see `tests/sync-contacts-db-hooks.mjs`,
 * registered below — the shared hook file is untouched). Run with
 * plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/e2eSafetyDb.test.ts
 */
import { register } from "node:module";

register("./sync-contacts-db-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const db = await import("../src/lib/db.ts");
const { getSqliteDb } = await import("./stubs/plugin-sql-sqlite.mjs");

// The production schema, verbatim from `src-tauri/src/db.rs` — the
// tables `wipeCache` deletes from (migrations 1, 2, 3, 6) plus the
// round-42 E2E tables (migration 8) and the round-49 `subject`
// column on `e2e_notices` (migration 10). The v4/v5/v7 columns
// touch other concerns and are not needed here.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      is_group INTEGER NOT NULL DEFAULT 0,
      last_message TEXT,
      last_message_at INTEGER,
      unread INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      body TEXT NOT NULL,
      is_outgoing INTEGER NOT NULL DEFAULT 0,
      timestamp INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'sent'
  );
  CREATE TABLE IF NOT EXISTS linked_devices (
      device_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      display_name TEXT NOT NULL,
      public_key TEXT NOT NULL,
      linked_at INTEGER NOT NULL,
      last_seen INTEGER
  );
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
  CREATE TABLE IF NOT EXISTS sync_state (
      hub_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      global_last_message_id TEXT NOT NULL DEFAULT '0',
      initial_sync_done INTEGER NOT NULL DEFAULT 0,
      last_sync_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS contact_phones (
      number TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      has_photo INTEGER NOT NULL DEFAULT 0,
      photo_updated_at INTEGER,
      avatar_local_path TEXT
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
  CREATE TABLE IF NOT EXISTS note_messages (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      attachments_count INTEGER NOT NULL DEFAULT 0,
      edited INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE note_messages ADD COLUMN reply_to_message_id TEXT; -- schema v15: round 71 note replies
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
  CREATE TABLE IF NOT EXISTS e2e_peers (
      address TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      safety_number TEXT,
      verified INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS e2e_notices (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      date INTEGER NOT NULL,
      subject TEXT
  );
  CREATE INDEX IF NOT EXISTS e2e_notices_conversation_idx
      ON e2e_notices(conversation_id, date);
`;

const NUMBER = "12345 67890 12345 67890 12345 67890 12345 67890 12345 67890 12345 67890";

function resetDb() {
  const sqlite = getSqliteDb();
  sqlite.exec("DROP TABLE IF EXISTS e2e_notices");
  sqlite.exec("DROP TABLE IF EXISTS e2e_peers");
  sqlite.exec("DROP TABLE IF EXISTS note_attachments");
  sqlite.exec("DROP TABLE IF EXISTS note_messages");
  sqlite.exec("DROP TABLE IF EXISTS notes");
  sqlite.exec("DROP TABLE IF EXISTS contact_phones");
  sqlite.exec("DROP TABLE IF EXISTS sync_state");
  sqlite.exec("DROP TABLE IF EXISTS attachments");
  sqlite.exec("DROP TABLE IF EXISTS messages");
  sqlite.exec("DROP TABLE IF EXISTS conversations");
  sqlite.exec("DROP TABLE IF EXISTS linked_devices");
  sqlite.exec(SCHEMA);
}

beforeEach(() => {
  resetDb();
});

describe("e2e_peers (schema v8)", () => {
  test("round-trips through replace + list, safety number verbatim", async () => {
    await db.replaceE2ePeers([
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
      {
        address: "+33622222222",
        state: "probing",
        safetyNumber: null,
        verified: false,
      },
    ]);
    assert.deepEqual(await db.listE2ePeers(), [
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
      {
        address: "+33622222222",
        state: "probing",
        safetyNumber: null,
        verified: false,
      },
    ]);
  });

  test("a wholesale replace drops removed peers and updates kept ones", async () => {
    await db.replaceE2ePeers([
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: false,
      },
      {
        address: "+33699999999",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
    ]);
    await db.replaceE2ePeers([
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
    ]);
    assert.deepEqual(await db.listE2ePeers(), [
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
    ]);
  });

  test("replacing with an empty set empties the table", async () => {
    await db.replaceE2ePeers([
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
    ]);
    await db.replaceE2ePeers([]);
    assert.deepEqual(await db.listE2ePeers(), []);
  });

  test("an unknown stored state reads as unknown", async () => {
    getSqliteDb()
      .prepare(
        "INSERT INTO e2e_peers (address, state, safety_number, verified) VALUES (?, ?, ?, ?)",
      )
      .run("+33611111111", "quantum", null, 0);
    assert.deepEqual(await db.listE2ePeers(), [
      {
        address: "+33611111111",
        state: "unknown",
        safetyNumber: null,
        verified: false,
      },
    ]);
  });
});

describe("e2e_notices (schema v10)", () => {
  test("round-trips through replace + list, oldest first", async () => {
    await db.replaceE2eNotices([
      { id: "9", conversationId: "7", kind: "key_changed", date: 2000 },
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
      { id: "5", conversationId: "8", kind: "deactivated", date: 1500 },
    ]);
    assert.deepEqual(await db.listE2eNotices(), [
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
      { id: "5", conversationId: "8", kind: "deactivated", date: 1500 },
      { id: "9", conversationId: "7", kind: "key_changed", date: 2000 },
    ]);
  });

  test("round 49: group notices round-trip with their subject", async () => {
    await db.replaceE2eNotices([
      { id: "1", conversationId: "7", kind: "group_activated", date: 1000 },
      {
        id: "2",
        conversationId: "7",
        kind: "group_deactivated",
        date: 2000,
        subject: "6105551234",
      },
      {
        id: "3",
        conversationId: "7",
        kind: "group_key_changed_verified",
        date: 3000,
        subject: "6105555678",
      },
    ]);
    assert.deepEqual(await db.listE2eNotices(), [
      { id: "1", conversationId: "7", kind: "group_activated", date: 1000 },
      {
        id: "2",
        conversationId: "7",
        kind: "group_deactivated",
        date: 2000,
        subject: "6105551234",
      },
      {
        id: "3",
        conversationId: "7",
        kind: "group_key_changed_verified",
        date: 3000,
        subject: "6105555678",
      },
    ]);
  });

  test("round 49: a NULL subject (pre-migration row) reads as absent", async () => {
    // A row written before the v10 migration has NULL in the
    // subject column — it reads back with no subject key at all,
    // so the renderer falls back to subject-less wording.
    getSqliteDb()
      .prepare(
        "INSERT INTO e2e_notices (id, conversation_id, kind, date, subject) VALUES (?, ?, ?, ?, ?)",
      )
      .run("2", "7", "group_deactivated", 2000, null);
    assert.deepEqual(await db.listE2eNotices(), [
      { id: "2", conversationId: "7", kind: "group_deactivated", date: 2000 },
    ]);
  });

  test("listE2eNoticesForConversation filters to one thread", async () => {
    await db.replaceE2eNotices([
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
      { id: "5", conversationId: "8", kind: "deactivated", date: 1500 },
    ]);
    assert.deepEqual(await db.listE2eNoticesForConversation("7"), [
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
    ]);
    assert.deepEqual(await db.listE2eNoticesForConversation("missing"), []);
  });

  test("a wholesale replace drops removed notices", async () => {
    await db.replaceE2eNotices([
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
      { id: "99", conversationId: "7", kind: "activated", date: 500 },
    ]);
    await db.replaceE2eNotices([
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
    ]);
    assert.deepEqual(await db.listE2eNotices(), [
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
    ]);
  });

  test("an unknown stored kind reads as activated", async () => {
    getSqliteDb()
      .prepare(
        "INSERT INTO e2e_notices (id, conversation_id, kind, date) VALUES (?, ?, ?, ?)",
      )
      .run("8", "7", "rekeyed", 1000);
    assert.deepEqual(await db.listE2eNotices(), [
      { id: "8", conversationId: "7", kind: "activated", date: 1000 },
    ]);
  });
});

describe("wipeCache clears the E2E tables", () => {
  test("both tables empty after a wipe", async () => {
    await db.replaceE2ePeers([
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
    ]);
    await db.replaceE2eNotices([
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
    ]);
    await db.wipeCache("hub-1");
    assert.deepEqual(await db.listE2ePeers(), []);
    assert.deepEqual(await db.listE2eNotices(), []);
  });
});
