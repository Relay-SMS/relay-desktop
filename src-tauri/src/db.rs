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
        // Round 35 — spam protection: the sticky category. Once a
        // stranger's conversation is Promotional it stays Promotional
        // until the user replies; the value is computed from the FULL
        // message body at receive time (see `src/lib/categories.ts`)
        // and stored here, so the tab list renders it without
        // re-reading messages. NULL = no sticky value (live
        // classification applies). Never set for contacts or groups.
        Migration {
            version: 5,
            description: "round 35 spam protection: sticky_category column",
            sql: "
            ALTER TABLE conversations ADD COLUMN sticky_category TEXT;
        ",
            kind: MigrationKind::Up,
        },
        // Round 36, notes phase 2: the notes cache (a mirror of the
        // phone's notes tables, §2.2 of the notes design). The hub
        // phone is the source of truth; these tables only ever hold
        // copies synced down from it. `title`, `last_message_preview`
        // and `note_messages.body` hold AES-256-GCM ciphertext
        // (base64, §3.3) — the TS layer encrypts on write and
        // decrypts on read, so the plaintext never rests in this
        // file. `notes` carries the same walk frontier as
        // `conversations` (`min_synced_id` / `history_complete`,
        // owned by `setNoteFrontier`); `note_attachments.local_path`
        // points at ENCRYPTED bytes on disk. `sync_state` gains the
        // note-message cursor (`note_last_message_id`, the max
        // note-message id durably stored — the delta cursor for
        // note messages, which live in their own id space).
        Migration {
            version: 6,
            description: "round 36 notes phase 2: notes cache tables + note cursor",
            sql: "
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
            CREATE INDEX IF NOT EXISTS note_messages_note_idx
                ON note_messages(note_id, timestamp);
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
            CREATE INDEX IF NOT EXISTS note_attachments_message_idx
                ON note_attachments(note_message_id);
            ALTER TABLE sync_state ADD COLUMN note_last_message_id TEXT NOT NULL DEFAULT '0';
        ",
            kind: MigrationKind::Up,
        },
        // E2E phase 2 (§9.1): the encryption flags, so they survive a
        // restart. `conversations.encrypted` is the 1:1 peer state
        // (the hub pushes `conversation_updated` when it flips);
        // `messages.encrypted` marks a message encrypted on the wire
        // and `messages.decrypt_failed` the undecryptable placeholder.
        // The hub never sends ciphertext bytes, so there is no column
        // for them. All three default to 0 — existing rows are plain.
        Migration {
            version: 7,
            description: "e2e phase 2: encryption flags on conversations and messages",
            sql: "
            ALTER TABLE conversations ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE messages ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE messages ADD COLUMN decrypt_failed INTEGER NOT NULL DEFAULT 0;
        ",
            kind: MigrationKind::Up,
        },
        // Round 42: the E2E safety numbers + in-thread notices. The
        // hub phone is the source of truth; these tables only ever
        // hold copies of its full sets (`e2e_safety_numbers` /
        // `e2e_notices`), replaced wholesale on every frame. The
        // safety number is stored VERBATIM — the formatted string
        // the phone derived (12 groups of 5 digits) or NULL when
        // the peer has none — so the desktop number is guaranteed
        // to match the phone's. No foreign key on
        // `e2e_notices.conversation_id`: the notice set arrives
        // independently of the conversation sync, and a notice for
        // a conversation not yet cached must still land.
        Migration {
            version: 8,
            description: "round 42 e2e: safety-number peers + in-thread notices",
            sql: "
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
                date INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS e2e_notices_conversation_idx
                ON e2e_notices(conversation_id, date);
        ",
            kind: MigrationKind::Up,
        },
        // Round 43: the phone now sends full-resolution contact
        // photos for `avatar_request` (it used to send the ~96px
        // thumbnail). The cached avatar files are the old
        // thumbnails, and their `photo_updated_at` hasn't changed,
        // so the engine would keep serving them. Clearing every
        // synced-photo path forces a one-time re-download of each
        // avatar (hi-res bytes). Locally picked photos (`.local.jpg`,
        // already 512px) are kept. The old thumbnail files are
        // orphaned on disk (small; a Re-sync wipe removes them).
        Migration {
            version: 9,
            description: "round 43 avatars: clear synced avatar paths to re-download hi-res photos",
            sql: "
            UPDATE contact_phones SET avatar_local_path = NULL
                WHERE avatar_local_path NOT LIKE '%.local.jpg';
        ",
            kind: MigrationKind::Up,
        },
        // Round 49: the group-notice subject. The `e2e_notices`
        // frame now carries an optional `subject` — the canonical
        // address of the member a group notice is about — and the
        // cache must keep it, or a group notice would render with
        // the wrong (or no) name after a restart, until the next
        // frame arrives. NULL for the 1:1 kinds and for rows
        // cached before this migration; the renderer falls back
        // to subject-less wording for those.
        Migration {
            version: 10,
            description: "round 49 e2e groups: subject column on e2e_notices",
            sql: "
            ALTER TABLE e2e_notices ADD COLUMN subject TEXT;
        ",
            kind: MigrationKind::Up,
        },
        // Round 50, part 5 — desktop backups: the `restored` flag.
        // A conversation/note restored from a `.smsbk` / `.notebk`
        // file is local-only until the phone claims it: the snapshot
        // prune (`pruneConversations` / `pruneNotes` in
        // `src/lib/db.ts`) keeps flagged rows the phone no longer
        // has, and clears the flag the moment the phone's snapshot
        // includes the id — so a restored row is never silently
        // wiped by the next sync, and never kept forever once the
        // phone owns it again. 0 on every existing row: synced
        // content is never restored content.
        Migration {
            version: 11,
            description: "round 50 backups: restored flag on conversations and notes",
            sql: "
            ALTER TABLE conversations ADD COLUMN restored INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE notes ADD COLUMN restored INTEGER NOT NULL DEFAULT 0;
        ",
            kind: MigrationKind::Up,
        },
        // Round 54 — ownership-aware reactions: the reaction's
        // author, synced from the phone. `reaction_by` is the
        // reactor's raw address (NULL when the reaction is the
        // user's own or its owner is unknown); `reaction_is_own`
        // is 1 only for the user's own reaction. NULL / 0 on every
        // existing row: unknown ownership, read as not-mine — a
        // pre-migration badge can be replaced but never removed by
        // tapping the same emoji.
        Migration {
            version: 12,
            description: "round 54 reactions: author columns on messages",
            sql: "
            ALTER TABLE messages ADD COLUMN reaction_by TEXT;
            ALTER TABLE messages ADD COLUMN reaction_is_own INTEGER NOT NULL DEFAULT 0;
        ",
            kind: MigrationKind::Up,
        },
        // Round 62, item 10 — delayed messages: the desktop's own
        // tables, owned by the renderer (the phone holds the
        // scheduled rows themselves — see SYNC_PROTOCOL.md Phase 2).
        // `scheduled_messages` is the durable copy of the Scheduled
        // view (previously localStorage-only): one row per schedule
        // the desktop asked the phone to hold, keyed by the
        // desktop's id, so the view survives a profile wipe of
        // web storage. `delayed_sends` is the hold-before-send
        // queue (Settings → Sending → Delayed sending): one row
        // per text message waiting out its delay, so a restart
        // mid-delay never loses the message — on launch, past-due
        // rows fire and future rows resume their countdown.
        Migration {
            version: 13,
            description: "round 62 delayed messages: scheduled + delayed-send tables",
            sql: "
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
        ",
            kind: MigrationKind::Up,
        },
        // Round 69, item 3(a) — read receipts: the peer's first-read
        // time for an outgoing message (epoch millis), synced from
        // the phone's `read_at` (mobile round 68). NULL on every
        // existing row: never read, or read before the phone sent
        // the field — the bubble shows "Delivered" then, never a
        // fabricated read time.
        Migration {
            version: 14,
            description: "round 69 read receipts: read_at on messages",
            sql: "
            ALTER TABLE messages ADD COLUMN read_at INTEGER;
        ",
            kind: MigrationKind::Up,
        },
        // Round 71, item 18 — note replies: the quoted entry's id, so
        // a reply quote survives a restart (the snapshot itself is
        // resolved at sync time, like messages — only the id is
        // stored). NULL on every existing row: no reply, or replied
        // before the phone sent the field — the bubble shows no quote
        // then, never a fabricated one.
        Migration {
            version: 15,
            description: "round 71 note replies: reply_to_message_id on note_messages",
            sql: "
            ALTER TABLE note_messages ADD COLUMN reply_to_message_id TEXT;
        ",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 16,
            description: "tiny media preview thumb on attachments",
            sql: "
            ALTER TABLE attachments ADD COLUMN thumb_base64 TEXT;
        ",
            kind: MigrationKind::Up,
        },
        // E2E edit/delete: the hub's stable encrypted-message id
        // (the edit / delete-for-everyone key), when the message
        // was last edited, and the hub's edit counter (higher is
        // newer — a stale batch must not overwrite a newer edit).
        // NULL on every existing row: plain messages and rows
        // synced before the hub sent the fields.
        Migration {
            version: 17,
            description: "e2e edit/delete: e2e_message_id, edited_at, edit_revision on messages",
            sql: "
            ALTER TABLE messages ADD COLUMN e2e_message_id TEXT;
            ALTER TABLE messages ADD COLUMN edited_at INTEGER;
            ALTER TABLE messages ADD COLUMN edit_revision INTEGER;
        ",
            kind: MigrationKind::Up,
        },
    ]
}
