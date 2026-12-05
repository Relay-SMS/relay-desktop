/**
 * node:test for the E2E phase 2 cache columns in `src/lib/db.ts`
 * (schema v7): the `encrypted` / `decrypt_failed` flags survive a
 * round trip through `relay.db`, a wire upsert overwrites them (the
 * hub owns them — a flip to ENCRYPTED must land, and a re-sync must
 * not leave a stale flag), and rows written before the migration
 * read as false. The test exercises the REAL `db.ts` SQL against a
 * real SQLite database in node (see
 * `tests/sync-contacts-db-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/e2eDb.test.ts
 */
import { register } from "node:module";

register("./sync-contacts-db-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const db = await import("../src/lib/db.ts");
const { getSqliteDb } = await import("./stubs/plugin-sql-sqlite.mjs");

// The production schema, verbatim from `src-tauri/src/db.rs`
// (migration 1: the tables; migration 2: the sync-cache columns;
// migration 5: the sticky-category column; migration 7: the E2E
// flag columns). Migrations 3 and 6 touch other tables only
// (contact_phones, notes), so they are not needed here.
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
  CREATE INDEX IF NOT EXISTS messages_conversation_idx
      ON messages(conversation_id, timestamp);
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
  CREATE INDEX IF NOT EXISTS attachments_message_idx ON attachments(message_id);
  ALTER TABLE conversations ADD COLUMN sticky_category TEXT;
  ALTER TABLE conversations ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN decrypt_failed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN e2e_message_id TEXT;
  ALTER TABLE messages ADD COLUMN edited_at INTEGER;
  ALTER TABLE messages ADD COLUMN edit_revision INTEGER;
  ALTER TABLE messages ADD COLUMN read_at INTEGER; -- schema v14: first-read time for read receipts
`;

// The pre-migration schema (v6): the same tables without the v7
// columns, for the "rows written before the migration read as
// false" test.
const SCHEMA_PRE_V7 = SCHEMA.split("  ALTER TABLE conversations ADD COLUMN encrypted")[0];

function resetDb(schema: string = SCHEMA) {
  const sqlite = getSqliteDb();
  sqlite.exec("DROP TABLE IF EXISTS attachments");
  sqlite.exec("DROP TABLE IF EXISTS messages");
  sqlite.exec("DROP TABLE IF EXISTS conversations");
  sqlite.exec(schema);
}

beforeEach(() => {
  resetDb();
});

function conversation(overrides: Record<string, unknown> = {}) {
  return {
    id: "7",
    title: "Alice",
    isGroup: false,
    participants: ["+33612345678"],
    phoneNumber: "+33612345678",
    lastMessage: "hi",
    lastMessageAt: 1700000000000,
    unread: 0,
    addresses: ["+33612345678"],
    ...overrides,
  };
}

function message(overrides: Record<string, unknown> = {}) {
  return {
    id: "50",
    conversationId: "7",
    body: "hello",
    isOutgoing: false,
    timestamp: 1700000000000,
    status: "sent",
    ...overrides,
  };
}

describe("conversations.encrypted (schema v7)", () => {
  test("round-trips through upsert + read", async () => {
    await db.upsertConversations([conversation({ encrypted: true })]);
    assert.equal((await db.getConversation("7"))?.encrypted, true);
    const listed = await db.listConversations();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].encrypted, true);
  });

  test("defaults to false when the flag is absent", async () => {
    await db.upsertConversations([conversation()]);
    assert.equal((await db.getConversation("7"))?.encrypted, false);
  });

  test("a wire upsert overwrites the flag on a flip", async () => {
    await db.upsertConversations([conversation({ encrypted: false })]);
    assert.equal((await db.getConversation("7"))?.encrypted, false);
    // The peer flips to ENCRYPTED: the `conversation_updated`
    // upsert lands the new flag.
    await db.upsertConversations([conversation({ encrypted: true })]);
    assert.equal((await db.getConversation("7"))?.encrypted, true);
  });

  test("pre-migration rows read as false", async () => {
    resetDb(SCHEMA_PRE_V7);
    getSqliteDb()
      .prepare(
        "INSERT INTO conversations (id, title, last_message_at) VALUES (?, ?, ?)",
      )
      .run("7", "Alice", 1700000000000);
    assert.equal((await db.getConversation("7"))?.encrypted, false);
  });
});

describe("messages.encrypted / decrypt_failed (schema v7)", () => {
  test("round-trip through upsert + read", async () => {
    await db.upsertConversations([conversation()]);
    await db.upsertMessages([
      message({ encrypted: true }),
      message({
        id: "51",
        body: "",
        encrypted: true,
        decryptFailed: true,
      }),
    ]);
    const listed = await db.listMessages("7");
    assert.equal(listed.length, 2);
    assert.equal(listed[0].encrypted, true);
    assert.equal(listed[0].decryptFailed, false);
    assert.equal(listed[1].encrypted, true);
    assert.equal(listed[1].decryptFailed, true);
    assert.equal((await db.getMessageById("51"))?.decryptFailed, true);
  });

  test("default to false when the flags are absent", async () => {
    await db.upsertConversations([conversation()]);
    await db.upsertMessages([message()]);
    const listed = await db.listMessages("7");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].encrypted, false);
    assert.equal(listed[0].decryptFailed, false);
  });

  test("a wire upsert overwrites the flags on re-sync", async () => {
    await db.upsertConversations([conversation()]);
    await db.upsertMessages([message({ encrypted: false })]);
    assert.equal((await db.listMessages("7"))[0].encrypted, false);
    await db.upsertMessages([message({ encrypted: true })]);
    assert.equal((await db.listMessages("7"))[0].encrypted, true);
  });

  test("pre-migration rows read as false", async () => {
    resetDb(SCHEMA_PRE_V7);
    getSqliteDb()
      .prepare(
        "INSERT INTO conversations (id, title, last_message_at) VALUES (?, ?, ?)",
      )
      .run("7", "Alice", 1700000000000);
    getSqliteDb()
      .prepare(
        "INSERT INTO messages (id, conversation_id, body, timestamp) VALUES (?, ?, ?, ?)",
      )
      .run("50", "7", "hello", 1700000000000);
    const listed = await db.listMessages("7");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].encrypted, false);
    assert.equal(listed[0].decryptFailed, false);
  });
});
