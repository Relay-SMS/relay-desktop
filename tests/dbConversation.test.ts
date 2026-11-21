/**
 * node:test for the single-conversation cache lookup in
 * `src/lib/db.ts` (`getConversation`): the notification path uses it
 * when a live `message_new` arrives for a thread React hasn't listed
 * yet — the row is already persisted (frames dispatch in order), so
 * the lookup resolves the thread instead of skipping the popup. The
 * test exercises the REAL `db.ts` SQL against a real SQLite database
 * in node (see `tests/sync-contacts-db-hooks.mjs`, registered below
 * — the shared hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/dbConversation.test.ts
 */
import { register } from "node:module";

register("./sync-contacts-db-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const db = await import("../src/lib/db.ts");
const { getSqliteDb } = await import("./stubs/plugin-sql-sqlite.mjs");

// The production schema, verbatim from `src-tauri/src/db.rs`
// (migration 1: the table; migration 2: the sync-cache columns).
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
`;

beforeEach(() => {
  const sqlite = getSqliteDb();
  sqlite.exec("DROP TABLE IF EXISTS conversations");
  sqlite.exec(SCHEMA);
});

function insertConversation(row: {
  id: string;
  title: string;
  isGroup?: boolean;
  lastMessage?: string;
  unread?: number;
  addresses?: string[];
  muted?: boolean;
}) {
  getSqliteDb()
    .prepare(
      `INSERT INTO conversations
        (id, title, is_group, last_message, last_message_at, unread, addresses, muted)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.title,
      row.isGroup ? 1 : 0,
      row.lastMessage ?? null,
      1795197000000,
      row.unread ?? 0,
      JSON.stringify(row.addresses ?? []),
      row.muted ? 1 : 0,
    );
}

describe("getConversation", () => {
  test("returns the mapped row for an existing 1:1 id", async () => {
    insertConversation({
      id: "conv-otp",
      title: "72995",
      lastMessage: "Your code is 482913",
      unread: 1,
      addresses: ["72995"],
    });
    const found = await db.getConversation("conv-otp");
    assert.notEqual(found, null);
    assert.equal(found?.id, "conv-otp");
    assert.equal(found?.title, "72995");
    assert.equal(found?.isGroup, false);
    assert.equal(found?.phoneNumber, "72995");
    assert.equal(found?.lastMessage, "Your code is 482913");
    assert.equal(found?.unread, 1);
    assert.equal(found?.muted, false);
  });

  test("returns null for a missing id", async () => {
    insertConversation({ id: "conv-1", title: "Someone" });
    assert.equal(await db.getConversation("conv-missing"), null);
  });

  test("a group row has no phoneNumber", async () => {
    insertConversation({
      id: "conv-group",
      title: "Family",
      isGroup: true,
      lastMessage: "See you Sunday",
      unread: 2,
      addresses: ["+15550142001", "+15550142002"],
    });
    const found = await db.getConversation("conv-group");
    assert.equal(found?.isGroup, true);
    assert.equal(found?.phoneNumber, undefined);
    assert.deepEqual(found?.participants, [
      "+15550142001",
      "+15550142002",
    ]);
  });
});
