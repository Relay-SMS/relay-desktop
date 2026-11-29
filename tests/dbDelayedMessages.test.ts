/**
 * node:test for the round-62 item-10 SQLite persistence in
 * `src/lib/db.ts`: the Scheduled view's records
 * (`scheduled_messages`) and the hold-before-send queue
 * (`delayed_sends`). The test exercises the REAL `db.ts` SQL
 * against a real SQLite database in node (see
 * `tests/sync-contacts-db-hooks.mjs`, registered below — the
 * shared hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/dbDelayedMessages.test.ts
 */
import { register } from "node:module";

register("./sync-contacts-db-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const db = await import("../src/lib/db.ts");
const { getSqliteDb } = await import("./stubs/plugin-sql-sqlite.mjs");

// The production schema, verbatim from `src-tauri/src/db.rs`
// (migration 13: the two round-62 tables).
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS scheduled_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      send_at INTEGER NOT NULL,
      client_message_id TEXT,
      message_id TEXT
  );
  CREATE TABLE IF NOT EXISTS delayed_sends (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      body TEXT NOT NULL,
      reply_to_message_id TEXT,
      send_at INTEGER NOT NULL
  );
`;

beforeEach(() => {
  const sqlite = getSqliteDb();
  sqlite.exec("DROP TABLE IF EXISTS scheduled_messages");
  sqlite.exec("DROP TABLE IF EXISTS delayed_sends");
  sqlite.exec(SCHEMA);
});

describe("round 62 item 10 — delayed messages in SQLite", () => {
  test("scheduled messages replace as a whole, earliest first", async () => {
    assert.deepEqual(await db.listScheduledMessages(), []);
    await db.replaceScheduledMessages([
      {
        id: "scheduled-later",
        conversationId: "c1",
        title: "Marie",
        body: "Later",
        sendAt: 1_800_000_002_000,
        clientMessageId: "key-2",
      },
      {
        id: "scheduled-first",
        conversationId: "c1",
        title: "Marie",
        body: "First",
        sendAt: 1_800_000_001_000,
        clientMessageId: "key-1",
        messageId: "4242",
      },
    ]);
    const listed = await db.listScheduledMessages();
    assert.deepEqual(
      listed.map((m) => m.id),
      ["scheduled-first", "scheduled-later"],
    );
    assert.equal(listed[0].clientMessageId, "key-1");
    assert.equal(listed[0].messageId, "4242");
    assert.equal(listed[1].clientMessageId, "key-2");
    assert.equal(listed[1].messageId, undefined);

    // A replace drops rows that are gone (fired / cancelled).
    await db.replaceScheduledMessages([
      {
        id: "scheduled-only",
        conversationId: "c2",
        title: "Curt",
        body: "Only",
        sendAt: 1_800_000_003_000,
      },
    ]);
    assert.deepEqual(
      (await db.listScheduledMessages()).map((m) => m.id),
      ["scheduled-only"],
    );
    await db.replaceScheduledMessages([]);
    assert.deepEqual(await db.listScheduledMessages(), []);
  });

  test("delayed sends save, list earliest first, and delete by id", async () => {
    assert.deepEqual(await db.listDelayedSends(), []);
    await db.saveDelayedSend({
      id: "delayed-later",
      conversationId: "c1",
      body: "Later",
      sendAt: 1_800_000_002_000,
    });
    await db.saveDelayedSend({
      id: "delayed-first",
      conversationId: "c1",
      body: "First",
      replyToMessageId: "m9",
      sendAt: 1_800_000_001_000,
    });
    const listed = await db.listDelayedSends();
    assert.deepEqual(
      listed.map((s) => s.id),
      ["delayed-first", "delayed-later"],
    );
    assert.equal(listed[0].replyToMessageId, "m9");
    assert.equal(listed[1].replyToMessageId, undefined);

    // Re-saving the same id replaces it (a re-armed hold).
    await db.saveDelayedSend({
      id: "delayed-first",
      conversationId: "c1",
      body: "First, moved",
      sendAt: 1_800_000_009_000,
    });
    assert.deepEqual(
      (await db.listDelayedSends()).map((s) => [s.id, s.body]),
      [
        ["delayed-later", "Later"],
        ["delayed-first", "First, moved"],
      ],
    );

    await db.deleteDelayedSend("delayed-later");
    assert.deepEqual(
      (await db.listDelayedSends()).map((s) => s.id),
      ["delayed-first"],
    );
    // Deleting an unknown id is a no-op, never a throw.
    await db.deleteDelayedSend("delayed-nope");
    assert.equal((await db.listDelayedSends()).length, 1);
  });
});
