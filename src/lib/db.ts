/**
 * SQLite seam. The local cache lives in `relay.db` (schema in
 * `src-tauri/src/db.rs`). The UI currently runs on mock data; the sync
 * phase calls this module to read and write the cache instead.
 */
import Database from "@tauri-apps/plugin-sql";

let dbPromise: Promise<Database> | null = null;

/** Lazily open the local cache database (created on first use). */
export function getDb(): Promise<Database> {
  if (!dbPromise) {
    dbPromise = Database.load("sqlite:relay.db");
  }
  return dbPromise;
}
