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
    vec![
        Migration {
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
        },
        // Slice 2: the sync cache. Conversations gain the phone's
        // sync-relevant fields (thread id, addresses, names, flags,
        // message count, pin, and the per-conversation walk frontier);
        // messages gain sender, type, read/starred, status details,
        // reply link, reaction, and attachment count. Attachments hold
        // METADATA only in Slice 2 — no bytes yet, so `local_path` stays
        // NULL until the follow-up slice downloads them. `sync_state`
        // holds one row per hub: the chosen mode, the global cursor, and
        // whether the initial sync finished.
        Migration {
            version: 2,
            description: "slice 2 sync cache: conversation/message columns, attachments, sync_state",
            sql: "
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
            CREATE TABLE IF NOT EXISTS sync_state (
                hub_id TEXT PRIMARY KEY,
                mode TEXT NOT NULL,
                global_last_message_id TEXT NOT NULL DEFAULT '0',
                initial_sync_done INTEGER NOT NULL DEFAULT 0,
                last_sync_at INTEGER
            );
        ",
            kind: MigrationKind::Up,
        },
        // Slice 5: the contact directory. One row per phone number (a
        // multi-number contact fans out to one row per number — the
        // number IS the join key, and the phone's raw contact id never
        // crosses the wire, so there is no contact-level table). No
        // hub_id column: the snapshot prune and the resync wipe cover
        // hub change, like the conversations/messages tables.
        Migration {
            version: 3,
            description: "slice 5 contact sync: contact_phones table",
            sql: "
            CREATE TABLE IF NOT EXISTS contact_phones (
                number TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                has_photo INTEGER NOT NULL DEFAULT 0,
                photo_updated_at INTEGER,
                avatar_local_path TEXT
            );
            CREATE INDEX IF NOT EXISTS contact_phones_name_idx
                ON contact_phones(display_name);
        ",
            kind: MigrationKind::Up,
        },
        // Round 3, item 9 — the contact-avatar picker: a photo the
        // user picks here (the detail pane's camera badge) is a local
        // override that must survive re-syncs AND restarts. The flag
        // says a local photo stands; the baseline is the phone's
        // `photo_updated_at` at pick time (NULL when the contact had
        // no photo) — the directory keeps the local photo while the
        // phone's version still equals the baseline, and the phone's
        // photo replaces it the moment the version moves.
        Migration {
            version: 4,
            description: "round 3 item 9: local contact-photo override columns",
            sql: "
            ALTER TABLE contact_phones ADD COLUMN local_avatar INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE contact_phones ADD COLUMN local_avatar_baseline INTEGER;
        ",
            kind: MigrationKind::Up,
        },
    ]
}
