/**
 * node:test for the round-35 sticky category in `src/lib/db.ts`
 * (`setStickyCategory` + the `stickyCategory` mapping in
 * `rowToConversation`): the value persists across a round trip, a
 * wire upsert never resets it, and a stray stored value parses to
 * null instead of breaking the tab list. The test exercises the REAL
 * `db.ts` SQL against a real SQLite database in node (see
 * `tests/sync-contacts-db-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/stickyCategoryDb.test.ts
 */
import { register } from "node:module";

register("./sync-contacts-db-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const db = await import("../src/lib/db.ts");
const { getSqliteDb } = await import("./stubs/plugin-sql-sqlite.mjs");

// The production schema, verbatim from `src-tauri/src/db.rs`
// (migration 1: the table; migration 2: the sync-cache columns;
// migration 5: the sticky-category column; migration 7: the E2E
// flag column — `upsertConversations` writes it, so the schema
// needs it even though this test never asserts on it).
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
`;

beforeEach(() => {
  const sqlite = getSqliteDb();
  sqlite.exec("DROP TABLE IF EXISTS conversations");
  sqlite.exec(SCHEMA);
});

function insertConversation(row: {
  id: string;
  title: string;
  stickyCategory?: string | null;
}) {
  getSqliteDb()
    .prepare(
      `INSERT INTO conversations
        (id, title, last_message_at, sticky_category)
        VALUES (?, ?, ?, ?)`,
    )
    .run(row.id, row.title, 1795197000000, row.stickyCategory ?? null);
}

describe("setStickyCategory", () => {
  test("a set value round-trips through getConversation", async () => {
    insertConversation({ id: "conv-1", title: "Unknown" });
    assert.equal(
      (await db.getConversation("conv-1"))?.stickyCategory,
      null,
    );
    await db.setStickyCategory("conv-1", "promotional");
    assert.equal(
      (await db.getConversation("conv-1"))?.stickyCategory,
      "promotional",
    );
  });

  test("clearing with null removes the value", async () => {
    insertConversation({
      id: "conv-1",
      title: "Unknown",
      stickyCategory: "promotional",
    });
    assert.equal(
      (await db.getConversation("conv-1"))?.stickyCategory,
      "promotional",
    );
    await db.setStickyCategory("conv-1", null);
    assert.equal(
      (await db.getConversation("conv-1"))?.stickyCategory,
      null,
    );
  });

  test("a wire upsert never resets the sticky value", async () => {
    insertConversation({
      id: "conv-1",
      title: "Unknown",
      stickyCategory: "promotional",
    });
    await db.upsertConversations([
      {
        id: "conv-1",
        title: "Unknown",
        isGroup: false,
        participants: ["+15551234567"],
        phoneNumber: "+15551234567",
        lastMessage: "just checking in",
        lastMessageAt: 1795197000001,
        unread: 1,
        addresses: ["+15551234567"],
      },
    ]);
    assert.equal(
      (await db.getConversation("conv-1"))?.stickyCategory,
      "promotional",
    );
  });

  test("a stray stored value parses to null", async () => {
    insertConversation({
      id: "conv-1",
      title: "Unknown",
      stickyCategory: "bogus",
    });
    assert.equal(
      (await db.getConversation("conv-1"))?.stickyCategory,
      null,
    );
  });

  test("listConversations carries the sticky value", async () => {
    insertConversation({
      id: "conv-1",
      title: "Unknown",
      stickyCategory: "otp",
    });
    const [found] = await db.listConversations();
    assert.equal(found?.id, "conv-1");
    assert.equal(found?.stickyCategory, "otp");
  });
});
