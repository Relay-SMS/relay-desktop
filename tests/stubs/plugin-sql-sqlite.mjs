/**
 * `node:sqlite`-backed stand-in for `@tauri-apps/plugin-sql`, for
 * tests that exercise the REAL `src/lib/db.ts` SQL in node (the
 * plugin can't run outside the webview). One shared in-memory
 * database per process — `db.ts` caches its `Database` the same
 * way, so the test and the module under test see the same rows.
 *
 * The plugin's JS API surface used by `db.ts`: `Database.load`,
 * `execute`, `select`. Placeholder style is translated: `db.ts`
 * binds `$1..$N` (plugin-sql style) and `node:sqlite` binds
 * positionally with `?`, so `$N` tokens are rewritten to `?` in
 * order — equivalent, since `db.ts` numbers placeholders
 * sequentially.
 *
 * Tests reach the raw handle through `getSqliteDb()` to create the
 * schema (copied from `src-tauri/src/db.rs`) and assert on rows
 * directly.
 */
import { DatabaseSync } from "node:sqlite";

const sqlite = new DatabaseSync(":memory:");

/** The shared in-memory database (schema setup + direct asserts). */
export function getSqliteDb() {
  return sqlite;
}

/** `$1`, `$2`, ... → `?`, in order. */
function toPositional(sql) {
  return sql.replace(/\$\d+/g, "?");
}

export default class Database {
  static async load() {
    return new Database();
  }

  async execute(sql, params = []) {
    const info = sqlite.prepare(toPositional(sql)).run(...params);
    return {
      lastInsertId: Number(info.lastInsertRowid),
      rowsAffected: info.changes,
    };
  }

  async select(sql, params = []) {
    return sqlite.prepare(toPositional(sql)).all(...params);
  }

  async close() {}
}
