//! Local SQLite cache (scaffold seam).
//!
//! The desktop keeps a cache of conversations, messages, and linked
//! devices in SQLite (`relay.db`). The hub phone is the source of truth;
//! this database only ever holds copies synced down from it, plus
//! send-requests waiting for the hub to confirm them. Migrations run when
//! the SQL plugin loads (see [`migrations`]), so a fresh install creates
//! the schema and later versions can evolve it without wiping the cache.

use tauri_plugin_sql::{Migration, MigrationKind};

/// Schema migrations for the local cache, oldest first.
pub fn migrations() -> Vec<Migration> {
    vec![Migration {
        version: 1,
        description: "create cache tables",
        sql: "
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
            CREATE TABLE IF NOT EXISTS linked_devices (
                device_id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                display_name TEXT NOT NULL,
                public_key TEXT NOT NULL,
                linked_at INTEGER NOT NULL,
                last_seen INTEGER
            );
        ",
        kind: MigrationKind::Up,
    }]
}
