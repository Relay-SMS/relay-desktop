/**
 * node:test for the contacts-sync NOT NULL failure: a contacts
 * dispatch right after connecting failed with
 *
 *   [error] sync dispatch failed (contacts): error returned from
 *   database: (code: 1299) NOT NULL constraint failed:
 *   contact_phones.local_avatar
 *
 * Root cause: `upsertContactPhones` bound `local_avatar` as NULL
 * for every wire row (wire rows never carry the local-override
 * flag), and the `ON CONFLICT ... COALESCE` only guards the
 * conflict path — a NEW row (every contact on first connect)
 * INSERTs the NULL straight into a NOT NULL column (migration 4,
 * `src-tauri/src/db.rs`). The `DEFAULT 0` never applies: a default
 * only fills a column the INSERT omits, not one explicitly bound
 * to NULL. The whole batch statement failed, so no contact rows
 * landed at all.
 *
 * The fix: the upsert never touches the override columns — they
 * are written only by `setLocalAvatar` / `clearLocalAvatar` — so
 * new rows take the schema default (`local_avatar` 0) and a
 * re-upsert leaves a stored override standing.
 *
 * These tests run the REAL `src/lib/db.ts` against a real SQLite
 * database (`node:sqlite`, via `tests/stubs/plugin-sql-sqlite.mjs`
 * — registered below, the shared hook file is untouched), with the
 * schema copied from `src-tauri/src/db.rs` (migrations 3 + 4), so
 * the NOT NULL constraint is genuinely enforced. Run with plain
 * node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncContactsLocalAvatar.test.ts
 */
import { register } from "node:module";

register("./sync-contacts-db-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const db = await import("../src/lib/db.ts");
const { getSqliteDb } = await import("./stubs/plugin-sql-sqlite.mjs");

// The production schema, verbatim from `src-tauri/src/db.rs`
// (migration 3: the table; migration 4: the override columns).
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS contact_phones (
      number TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      has_photo INTEGER NOT NULL DEFAULT 0,
      photo_updated_at INTEGER,
      avatar_local_path TEXT
  );
  ALTER TABLE contact_phones ADD COLUMN local_avatar INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE contact_phones ADD COLUMN local_avatar_baseline INTEGER;
`;

beforeEach(() => {
  const sqlite = getSqliteDb();
  sqlite.exec("DROP TABLE IF EXISTS contact_phones");
  sqlite.exec(SCHEMA);
});

/** A wire-shaped row: what `contactToRows` builds from the phone. */
function wireRow(number: string, displayName: string, hasPhoto = false) {
  return {
    number,
    displayName,
    hasPhoto,
    photoUpdatedAt: hasPhoto ? 7 : null,
    avatarLocalPath: null,
  };
}

describe("upsertContactPhones (contact_phones.local_avatar)", () => {
  test("a first-connect snapshot (all-new rows, no avatars) lands", async () => {
    // The previously-failing shape: wire rows carry no
    // `localAvatar`, so the old code bound NULL for every row and
    // the whole INSERT failed with error 1299.
    await db.upsertContactPhones([
      wireRow("+15551234567", "No Photo"),
      wireRow("+15551234568", "With Photo", true),
      wireRow("+15551234569", "No Version"),
    ]);
    const rows = await db.listContactPhones();
    assert.equal(rows.length, 3);
    const raw = getSqliteDb()
      .prepare("SELECT number, local_avatar FROM contact_phones ORDER BY number")
      .all() as { number: string; local_avatar: number }[];
    assert.deepEqual(
      raw.map((row) => row.local_avatar),
      [0, 0, 0],
    );
    assert.equal(
      rows.find((row) => row.number === "+15551234568")?.hasPhoto,
      true,
    );
  });

  test("a re-upsert is idempotent and keeps the stored override", async () => {
    // A locally picked photo stands for this number (written the
    // way the picker writes it: `setLocalAvatar` + a path).
    await db.upsertContactPhones([wireRow("+15551234567", "Picked", true)]);
    await db.setLocalAvatar("+15551234567", 7);
    await db.setContactAvatarPath("+15551234567", "avatars/hub/abc.jpg");
    // A later snapshot refresh (a name edit bumps the version on
    // the phone, but the override's baseline still stands here).
    await db.upsertContactPhones([
      { ...wireRow("+15551234567", "Picked Renamed", true) },
      wireRow("+15551234568", "Second", false),
    ]);
    const rows = await db.listContactPhones();
    assert.equal(rows.length, 2);
    const picked = rows.find((row) => row.number === "+15551234567");
    assert.equal(picked?.displayName, "Picked Renamed");
    assert.equal(picked?.localAvatar, true);
    assert.equal(picked?.localAvatarBaseline, 7);
    assert.equal(picked?.avatarLocalPath, "avatars/hub/abc.jpg");
    // And the plain row is still override-free.
    assert.equal(
      rows.find((row) => row.number === "+15551234568")?.localAvatar,
      false,
    );
  });

  test("a batch over the 100-row chunk boundary lands whole", async () => {
    const rows = Array.from({ length: 150 }, (_, i) =>
      wireRow(`+1555000${String(1000 + i)}`, `Contact ${i}`, i % 2 === 0),
    );
    await db.upsertContactPhones(rows);
    const stored = await db.listContactPhones();
    assert.equal(stored.length, 150);
    const nulls = getSqliteDb()
      .prepare("SELECT COUNT(*) AS n FROM contact_phones WHERE local_avatar IS NULL")
      .get() as { n: number };
    assert.equal(nulls.n, 0);
  });
});
