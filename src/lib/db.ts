/**
 * SQLite cache API. The local cache lives in `relay.db` (schema in
 * `src-tauri/src/db.rs`, v17). The hub phone is the source of truth; this
 * database only ever holds copies synced down from it — except rows
 * restored from a backup file (round 50, part 5), which are local-only
 * until the phone claims them (see the `restored` flag, schema v11:
 * the snapshot prune keeps flagged rows and clears the flag the
 * moment the phone's snapshot includes the id).
 *
 * All SQL goes through this module — no component queries the database
 * directly. Upserts are idempotent (INSERT ... ON CONFLICT DO UPDATE),
 * so re-requesting a page is always safe, and batches go in as
 * multi-row statements (100 rows per statement) to keep IPC round trips
 * low on a big first sync.
 *
 * No transaction API exists on the plugin-sql JS side, so a batch is a
 * sequence of statements, not one atomic transaction. That is safe here:
 * every statement is an idempotent upsert, and the sync engine only
 * advances its cursor after the whole batch is stored — a half-stored
 * batch is simply re-requested.
 *
 * Notes (round 36, schema v6) are the encryption boundary: note
 * titles, previews and bodies are AES-256-GCM ciphertext in this
 * file (base64 envelopes, §3.3) and PLAINTEXT in memory — the
 * `upsert*` functions encrypt on write and the `list*` / `get*`
 * functions decrypt on read, so no caller ever sees ciphertext.
 * A decrypt failure degrades per row (see
 * `decryptManyBestEffort`), never the whole list: a lost key must
 * not take the launch load down with it.
 */
import Database from "@tauri-apps/plugin-sql";
import {
  parseStickyCategory,
  type MessageCategory,
} from "./categories";
import {
  decryptNoteText,
  decryptNoteTexts,
  encryptNoteText,
} from "./notesCrypto";
import type { PendingDelayedSend } from "./delayedSend";
import type {
  ContactEntry,
  Conversation,
  E2eNotice,
  E2eNoticeKind,
  E2ePeer,
  E2ePeerState,
  Message,
  MessageStatus,
  Note,
  NoteMessage,
  ScheduledMessage,
  SyncAttachment,
  SyncState,
} from "./types";

let dbPromise: Promise<Database> | null = null;

/** Lazily open the local cache database (created on first use). */
export function getDb(): Promise<Database> {
  if (!dbPromise) {
    dbPromise = Database.load("sqlite:relay.db").catch((error) => {
      // Don't cache a rejected open forever (crash/lock at
      // launch): the next caller retries the open.
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

/** Rows of the `conversations` table, exactly as SQLite returns them. */
interface ConversationRow {
  id: string;
  title: string;
  is_group: number;
  last_message: string | null;
  last_message_at: number | null;
  unread: number;
  thread_id: number | null;
  addresses: string;
  display_name: string | null;
  custom_name: string | null;
  pinned: number;
  archived: number;
  muted: number;
  blocked: number;
  message_count: number;
  pinned_message_id: string | null;
  pinned_message_at: number | null;
  history_complete: number;
  min_synced_id: string | null;
  /** Round 35 (schema v5) — absent on pre-migration rows. */
  sticky_category?: string | null;
  /** E2E (schema v7) — absent on pre-migration rows. */
  encrypted?: number | null;
  /** Round 50 backups (schema v11) — absent on pre-migration rows. */
  restored?: number | null;
}

/** Rows of the `messages` table, exactly as SQLite returns them. */
interface MessageRow {
  id: string;
  conversation_id: string;
  body: string;
  is_outgoing: number;
  timestamp: number;
  status: string;
  address: string;
  type: string;
  date_sent: number | null;
  read: number;
  starred: number;
  error_code: number | null;
  reply_to_message_id: string | null;
  reaction: string | null;
  /** Round 54 — the reactor's raw address. Absent on pre-migration rows. */
  reaction_by?: string | null;
  /** Round 54 — 1 when the reaction is the user's own. Absent on pre-migration rows. */
  reaction_is_own?: number | null;
  /** Round 69, item 3(a) (schema v14) — the peer's first-read time (epoch ms). Absent on pre-migration rows. */
  read_at?: number | null;
  attachments_count: number;
  /** E2E (schema v7) — absent on pre-migration rows. */
  encrypted?: number | null;
  /** E2E (schema v7) — absent on pre-migration rows. */
  decrypt_failed?: number | null;
  /** E2E edit/delete (schema v17) — absent on pre-migration rows. */
  e2e_message_id?: string | null;
  /** E2E edit (schema v17) — absent on pre-migration rows. */
  edited_at?: number | null;
  /** E2E edit (schema v17) — absent on pre-migration rows. */
  edit_revision?: number | null;
}

/** Rows of the `attachments` table, exactly as SQLite returns them. */
interface AttachmentRow {
  id: string;
  message_id: string;
  mime_type: string;
  file_name: string | null;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  local_path: string | null;
  thumb_base64?: string | null;
}

/** Rows of the `sync_state` table, exactly as SQLite returns them. */
interface SyncStateRow {
  hub_id: string;
  mode: string;
  global_last_message_id: string;
  /** Round 36 (schema v6) — absent on pre-migration rows. */
  note_last_message_id?: string | null;
  initial_sync_done: number;
  last_sync_at: number | null;
}

/** Rows of the `notes` table, exactly as SQLite returns them. `title`
 * and `last_message_preview` hold base64 ciphertext (see the module
 * header); `rowToNote` decrypts them. */
interface NoteRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  last_message_at: number | null;
  last_message_preview: string | null;
  pinned: number;
  archived: number;
  message_count: number;
  bubble_color_argb: number | null;
  history_complete: number;
  min_synced_id: string | null;
  /** Round 50 backups (schema v11) — absent on pre-migration rows. */
  restored?: number | null;
}

/** Rows of the `note_messages` table — `body` holds base64 ciphertext. */
interface NoteMessageRow {
  id: string;
  note_id: string;
  body: string;
  timestamp: number;
  attachments_count: number;
  edited: number;
  /** Round 71, item 18 (schema v15) — the quoted entry's id, when
   * this entry is a reply. Absent on pre-migration rows. */
  reply_to_message_id: string | null;
}

/** Rows of the `note_attachments` table, exactly as SQLite returns them. */
interface NoteAttachmentRow {
  id: string;
  note_message_id: string;
  mime_type: string;
  file_name: string | null;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  local_path: string | null;
}

/** Rows of the `contact_phones` table, exactly as SQLite returns them. */
interface ContactPhoneRow {
  number: string;
  display_name: string;
  has_photo: number;
  photo_updated_at: number | null;
  avatar_local_path: string | null;
  local_avatar: number | null;
  local_avatar_baseline: number | null;
}

function parseAddresses(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

function rowToConversation(row: ConversationRow): Conversation {
  const addresses = parseAddresses(row.addresses);
  const isGroup = row.is_group === 1;
  return {
    id: row.id,
    title: row.title,
    isGroup,
    // The stored participants are the raw addresses; the detail pane
    // and the thread subtitle resolve them to contact names at render
    // time (Slice 5), so a rename shows immediately with no stored
    // state to go stale.
    participants: addresses,
    ...(isGroup || addresses.length !== 1
      ? {}
      : { phoneNumber: addresses[0] }),
    lastMessage: row.last_message ?? "",
    lastMessageAt: row.last_message_at ?? 0,
    unread: row.unread,
    threadId: row.thread_id,
    addresses,
    displayName: row.display_name,
    customName: row.custom_name,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    muted: row.muted === 1,
    blocked: row.blocked === 1,
    messageCount: row.message_count,
    pinnedMessageId: row.pinned_message_id,
    pinnedMessageAt: row.pinned_message_at,
    historyComplete: row.history_complete === 1,
    minSyncedId: row.min_synced_id,
    // A stray stored value parses to null (see `parseStickyCategory`),
    // so a corrupt row never breaks the tab list.
    stickyCategory: parseStickyCategory(row.sticky_category),
    // E2E (schema v7): absent on pre-migration rows — undefined
    // reads as false everywhere the flag is consumed.
    encrypted: row.encrypted === 1,
    // Round 50 backups (schema v11): a row restored from a backup
    // file, local-only until the phone claims it.
    restored: row.restored === 1,
  };
}

function rowToAttachment(row: AttachmentRow): SyncAttachment {
  return {
    id: row.id,
    messageId: row.message_id,
    mimeType: row.mime_type,
    fileName: row.file_name,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    localPath: row.local_path,
    thumbBase64: row.thumb_base64 ?? null,
  };
}

function rowToMessage(
  row: MessageRow,
  attachments: SyncAttachment[],
): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    body: row.body,
    isOutgoing: row.is_outgoing === 1,
    timestamp: row.timestamp,
    status: row.status as MessageStatus,
    address: row.address,
    type: row.type === "mms" ? "mms" : "sms",
    ...(row.date_sent !== null ? { dateSent: row.date_sent } : {}),
    read: row.read === 1,
    starred: row.starred === 1,
    errorCode: row.error_code,
    replyToMessageId: row.reply_to_message_id,
    ...(row.reaction !== null ? { reaction: row.reaction } : {}),
    // Round 54 — absent on pre-migration rows: no `reactionBy` key
    // (unknown owner) and `reactionIsOwn` false (not-mine).
    ...(row.reaction_by !== null && row.reaction_by !== undefined
      ? { reactionBy: row.reaction_by }
      : {}),
    reactionIsOwn: row.reaction_is_own === 1,
    // Round 69, item 3(a) — absent on pre-migration rows: no
    // `readAt` key (never read, or unknown) — the bubble shows
    // the status, never a fabricated read time.
    ...(row.read_at !== null && row.read_at !== undefined
      ? { readAt: row.read_at }
      : {}),
    ...(attachments.length > 0 ? { syncAttachments: attachments } : {}),
    // E2E (schema v7): absent on pre-migration rows — undefined
    // reads as false everywhere the flags are consumed.
    encrypted: row.encrypted === 1,
    decryptFailed: row.decrypt_failed === 1,
    // E2E edit/delete (schema v17): absent on pre-migration rows —
    // no edit/delete-for-everyone until the hub re-sends the fields.
    ...(row.e2e_message_id !== null && row.e2e_message_id !== undefined
      ? { e2eMessageId: row.e2e_message_id }
      : {}),
    ...(row.edited_at !== null && row.edited_at !== undefined
      ? { editedAt: row.edited_at, edited: true }
      : {}),
    ...(row.edit_revision !== null && row.edit_revision !== undefined
      ? { editRevision: row.edit_revision }
      : {}),
  };
}

/** Group attachments by their message id. */
function groupAttachments(rows: AttachmentRow[]): Map<string, SyncAttachment[]> {
  const byMessage = new Map<string, SyncAttachment[]>();
  for (const row of rows) {
    const list = byMessage.get(row.message_id) ?? [];
    list.push(rowToAttachment(row));
    byMessage.set(row.message_id, list);
  }
  return byMessage;
}

/** `($1, $2), ($3, $4), ...` placeholders for a multi-row INSERT. */
function placeholders(rowCount: number, colCount: number): string {
  const parts: string[] = [];
  for (let r = 0; r < rowCount; r++) {
    const start = r * colCount + 1;
    parts.push(
      `(${Array.from({ length: colCount }, (_, c) => `$${start + c}`).join(", ")})`,
    );
  }
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// Round 36: notes — the encryption boundary (see the module header)
// ---------------------------------------------------------------------------

/**
 * What a row shows when its ciphertext cannot be decrypted (a lost
 * or corrupt notes key — the content is genuinely unrecoverable,
 * while the row itself still lists). Shown in memory only, never
 * written back: the next wire upsert re-encrypts the real value.
 */
const UNREADABLE_NOTE_TEXT = "This note couldn't be decrypted.";

/**
 * Decrypt many envelopes, best effort: the batch call first, then
 * per-item retries for a failed batch, with `fallback` for any item
 * that still fails. The result order matches the input order, and
 * `null` inputs stay `null` (a missing preview is not ciphertext).
 * A lost key degrades the affected rows instead of failing the
 * whole list read.
 */
async function decryptManyBestEffort(
  ciphertexts: (string | null)[],
  fallback: string,
): Promise<(string | null)[]> {
  const result: (string | null)[] = new Array(ciphertexts.length).fill(null);
  const pending: { index: number; ciphertext: string }[] = [];
  for (let i = 0; i < ciphertexts.length; i++) {
    const ciphertext = ciphertexts[i];
    if (ciphertext !== null) pending.push({ index: i, ciphertext });
  }
  if (pending.length === 0) return result;
  try {
    const decrypted = await decryptNoteTexts(
      pending.map((p) => p.ciphertext),
    );
    for (let i = 0; i < pending.length; i++) {
      result[pending[i].index] = decrypted[i] ?? fallback;
    }
    return result;
  } catch {
    // The batch failed — retry per item, so one bad envelope does
    // not take the readable rows down with it.
  }
  await Promise.all(
    pending.map(async (p) => {
      try {
        result[p.index] = await decryptNoteText(p.ciphertext);
      } catch {
        result[p.index] = fallback;
      }
    }),
  );
  return result;
}

function rowToNoteAttachment(row: NoteAttachmentRow): SyncAttachment {
  return {
    id: row.id,
    messageId: row.note_message_id,
    mimeType: row.mime_type,
    fileName: row.file_name,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    localPath: row.local_path,
    isNote: true,
  };
}

/** Group note attachments by their note-message id. */
function groupNoteAttachments(
  rows: NoteAttachmentRow[],
): Map<string, SyncAttachment[]> {
  const byMessage = new Map<string, SyncAttachment[]>();
  for (const row of rows) {
    const list = byMessage.get(row.note_message_id) ?? [];
    list.push(rowToNoteAttachment(row));
    byMessage.set(row.note_message_id, list);
  }
  return byMessage;
}

/** All conversations, most recent first. */
export async function listConversations(): Promise<Conversation[]> {
  const db = await getDb();
  const rows = await db.select<ConversationRow[]>(
    "SELECT * FROM conversations ORDER BY last_message_at DESC",
  );
  return rows.map(rowToConversation);
}

/**
 * One cached conversation by id, or null. The notification path uses
 * this when a live `message_new` arrives for a thread React hasn't
 * listed yet: frames dispatch strictly in order and
 * `conversation_updated` persists its row before `message_new` runs,
 * so a new thread's row is already here even though the list ref is
 * stale until the next render.
 */
export async function getConversation(
  conversationId: string,
): Promise<Conversation | null> {
  const db = await getDb();
  const rows = await db.select<ConversationRow[]>(
    "SELECT * FROM conversations WHERE id = $1",
    [conversationId],
  );
  const row = rows[0];
  return row === undefined ? null : rowToConversation(row);
}

/** One thread, oldest first, with each message's attachments. */
export async function listMessages(
  conversationId: string,
): Promise<Message[]> {
  const db = await getDb();
  const rows = await db.select<MessageRow[]>(
    "SELECT * FROM messages WHERE conversation_id = $1 " +
      "ORDER BY timestamp ASC, CAST(id AS INTEGER) ASC",
    [conversationId],
  );
  const attachments = await db.select<AttachmentRow[]>(
    "SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id " +
      "WHERE m.conversation_id = $1",
    [conversationId],
  );
  const byMessage = groupAttachments(attachments);
  return rows.map((row) => rowToMessage(row, byMessage.get(row.id) ?? []));
}

/**
 * How many messages are cached for one conversation — the
 * fetch-on-open gate (a full thread read just to test emptiness would
 * be wasteful on big threads).
 */
export async function countMessages(conversationId: string): Promise<number> {
  const db = await getDb();
  const rows = await db.select<{ count: number }[]>(
    "SELECT COUNT(*) AS count FROM messages WHERE conversation_id = $1",
    [conversationId],
  );
  return rows[0]?.count ?? 0;
}

/**
 * Whether an outgoing message with this body exists in this
 * conversation within the time window — the scheduled-message reap
 * (see `SyncEngine.restoreSchedules`): the messages table carries no
 * client key, so the match is conversation + body + send time.
 */
export async function hasOutgoingMessage(
  conversationId: string,
  body: string,
  fromTs: number,
  toTs: number,
): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ n: number }[]>(
    "SELECT 1 AS n FROM messages WHERE conversation_id = $1 AND body = $2 " +
      "AND is_outgoing = 1 AND timestamp >= $3 AND timestamp <= $4 LIMIT 1",
    [conversationId, body, fromTs, toTs],
  );
  return rows.length > 0;
}

/**
 * Every cached message, grouped by conversation — the launch load, in
 * two queries instead of one per conversation. Threads come back oldest
 * first.
 */
export async function listAllMessages(): Promise<Record<string, Message[]>> {
  const db = await getDb();
  const rows = await db.select<MessageRow[]>(
    "SELECT * FROM messages ORDER BY timestamp ASC, CAST(id AS INTEGER) ASC",
  );
  const attachments = await db.select<AttachmentRow[]>(
    "SELECT * FROM attachments",
  );
  const byMessage = groupAttachments(attachments);
  const byConversation: Record<string, Message[]> = {};
  for (const row of rows) {
    const list = byConversation[row.conversation_id] ?? [];
    list.push(rowToMessage(row, byMessage.get(row.id) ?? []));
    byConversation[row.conversation_id] = list;
  }
  return byConversation;
}

/** One message by id, for resolving reply quotes. */
export async function getMessageById(id: string): Promise<Message | null> {
  const db = await getDb();
  const rows = await db.select<MessageRow[]>(
    "SELECT * FROM messages WHERE id = $1 LIMIT 1",
    [id],
  );
  if (rows.length === 0) return null;
  const attachments = await db.select<AttachmentRow[]>(
    "SELECT * FROM attachments WHERE message_id = $1",
    [id],
  );
  return rowToMessage(rows[0], attachments.map(rowToAttachment));
}

const CONVERSATION_COLUMNS = [
  "id",
  "title",
  "is_group",
  "last_message",
  "last_message_at",
  "unread",
  "thread_id",
  "addresses",
  "display_name",
  "custom_name",
  "pinned",
  "archived",
  "muted",
  "blocked",
  "message_count",
  "pinned_message_id",
  "pinned_message_at",
  // E2E (schema v7): the 1:1 peer state, from the wire — a
  // `conversation_updated` carrying a flip overwrites it here, so
  // the badge survives a restart. Unlike the walk frontier and the
  // sticky category this one IS wire-owned, so the upsert writes it.
  "encrypted",
];

/**
 * Upsert conversations. Deliberately does NOT touch
 * `history_complete` / `min_synced_id` — those are the walk frontier,
 * owned by `setConversationFrontier`, and a conversation row arriving
 * from the phone must never reset them. Same for `sticky_category`
 * (round 35): the sticky value is computed from full message bodies
 * at receive time and by the backfill, and a wire row must never
 * reset it — it is written only by `setStickyCategory`.
 */
export async function upsertConversations(
  conversations: Conversation[],
): Promise<void> {
  if (conversations.length === 0) return;
  const db = await getDb();
  const update = CONVERSATION_COLUMNS.slice(1)
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");
  for (let i = 0; i < conversations.length; i += 100) {
    const chunk = conversations.slice(i, i + 100);
    const values: unknown[] = [];
    for (const c of chunk) {
      values.push(
        c.id,
        c.title,
        c.isGroup ? 1 : 0,
        c.lastMessage,
        c.lastMessageAt,
        c.unread,
        c.threadId ?? null,
        JSON.stringify(c.addresses ?? []),
        c.displayName ?? null,
        c.customName ?? null,
        c.pinned ? 1 : 0,
        c.archived ? 1 : 0,
        c.muted ? 1 : 0,
        c.blocked ? 1 : 0,
        c.messageCount ?? 0,
        c.pinnedMessageId ?? null,
        c.pinnedMessageAt ?? null,
        c.encrypted ? 1 : 0,
      );
    }
    await db.execute(
      `INSERT INTO conversations (${CONVERSATION_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, CONVERSATION_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO UPDATE SET ${update}`,
      values,
    );
  }
}

const MESSAGE_COLUMNS = [
  "id",
  "conversation_id",
  "body",
  "is_outgoing",
  "timestamp",
  "status",
  "address",
  "type",
  "date_sent",
  "read",
  "starred",
  "error_code",
  "reply_to_message_id",
  "reaction",
  // Round 54 (schema v12): the reaction's author, synced from the phone.
  "reaction_by",
  "reaction_is_own",
  // Round 69, item 3(a) (schema v14): the peer's first-read time.
  "read_at",
  "attachments_count",
  // E2E (schema v7): wire-owned, like the rest of the row.
  "encrypted",
  "decrypt_failed",
  // E2E edit/delete (schema v17): wire-owned; the upsert below
  // guards body/edited_at/edit_revision by revision so a stale
  // batch never overwrites a newer edit.
  "e2e_message_id",
  "edited_at",
  "edit_revision",
];

/**
 * Upsert messages. Attachments ride along on each message
 * (`syncAttachments`) and are upserted with it, so a batch lands as
 * messages + attachments in one call.
 */
export async function upsertMessages(messages: Message[]): Promise<void> {
  if (messages.length === 0) return;
  const db = await getDb();
  const update = MESSAGE_COLUMNS.slice(1)
    .map((c) => {
      // Read is monotonic across re-syncs too: a batch row whose
      // wire status is still "delivered" (or which omits read_at)
      // must not erase a first-read stamp already stored.
      if (c === "read_at") {
        return "read_at = COALESCE(excluded.read_at, messages.read_at)";
      }
      if (c === "body" || c === "edited_at" || c === "edit_revision") {
        // Edit revisions are monotonic: a batch row carrying an
        // older revision than the stored one (a page fetched
        // before a live edit landed) must not resurrect the old
        // body or clear the Edited marker.
        return (
          `${c} = CASE WHEN excluded.edit_revision IS NOT NULL ` +
          "AND messages.edit_revision IS NOT NULL " +
          `AND excluded.edit_revision < messages.edit_revision ` +
          `THEN messages.${c} ELSE excluded.${c} END`
        );
      }
      if (c === "e2e_message_id") {
        // The id is stable once known — a row from an older hub
        // (field absent) must not clear it.
        return "e2e_message_id = COALESCE(excluded.e2e_message_id, messages.e2e_message_id)";
      }
      if (c === "status") {
        return (
          "status = CASE WHEN messages.read_at IS NOT NULL " +
          "AND excluded.status IN ('sending', 'sent', 'delivered') " +
          "THEN 'read' ELSE excluded.status END"
        );
      }
      return `${c} = excluded.${c}`;
    })
    .join(", ");
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const values: unknown[] = [];
    const attachments: SyncAttachment[] = [];
    for (const m of chunk) {
      values.push(
        m.id,
        m.conversationId,
        m.body,
        m.isOutgoing ? 1 : 0,
        m.timestamp,
        m.status,
        m.address ?? "",
        m.type ?? "sms",
        m.dateSent ?? null,
        m.read ? 1 : 0,
        m.starred ? 1 : 0,
        m.errorCode ?? null,
        m.replyToMessageId ?? null,
        m.reaction ?? null,
        m.reactionBy ?? null,
        m.reactionIsOwn ? 1 : 0,
        m.readAt ?? null,
        m.syncAttachments?.length ?? 0,
        m.encrypted ? 1 : 0,
        m.decryptFailed ? 1 : 0,
        m.e2eMessageId ?? null,
        m.editedAt ?? null,
        m.editRevision ?? null,
      );
      if (m.syncAttachments) attachments.push(...m.syncAttachments);
    }
    await db.execute(
      `INSERT INTO messages (${MESSAGE_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, MESSAGE_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO UPDATE SET ${update}`,
      values,
    );
    if (attachments.length > 0) await upsertAttachments(attachments);
  }
}

const ATTACHMENT_COLUMNS = [
  "id",
  "message_id",
  "mime_type",
  "file_name",
  "size_bytes",
  "width",
  "height",
  "duration_ms",
  "local_path",
  "thumb_base64",
];

/**
 * Upsert attachment metadata. `local_path` is never clobbered by a
 * metadata-only upsert: once the follow-up slice stores bytes, later
 * metadata refreshes keep the stored path.
 */
export async function upsertAttachments(
  attachments: SyncAttachment[],
): Promise<void> {
  if (attachments.length === 0) return;
  const db = await getDb();
  const update = ATTACHMENT_COLUMNS.slice(1)
    .map((c) =>
      c === "local_path" || c === "thumb_base64"
        ? `${c} = COALESCE(excluded.${c}, attachments.${c})`
        : `${c} = excluded.${c}`,
    )
    .join(", ");
  for (let i = 0; i < attachments.length; i += 100) {
    const chunk = attachments.slice(i, i + 100);
    const values: unknown[] = [];
    for (const a of chunk) {
      values.push(
        a.id,
        a.messageId,
        a.mimeType,
        a.fileName,
        a.sizeBytes,
        a.width,
        a.height,
        a.durationMs,
        a.localPath,
        a.thumbBase64 ?? null,
      );
    }
    await db.execute(
      `INSERT INTO attachments (${ATTACHMENT_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, ATTACHMENT_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO UPDATE SET ${update}`,
      values,
    );
  }
}

/** Set (or clear, with `null`) one attachment's cached file path. */
export async function setAttachmentLocalPath(
  id: string,
  localPath: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute("UPDATE attachments SET local_path = $1 WHERE id = $2", [
    localPath,
    id,
  ]);
}

/** Delete a conversation and all its messages and attachments. */
export async function deleteConversation(id: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM attachments WHERE message_id IN " +
      "(SELECT id FROM messages WHERE conversation_id = $1)",
    [id],
  );
  await db.execute("DELETE FROM messages WHERE conversation_id = $1", [id]);
  await db.execute("DELETE FROM conversations WHERE id = $1", [id]);
}

/**
 * Delete every local conversation NOT in `keepIds` (with its messages
 * and attachments) — the prune step once a full conversation snapshot
 * has landed. An empty keep list wipes all non-restored conversations.
 *
 * Round 50 backups: rows restored from a `.smsbk` file (`restored =
 * 1`) are KEPT — the phone no longer has them by definition, so
 * pruning them would silently wipe the restore on the next sync.
 * The flag clears for every id the phone's snapshot DOES include
 * (the phone claims the row again, so it needs no protection), so
 * a restored row the phone later deletes is pruned like any other.
 */
export async function pruneConversations(keepIds: string[]): Promise<void> {
  const db = await getDb();
  if (keepIds.length === 0) {
    await db.execute(
      "DELETE FROM attachments WHERE message_id IN " +
        "(SELECT id FROM messages WHERE conversation_id IN " +
        "(SELECT id FROM conversations WHERE restored = 0))",
    );
    await db.execute(
      "DELETE FROM messages WHERE conversation_id IN " +
        "(SELECT id FROM conversations WHERE restored = 0)",
    );
    await db.execute("DELETE FROM conversations WHERE restored = 0");
    return;
  }
  const params = keepIds.map((_, i) => `$${i + 1}`).join(", ");
  // The phone claims these rows — they need no restore protection.
  await db.execute(
    `UPDATE conversations SET restored = 0 WHERE id IN (${params})`,
    keepIds,
  );
  await db.execute(
    "DELETE FROM attachments WHERE message_id IN " +
      `(SELECT id FROM messages WHERE conversation_id NOT IN (${params}) ` +
      "AND conversation_id NOT IN (SELECT id FROM conversations WHERE restored = 1))",
    keepIds,
  );
  await db.execute(
    `DELETE FROM messages WHERE conversation_id NOT IN (${params}) ` +
      "AND conversation_id NOT IN (SELECT id FROM conversations WHERE restored = 1)",
    keepIds,
  );
  await db.execute(
    `DELETE FROM conversations WHERE id NOT IN (${params}) AND restored = 0`,
    keepIds,
  );
}

/**
 * Round 50 backups — insert conversations, skipping ids that already
 * exist (`ON CONFLICT(id) DO NOTHING`). A restore reuses an existing
 * row as-is — it must never overwrite live state (title, flags,
 * unread) with an older snapshot. Like `upsertConversations`, this
 * never touches `history_complete` / `min_synced_id` /
 * `sticky_category` / `restored`. Returns the number of rows
 * actually inserted.
 */
export async function insertConversationsIgnore(
  conversations: Conversation[],
): Promise<number> {
  if (conversations.length === 0) return 0;
  const db = await getDb();
  let imported = 0;
  for (let i = 0; i < conversations.length; i += 100) {
    const chunk = conversations.slice(i, i + 100);
    const values: unknown[] = [];
    for (const c of chunk) {
      values.push(
        c.id,
        c.title,
        c.isGroup ? 1 : 0,
        c.lastMessage,
        c.lastMessageAt,
        c.unread,
        c.threadId ?? null,
        JSON.stringify(c.addresses ?? []),
        c.displayName ?? null,
        c.customName ?? null,
        c.pinned ? 1 : 0,
        c.archived ? 1 : 0,
        c.muted ? 1 : 0,
        c.blocked ? 1 : 0,
        c.messageCount ?? 0,
        c.pinnedMessageId ?? null,
        c.pinnedMessageAt ?? null,
        c.encrypted ? 1 : 0,
      );
    }
    const result = await db.execute(
      `INSERT INTO conversations (${CONVERSATION_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, CONVERSATION_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO NOTHING`,
      values,
    );
    imported += result.rowsAffected;
  }
  return imported;
}

/**
 * Round 50 backups — the ids in `ids` that already have a message
 * row. The restore counts imported vs skipped exactly (and merges
 * local-only flags onto the existing rows) without trusting
 * `rowsAffected` alone.
 */
export async function findExistingMessageIds(
  ids: string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  if (ids.length === 0) return found;
  const db = await getDb();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const params = chunk.map((_, j) => `$${j + 1}`).join(", ");
    const rows = await db.select<{ id: string }[]>(
      `SELECT id FROM messages WHERE id IN (${params})`,
      chunk,
    );
    for (const row of rows) found.add(row.id);
  }
  return found;
}

/**
 * Round 50 backups — mark conversations as restored (local-only
 * until the phone claims them; see `pruneConversations`). Only the
 * restore path sets this flag; the sync engine only clears it, when
 * the phone's snapshot includes the id.
 */
export async function markConversationsRestored(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDb();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const params = chunk.map((_, j) => `$${j + 1}`).join(", ");
    await db.execute(
      `UPDATE conversations SET restored = 1 WHERE id IN (${params})`,
      chunk,
    );
  }
}

/**
 * Round 50 backups — insert messages, skipping rows whose id already
 * exists (`ON CONFLICT(id) DO NOTHING`). A restore must never
 * overwrite live state with an older snapshot: the sync upsert
 * (`upsertMessages`) would clobber newer read/starred/status values
 * with the backup's. Returns the number of rows actually inserted
 * (the rest were already present). Attachments are never ridden
 * along — a `.smsbk` carries no attachment bytes, so every restored
 * message lands with `attachments_count` 0, like the phone's
 * restore (which zeroes the counter for the same reason).
 */
export async function insertMessagesIgnore(messages: Message[]): Promise<number> {
  if (messages.length === 0) return 0;
  const db = await getDb();
  let imported = 0;
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const values: unknown[] = [];
    for (const m of chunk) {
      values.push(
        m.id,
        m.conversationId,
        m.body,
        m.isOutgoing ? 1 : 0,
        m.timestamp,
        m.status,
        m.address ?? "",
        m.type ?? "sms",
        m.dateSent ?? null,
        m.read ? 1 : 0,
        m.starred ? 1 : 0,
        m.errorCode ?? null,
        m.replyToMessageId ?? null,
        m.reaction ?? null,
        m.reactionBy ?? null,
        m.reactionIsOwn ? 1 : 0,
        // Round 69, item 3(a) — a restored message carries no read
        // receipt: `read_at` is NULL (never read, or unknown).
        null,
        0,
        m.encrypted ? 1 : 0,
        m.decryptFailed ? 1 : 0,
        m.e2eMessageId ?? null,
        m.editedAt ?? null,
        m.editRevision ?? null,
      );
    }
    const result = await db.execute(
      `INSERT INTO messages (${MESSAGE_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, MESSAGE_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO NOTHING`,
      values,
    );
    imported += result.rowsAffected;
  }
  return imported;
}

/**
 * Round 50 backups — merge the local-only flags a restore carries
 * onto rows that already exist (the phone's system store knows
 * neither flag, so the backup is their only carrier — the phone's
 * `fusionnerDrapeauxLocaux`, same compromise: starred OR-merges, a
 * reaction lands only when the row has none). Safe to run for every
 * backup message with a flag: on a freshly inserted row both
 * updates are no-ops (the insert already carried the values).
 */
export async function mergeRestoredMessageFlags(
  starredIds: string[],
  reactions: { id: string; reaction: string }[],
): Promise<void> {
  const db = await getDb();
  for (let i = 0; i < starredIds.length; i += 500) {
    const chunk = starredIds.slice(i, i + 500);
    const params = chunk.map((_, j) => `$${j + 1}`).join(", ");
    await db.execute(
      `UPDATE messages SET starred = 1 WHERE id IN (${params}) AND starred = 0`,
      chunk,
    );
  }
  for (const { id, reaction } of reactions) {
    await db.execute(
      "UPDATE messages SET reaction = $1 WHERE id = $2 AND reaction IS NULL",
      [reaction, id],
    );
  }
}

/** Mark a conversation read: unread count to 0, all its messages read. */
export async function markConversationRead(id: string): Promise<void> {
  const db = await getDb();
  await db.execute("UPDATE conversations SET unread = 0 WHERE id = $1", [id]);
  await db.execute(
    "UPDATE messages SET read = 1 WHERE conversation_id = $1",
    [id],
  );
}

/** Flags the desktop toggles locally (optimistic, local-only — the phone overwrites them on the next sync). */
export interface ConversationFlags {
  pinned?: boolean;
  archived?: boolean;
  muted?: boolean;
  blocked?: boolean;
}

export async function updateConversationFlags(
  id: string,
  flags: ConversationFlags,
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [];
  let n = 1;
  for (const [column, value] of [
    ["pinned", flags.pinned],
    ["archived", flags.archived],
    ["muted", flags.muted],
    ["blocked", flags.blocked],
  ] as const) {
    if (value !== undefined) {
      sets.push(`${column} = $${n++}`);
      values.push(value ? 1 : 0);
    }
  }
  if (sets.length === 0) return;
  values.push(id);
  const db = await getDb();
  await db.execute(
    `UPDATE conversations SET ${sets.join(", ")} WHERE id = $${n}`,
    values,
  );
}

/** Advance one conversation's walk frontier (see `upsertConversations`). */
export async function setConversationFrontier(
  id: string,
  minSyncedId: string | null,
  historyComplete: boolean,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE conversations SET min_synced_id = $1, history_complete = $2 WHERE id = $3",
    [minSyncedId, historyComplete ? 1 : 0, id],
  );
}

/**
 * Round 35 — set (or clear, with `null`) one conversation's sticky
 * category (see `classifyConversation`). The value is computed from
 * full message bodies at receive time and by the backfill; it is
 * deliberately NOT part of `upsertConversations` — a wire row must
 * never reset it, like the walk frontier.
 */
export async function setStickyCategory(
  id: string,
  category: MessageCategory | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE conversations SET sticky_category = $1 WHERE id = $2",
    [category, id],
  );
}

/**
 * Mark conversations' history complete without touching the frontier.
 * Used when a sync mode fetches no history by choice (`new_only`): the
 * snapshot conversations have no walk to finish, so gap-fill must
 * never pick them up.
 */
export async function markConversationsComplete(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDb();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const params = chunk.map((_, j) => `$${j + 1}`).join(", ");
    await db.execute(
      `UPDATE conversations SET history_complete = 1 WHERE id IN (${params})`,
      chunk,
    );
  }
}

/** Fields a `message_updated` frame can change (partial — only present fields). */
export interface MessageFieldPatch {
  status?: MessageStatus;
  reaction?: string | null;
  /** Round 54 — the reactor's raw address (null clears it with the reaction). */
  reactionBy?: string | null;
  /** Round 54 — true only when the reaction is the user's own. */
  reactionIsOwn?: boolean;
  read?: boolean;
  starred?: boolean;
  /** Round 69, item 3(a) — the peer's first-read time (epoch ms). */
  readAt?: number | null;
  /** E2E edit — the edited body. */
  body?: string;
  /** E2E edit — when it was edited (epoch ms; null clears). */
  editedAt?: number | null;
  /** E2E edit — the hub's edit counter (null clears). */
  editRevision?: number | null;
  /** E2E edit/delete — the hub's stable encrypted-message id. */
  e2eMessageId?: string | null;
}

export async function updateMessageFields(
  id: string,
  patch: MessageFieldPatch,
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [];
  let n = 1;
  if (patch.status !== undefined) {
    sets.push(`status = $${n++}`);
    values.push(patch.status);
  }
  if (patch.reaction !== undefined) {
    sets.push(`reaction = $${n++}`);
    values.push(patch.reaction);
  }
  if (patch.reactionBy !== undefined) {
    sets.push(`reaction_by = $${n++}`);
    values.push(patch.reactionBy);
  }
  if (patch.reactionIsOwn !== undefined) {
    sets.push(`reaction_is_own = $${n++}`);
    values.push(patch.reactionIsOwn ? 1 : 0);
  }
  if (patch.read !== undefined) {
    sets.push(`read = $${n++}`);
    values.push(patch.read ? 1 : 0);
  }
  if (patch.readAt !== undefined) {
    sets.push(`read_at = $${n++}`);
    values.push(patch.readAt);
  }
  if (patch.starred !== undefined) {
    sets.push(`starred = $${n++}`);
    values.push(patch.starred ? 1 : 0);
  }
  if (patch.body !== undefined) {
    sets.push(`body = $${n++}`);
    values.push(patch.body);
  }
  if (patch.editedAt !== undefined) {
    sets.push(`edited_at = $${n++}`);
    values.push(patch.editedAt);
  }
  if (patch.editRevision !== undefined) {
    sets.push(`edit_revision = $${n++}`);
    values.push(patch.editRevision);
  }
  if (patch.e2eMessageId !== undefined) {
    sets.push(`e2e_message_id = $${n++}`);
    values.push(patch.e2eMessageId);
  }
  if (sets.length === 0) return;
  values.push(id);
  const db = await getDb();
  await db.execute(
    `UPDATE messages SET ${sets.join(", ")} WHERE id = $${n}`,
    values,
  );
}

/**
 * Delete one message row and its attachment rows (E2E delete /
 * delete-for-me). Returns the attachment ids + cached file paths so the
 * caller can remove the bytes once the delete is confirmed — the
 * files deliberately outlive an optimistic delete, so a hub
 * refusal can restore the row with its media intact.
 */
export async function deleteMessageRow(
  id: string,
): Promise<{ id: string; localPath: string | null }[]> {
  const db = await getDb();
  const rows = await db.select<{ id: string; local_path: string | null }[]>(
    "SELECT id, local_path FROM attachments WHERE message_id = $1",
    [id],
  );
  await db.execute("DELETE FROM attachments WHERE message_id = $1", [id]);
  await db.execute("DELETE FROM messages WHERE id = $1", [id]);
  return rows.map((row) => ({ id: row.id, localPath: row.local_path }));
}

/**
 * Set one conversation's list preview (text + time) — the local
 * recompute after an edit/delete of its latest message, until the
 * hub's `conversation_updated` echo overwrites it.
 */
export async function updateConversationPreview(
  id: string,
  lastMessage: string,
  lastMessageAt: number,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE conversations SET last_message = $1, last_message_at = $2 WHERE id = $3",
    [lastMessage, lastMessageAt, id],
  );
}

/** The stored sync state for one hub, or null when never synced. */
export async function getSyncState(hubId: string): Promise<SyncState | null> {
  const db = await getDb();
  const rows = await db.select<SyncStateRow[]>(
    "SELECT * FROM sync_state WHERE hub_id = $1 LIMIT 1",
    [hubId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    hubId: row.hub_id,
    mode: row.mode === "new_only" ? "new_only" : "full",
    globalLastMessageId: row.global_last_message_id,
    noteLastMessageId: row.note_last_message_id ?? "0",
    initialSyncDone: row.initial_sync_done === 1,
    lastSyncAt: row.last_sync_at,
  };
}

export async function saveSyncState(state: SyncState): Promise<void> {
  const db = await getDb();
  await db.execute(
    "INSERT INTO sync_state (hub_id, mode, global_last_message_id, note_last_message_id, initial_sync_done, last_sync_at) " +
      "VALUES ($1, $2, $3, $4, $5, $6) " +
      "ON CONFLICT(hub_id) DO UPDATE SET mode = excluded.mode, " +
      "global_last_message_id = excluded.global_last_message_id, " +
      "note_last_message_id = excluded.note_last_message_id, " +
      "initial_sync_done = excluded.initial_sync_done, " +
      "last_sync_at = excluded.last_sync_at",
    [
      state.hubId,
      state.mode as string,
      state.globalLastMessageId,
      state.noteLastMessageId ?? "0",
      state.initialSyncDone ? 1 : 0,
      state.lastSyncAt,
    ],
  );
}

/**
 * Wipe the whole local cache (conversations, messages, attachments,
 * contacts, notes, E2E peers + notices) plus this hub's sync state —
 * the "Re-sync messages" action. The next connect re-prompts for the
 * sync mode.
 */
export async function wipeCache(hubId: string): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM attachments");
  await db.execute("DELETE FROM messages");
  await db.execute("DELETE FROM conversations");
  await db.execute("DELETE FROM note_attachments");
  await db.execute("DELETE FROM note_messages");
  await db.execute("DELETE FROM notes");
  await db.execute("DELETE FROM contact_phones");
  await db.execute("DELETE FROM e2e_peers");
  await db.execute("DELETE FROM e2e_notices");
  await db.execute("DELETE FROM sync_state WHERE hub_id = $1", [hubId]);
}

// ---------------------------------------------------------------------------
// Round 42: E2E safety numbers + in-thread notices (schema v8; round 49
// adds the `subject` column on `e2e_notices`, schema v10)
// ---------------------------------------------------------------------------

/** Rows of the `e2e_peers` table, exactly as SQLite returns them. */
interface E2ePeerRow {
  address: string;
  state: string;
  safety_number: string | null;
  verified: number;
}

/** Rows of the `e2e_notices` table, exactly as SQLite returns them. */
interface E2eNoticeRow {
  id: string;
  conversation_id: string;
  kind: string;
  date: number;
  // Round 49 (schema v10) — the subject address, or null for the
  // 1:1 kinds and for rows cached before the migration.
  subject: string | null;
}

const E2E_PEER_STATES: ReadonlySet<string> = new Set([
  "encrypted",
  "probing",
  "unknown",
  "not_relay",
]);

const E2E_NOTICE_KINDS: ReadonlySet<string> = new Set([
  "activated",
  "key_changed",
  "key_changed_verified",
  "deactivated",
  "group_activated",
  "group_deactivated",
  "group_key_changed",
  "group_key_changed_verified",
]);

function rowToE2ePeer(row: E2ePeerRow): E2ePeer {
  return {
    address: row.address,
    // A state written by a newer build the desktop doesn't know
    // reads as "unknown" — never a crash, never a wrong badge.
    state: (E2E_PEER_STATES.has(row.state)
      ? row.state
      : "unknown") as E2ePeerState,
    // Stored verbatim, read verbatim — the formatted string is never
    // derived or reformatted on this side.
    safetyNumber: row.safety_number,
    verified: row.verified === 1,
  };
}

function rowToE2eNotice(row: E2eNoticeRow): E2eNotice {
  const notice: E2eNotice = {
    id: row.id,
    conversationId: row.conversation_id,
    // An unknown kind reads as "activated" (mobile's fallback rule).
    kind: (E2E_NOTICE_KINDS.has(row.kind)
      ? row.kind
      : "activated") as E2eNoticeKind,
    date: row.date,
  };
  // A null subject (pre-migration rows, 1:1 kinds) reads as
  // absent — the renderer falls back to subject-less wording.
  if (row.subject != null && row.subject !== "") notice.subject = row.subject;
  return notice;
}

/** All cached E2E peers, by address. */
export async function listE2ePeers(): Promise<E2ePeer[]> {
  const db = await getDb();
  const rows = await db.select<E2ePeerRow[]>(
    "SELECT * FROM e2e_peers ORDER BY address ASC",
  );
  return rows.map(rowToE2ePeer);
}

/** All cached E2E notices, oldest first. */
export async function listE2eNotices(): Promise<E2eNotice[]> {
  const db = await getDb();
  const rows = await db.select<E2eNoticeRow[]>(
    "SELECT * FROM e2e_notices ORDER BY date ASC, CAST(id AS INTEGER) ASC",
  );
  return rows.map(rowToE2eNotice);
}

/** One thread's cached E2E notices, oldest first. */
export async function listE2eNoticesForConversation(
  conversationId: string,
): Promise<E2eNotice[]> {
  const db = await getDb();
  const rows = await db.select<E2eNoticeRow[]>(
    "SELECT * FROM e2e_notices WHERE conversation_id = $1 " +
      "ORDER BY date ASC, CAST(id AS INTEGER) ASC",
    [conversationId],
  );
  return rows.map(rowToE2eNotice);
}

/**
 * Replace the whole E2E peer set — the phone is the source of truth
 * and sends the full set on connect and on every change, so a
 * wholesale replace (delete + insert) is the only correct write: a
 * peer the phone no longer lists must disappear, not linger. No
 * transaction API exists on the plugin-sql JS side (see the module
 * header); the delete lands first and the inserts follow in 100-row
 * chunks, and the next full set heals a half-written replace.
 */
export async function replaceE2ePeers(peers: E2ePeer[]): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM e2e_peers");
  if (peers.length === 0) return;
  for (let i = 0; i < peers.length; i += 100) {
    const chunk = peers.slice(i, i + 100);
    const values: unknown[] = [];
    for (const p of chunk) {
      values.push(p.address, p.state, p.safetyNumber, p.verified ? 1 : 0);
    }
    await db.execute(
      "INSERT INTO e2e_peers (address, state, safety_number, verified) " +
        `VALUES ${placeholders(chunk.length, 4)}`,
      values,
    );
  }
}

/**
 * Replace the whole E2E notice set — same wholesale rule as
 * `replaceE2ePeers`: the phone sends the full set, so the cache
 * mirrors it exactly.
 */
export async function replaceE2eNotices(notices: E2eNotice[]): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM e2e_notices");
  if (notices.length === 0) return;
  for (let i = 0; i < notices.length; i += 100) {
    const chunk = notices.slice(i, i + 100);
    const values: unknown[] = [];
    for (const n of chunk) {
      values.push(n.id, n.conversationId, n.kind, n.date, n.subject ?? null);
    }
    await db.execute(
      "INSERT INTO e2e_notices (id, conversation_id, kind, date, subject) " +
        `VALUES ${placeholders(chunk.length, 5)}`,
      values,
    );
  }
}

// ---------------------------------------------------------------------------
// Round 36: notes (schema v6 — see the module header for the encryption
// boundary: plaintext in memory, ciphertext in these tables)
// ---------------------------------------------------------------------------

/** All notes, most recent first (titles + previews decrypted). */
export async function listNotes(): Promise<Note[]> {
  const db = await getDb();
  const rows = await db.select<NoteRow[]>(
    "SELECT * FROM notes ORDER BY last_message_at DESC",
  );
  if (rows.length === 0) return [];
  // One batch decrypt for every title + preview (null previews stay
  // null — they are not ciphertext).
  const ciphertexts: (string | null)[] = [];
  for (const row of rows) {
    ciphertexts.push(row.title, row.last_message_preview);
  }
  const decrypted = await decryptManyBestEffort(
    ciphertexts,
    UNREADABLE_NOTE_TEXT,
  );
  return rows.map((row, i) => ({
    id: row.id,
    title: decrypted[i * 2] ?? UNREADABLE_NOTE_TEXT,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastMessageAt: row.last_message_at,
    lastMessagePreview: decrypted[i * 2 + 1],
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    messageCount: row.message_count,
    bubbleColorArgb: row.bubble_color_argb,
    historyComplete: row.history_complete === 1,
    minSyncedId: row.min_synced_id,
    restored: row.restored === 1,
  }));
}

/** One cached note by id, or null. */
export async function getNote(noteId: string): Promise<Note | null> {
  const db = await getDb();
  const rows = await db.select<NoteRow[]>(
    "SELECT * FROM notes WHERE id = $1",
    [noteId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const decrypted = await decryptManyBestEffort(
    [row.title, row.last_message_preview],
    UNREADABLE_NOTE_TEXT,
  );
  return {
    id: row.id,
    title: decrypted[0] ?? UNREADABLE_NOTE_TEXT,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastMessageAt: row.last_message_at,
    lastMessagePreview: decrypted[1],
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    messageCount: row.message_count,
    bubbleColorArgb: row.bubble_color_argb,
    historyComplete: row.history_complete === 1,
    minSyncedId: row.min_synced_id,
    restored: row.restored === 1,
  };
}

/** One note's messages, oldest first, with each message's attachments. */
export async function listNoteMessages(noteId: string): Promise<NoteMessage[]> {
  const db = await getDb();
  const rows = await db.select<NoteMessageRow[]>(
    "SELECT * FROM note_messages WHERE note_id = $1 " +
      "ORDER BY timestamp ASC, CAST(id AS INTEGER) ASC",
    [noteId],
  );
  if (rows.length === 0) return [];
  const attachments = await db.select<NoteAttachmentRow[]>(
    "SELECT a.* FROM note_attachments a JOIN note_messages m ON m.id = a.note_message_id " +
      "WHERE m.note_id = $1",
    [noteId],
  );
  const byMessage = groupNoteAttachments(attachments);
  const bodies = await decryptManyBestEffort(
    rows.map((row) => row.body),
    UNREADABLE_NOTE_TEXT,
  );
  return rows.map((row, i) => ({
    id: row.id,
    noteId: row.note_id,
    body: bodies[i] ?? UNREADABLE_NOTE_TEXT,
    timestamp: row.timestamp,
    ...(row.edited === 1 ? { edited: true } : {}),
    // Round 71, item 18 — absent on pre-migration rows, where the
    // column does not exist yet (undefined, not null).
    ...(row.reply_to_message_id
      ? { replyToMessageId: row.reply_to_message_id }
      : {}),
    ...(byMessage.has(row.id)
      ? { syncAttachments: byMessage.get(row.id) }
      : {}),
  }));
}

/**
 * Every cached note message, grouped by note — the launch load, in
 * two queries instead of one per note. Threads come back oldest first.
 */
export async function listAllNoteMessages(): Promise<
  Record<string, NoteMessage[]>
> {
  const db = await getDb();
  const rows = await db.select<NoteMessageRow[]>(
    "SELECT * FROM note_messages ORDER BY timestamp ASC, CAST(id AS INTEGER) ASC",
  );
  const attachments = await db.select<NoteAttachmentRow[]>(
    "SELECT * FROM note_attachments",
  );
  const byMessage = groupNoteAttachments(attachments);
  const bodies = await decryptManyBestEffort(
    rows.map((row) => row.body),
    UNREADABLE_NOTE_TEXT,
  );
  const byNote: Record<string, NoteMessage[]> = {};
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const list = byNote[row.note_id] ?? [];
    list.push({
      id: row.id,
      noteId: row.note_id,
      body: bodies[i] ?? UNREADABLE_NOTE_TEXT,
      timestamp: row.timestamp,
      ...(row.edited === 1 ? { edited: true } : {}),
      ...(row.reply_to_message_id
        ? { replyToMessageId: row.reply_to_message_id }
        : {}),
      ...(byMessage.has(row.id)
        ? { syncAttachments: byMessage.get(row.id) }
        : {}),
    });
    byNote[row.note_id] = list;
  }
  return byNote;
}

/** One note message by id, for attachment resolution. */
export async function getNoteMessageById(
  id: string,
): Promise<NoteMessage | null> {
  const db = await getDb();
  const rows = await db.select<NoteMessageRow[]>(
    "SELECT * FROM note_messages WHERE id = $1 LIMIT 1",
    [id],
  );
  if (rows.length === 0) return null;
  const attachments = await db.select<NoteAttachmentRow[]>(
    "SELECT * FROM note_attachments WHERE note_message_id = $1",
    [id],
  );
  const body = (
    await decryptManyBestEffort([rows[0].body], UNREADABLE_NOTE_TEXT)
  )[0];
  return {
    id: rows[0].id,
    noteId: rows[0].note_id,
    body: body ?? UNREADABLE_NOTE_TEXT,
    timestamp: rows[0].timestamp,
    ...(rows[0].edited === 1 ? { edited: true } : {}),
    ...(rows[0].reply_to_message_id
      ? { replyToMessageId: rows[0].reply_to_message_id }
      : {}),
    ...(attachments.length > 0
      ? { syncAttachments: attachments.map(rowToNoteAttachment) }
      : {}),
  };
}

/**
 * How many messages are cached for one note — the fetch-on-open gate
 * (a full thread read just to test emptiness would be wasteful on big
 * notes).
 */
export async function countNoteMessages(noteId: string): Promise<number> {
  const db = await getDb();
  const rows = await db.select<{ count: number }[]>(
    "SELECT COUNT(*) AS count FROM note_messages WHERE note_id = $1",
    [noteId],
  );
  return rows[0]?.count ?? 0;
}

const NOTE_COLUMNS = [
  "id",
  "title",
  "created_at",
  "updated_at",
  "last_message_at",
  "last_message_preview",
  "pinned",
  "archived",
  "message_count",
  "bubble_color_argb",
];

/**
 * Upsert notes. Titles + previews are encrypted before the write
 * (one invoke per value, in parallel — notes are few). Deliberately
 * does NOT touch `history_complete` / `min_synced_id` — those are
 * the walk frontier, owned by `setNoteFrontier`, and a note row
 * arriving from the phone must never reset them.
 */
export async function upsertNotes(notes: Note[]): Promise<void> {
  if (notes.length === 0) return;
  const db = await getDb();
  const update = NOTE_COLUMNS.slice(1)
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");
  for (let i = 0; i < notes.length; i += 100) {
    const chunk = notes.slice(i, i + 100);
    const encrypted = await Promise.all(
      chunk.map(async (n) => ({
        title: await encryptNoteText(n.title),
        preview:
          n.lastMessagePreview === null
            ? null
            : await encryptNoteText(n.lastMessagePreview),
      })),
    );
    const values: unknown[] = [];
    for (let j = 0; j < chunk.length; j++) {
      const n = chunk[j];
      values.push(
        n.id,
        encrypted[j].title,
        n.createdAt,
        n.updatedAt,
        n.lastMessageAt,
        encrypted[j].preview,
        n.pinned ? 1 : 0,
        n.archived ? 1 : 0,
        n.messageCount,
        n.bubbleColorArgb ?? null,
      );
    }
    await db.execute(
      `INSERT INTO notes (${NOTE_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, NOTE_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO UPDATE SET ${update}`,
      values,
    );
  }
}

const NOTE_MESSAGE_COLUMNS = [
  "id",
  "note_id",
  "body",
  "timestamp",
  "attachments_count",
  "edited",
  // Round 71, item 18 (schema v15): the quoted entry's id, when
  // this entry is a reply.
  "reply_to_message_id",
];

/**
 * Upsert note messages. Bodies are encrypted before the write.
 * Attachments ride along on each message (`syncAttachments`) and are
 * upserted with it, so a batch lands as messages + attachments in
 * one call.
 */
export async function upsertNoteMessages(
  messages: NoteMessage[],
): Promise<void> {
  if (messages.length === 0) return;
  const db = await getDb();
  const update = NOTE_MESSAGE_COLUMNS.slice(1)
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const encryptedBodies = await Promise.all(
      chunk.map((m) => encryptNoteText(m.body)),
    );
    const values: unknown[] = [];
    const attachments: SyncAttachment[] = [];
    for (let j = 0; j < chunk.length; j++) {
      const m = chunk[j];
      values.push(
        m.id,
        m.noteId,
        encryptedBodies[j],
        m.timestamp,
        m.syncAttachments?.length ?? 0,
        m.edited ? 1 : 0,
        m.replyToMessageId ?? null,
      );
      if (m.syncAttachments) attachments.push(...m.syncAttachments);
    }
    await db.execute(
      `INSERT INTO note_messages (${NOTE_MESSAGE_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, NOTE_MESSAGE_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO UPDATE SET ${update}`,
      values,
    );
    if (attachments.length > 0) await upsertNoteAttachments(attachments);
  }
}

const NOTE_ATTACHMENT_COLUMNS = [
  "id",
  "note_message_id",
  "mime_type",
  "file_name",
  "size_bytes",
  "width",
  "height",
  "duration_ms",
  "local_path",
];

/**
 * Upsert note attachment metadata. `local_path` is never clobbered
 * by a metadata-only upsert: once the downloader stores bytes, later
 * metadata refreshes keep the stored path.
 */
export async function upsertNoteAttachments(
  attachments: SyncAttachment[],
): Promise<void> {
  if (attachments.length === 0) return;
  const db = await getDb();
  const update = NOTE_ATTACHMENT_COLUMNS.slice(1)
    .map((c) =>
      c === "local_path"
        ? "local_path = COALESCE(excluded.local_path, note_attachments.local_path)"
        : `${c} = excluded.${c}`,
    )
    .join(", ");
  for (let i = 0; i < attachments.length; i += 100) {
    const chunk = attachments.slice(i, i + 100);
    const values: unknown[] = [];
    for (const a of chunk) {
      values.push(
        a.id,
        a.messageId,
        a.mimeType,
        a.fileName,
        a.sizeBytes,
        a.width,
        a.height,
        a.durationMs,
        a.localPath,
      );
    }
    await db.execute(
      `INSERT INTO note_attachments (${NOTE_ATTACHMENT_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, NOTE_ATTACHMENT_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO UPDATE SET ${update}`,
      values,
    );
  }
}

/** Set (or clear, with `null`) one note attachment's cached file path. */
export async function setNoteAttachmentLocalPath(
  id: string,
  localPath: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE note_attachments SET local_path = $1 WHERE id = $2",
    [localPath, id],
  );
}

/** Delete a note and all its messages and attachments. */
export async function deleteNote(id: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM note_attachments WHERE note_message_id IN " +
      "(SELECT id FROM note_messages WHERE note_id = $1)",
    [id],
  );
  await db.execute("DELETE FROM note_messages WHERE note_id = $1", [id]);
  await db.execute("DELETE FROM notes WHERE id = $1", [id]);
}

/** Every cached entry id of one note (the `note_message_ids` reconcile). */
export async function listNoteMessageIds(noteId: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db.select<{ id: string }[]>(
    "SELECT id FROM note_messages WHERE note_id = $1",
    [noteId],
  );
  return rows.map((row) => row.id);
}

/** Delete one note message and its attachments. */
export async function deleteNoteMessage(
  noteId: string,
  messageId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM note_attachments WHERE note_message_id = $1",
    [messageId],
  );
  await db.execute(
    "DELETE FROM note_messages WHERE id = $1 AND note_id = $2",
    [messageId, noteId],
  );
}

/**
 * Delete every local note NOT in `keepIds` (with its messages and
 * attachments) — the prune step once a full notes snapshot has
 * landed. An empty keep list wipes all non-restored notes.
 *
 * Round 50 backups: restored notes (`restored = 1`) are KEPT, and
 * the flag clears for ids the phone's snapshot includes — same rule
 * as `pruneConversations`. (A restored note keeps its backup UUID
 * as its id, so the phone's snapshot — Room ids — never includes
 * it; the sync engine merges restored notes by title + created-at
 * instead, see `findRestoredNoteTwins`.)
 */
export async function pruneNotes(keepIds: string[]): Promise<void> {
  const db = await getDb();
  if (keepIds.length === 0) {
    await db.execute(
      "DELETE FROM note_attachments WHERE note_message_id IN " +
        "(SELECT id FROM note_messages WHERE note_id IN " +
        "(SELECT id FROM notes WHERE restored = 0))",
    );
    await db.execute(
      "DELETE FROM note_messages WHERE note_id IN " +
        "(SELECT id FROM notes WHERE restored = 0)",
    );
    await db.execute("DELETE FROM notes WHERE restored = 0");
    return;
  }
  const params = keepIds.map((_, i) => `$${i + 1}`).join(", ");
  // The phone claims these notes — they need no restore protection.
  await db.execute(
    `UPDATE notes SET restored = 0 WHERE id IN (${params})`,
    keepIds,
  );
  await db.execute(
    "DELETE FROM note_attachments WHERE note_message_id IN " +
      `(SELECT id FROM note_messages WHERE note_id NOT IN (${params}) ` +
      "AND note_id NOT IN (SELECT id FROM notes WHERE restored = 1))",
    keepIds,
  );
  await db.execute(
    `DELETE FROM note_messages WHERE note_id NOT IN (${params}) ` +
      "AND note_id NOT IN (SELECT id FROM notes WHERE restored = 1)",
    keepIds,
  );
  await db.execute(
    `DELETE FROM notes WHERE id NOT IN (${params}) AND restored = 0`,
    keepIds,
  );
}

/**
 * Round 50 backups — insert notes, skipping ids that already exist
 * (`ON CONFLICT(id) DO NOTHING`). A restore reuses an existing row
 * as-is — it must never overwrite live state with an older
 * snapshot. Titles + previews are encrypted before the write, like
 * `upsertNotes`, and the walk frontier is untouched. Returns the
 * number of rows actually inserted.
 */
export async function insertNotesIgnore(notes: Note[]): Promise<number> {
  if (notes.length === 0) return 0;
  const db = await getDb();
  let imported = 0;
  for (let i = 0; i < notes.length; i += 100) {
    const chunk = notes.slice(i, i + 100);
    const encrypted = await Promise.all(
      chunk.map(async (n) => ({
        title: await encryptNoteText(n.title),
        preview:
          n.lastMessagePreview === null
            ? null
            : await encryptNoteText(n.lastMessagePreview),
      })),
    );
    const values: unknown[] = [];
    for (let j = 0; j < chunk.length; j++) {
      const n = chunk[j];
      values.push(
        n.id,
        encrypted[j].title,
        n.createdAt,
        n.updatedAt,
        n.lastMessageAt,
        encrypted[j].preview,
        n.pinned ? 1 : 0,
        n.archived ? 1 : 0,
        n.messageCount,
        n.bubbleColorArgb ?? null,
      );
    }
    const result = await db.execute(
      `INSERT INTO notes (${NOTE_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, NOTE_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO NOTHING`,
      values,
    );
    imported += result.rowsAffected;
  }
  return imported;
}

/**
 * Round 50 backups — mark notes as restored (local-only until the
 * phone claims them; see `pruneNotes`). Only the restore path sets
 * this flag; the sync engine merges restored notes by title +
 * created-at instead (a restored note keeps its backup UUID as its
 * id, so the phone's snapshot never includes it).
 */
export async function markNotesRestored(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDb();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const params = chunk.map((_, j) => `$${j + 1}`).join(", ");
    await db.execute(
      `UPDATE notes SET restored = 1 WHERE id IN (${params})`,
      chunk,
    );
  }
}

/**
 * Round 50 backups — insert note messages, skipping rows whose id
 * already exists (`ON CONFLICT(id) DO NOTHING`), same rule as
 * `insertMessagesIgnore`: a restore never overwrites live state.
 * Bodies are encrypted before the write, like `upsertNoteMessages`.
 * Attachments are NOT ridden along — the restore writes their files
 * first, then inserts rows via `insertNoteAttachmentsIgnore`.
 * Returns the number of rows actually inserted.
 */
export async function insertNoteMessagesIgnore(
  messages: NoteMessage[],
): Promise<number> {
  if (messages.length === 0) return 0;
  const db = await getDb();
  let imported = 0;
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const encryptedBodies = await Promise.all(
      chunk.map((m) => encryptNoteText(m.body)),
    );
    const values: unknown[] = [];
    for (let j = 0; j < chunk.length; j++) {
      const m = chunk[j];
      values.push(
        m.id,
        m.noteId,
        encryptedBodies[j],
        m.timestamp,
        m.syncAttachments?.length ?? 0,
        m.edited ? 1 : 0,
        m.replyToMessageId ?? null,
      );
    }
    const result = await db.execute(
      `INSERT INTO note_messages (${NOTE_MESSAGE_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, NOTE_MESSAGE_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO NOTHING`,
      values,
    );
    imported += result.rowsAffected;
  }
  return imported;
}

/**
 * Round 50 backups — insert note attachment rows, skipping ids that
 * already exist. The caller writes the encrypted file first and
 * passes its `localPath`; an existing row keeps its own file (the
 * upsert's `COALESCE` rule does not apply here — a restore never
 * overwrites). Returns the number of rows actually inserted.
 */
export async function insertNoteAttachmentsIgnore(
  attachments: SyncAttachment[],
): Promise<number> {
  if (attachments.length === 0) return 0;
  const db = await getDb();
  let imported = 0;
  for (let i = 0; i < attachments.length; i += 100) {
    const chunk = attachments.slice(i, i + 100);
    const values: unknown[] = [];
    for (const a of chunk) {
      values.push(
        a.id,
        a.messageId,
        a.mimeType,
        a.fileName,
        a.sizeBytes,
        a.width,
        a.height,
        a.durationMs,
        a.localPath,
      );
    }
    const result = await db.execute(
      `INSERT INTO note_attachments (${NOTE_ATTACHMENT_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, NOTE_ATTACHMENT_COLUMNS.length)} ` +
        `ON CONFLICT(id) DO NOTHING`,
      values,
    );
    imported += result.rowsAffected;
  }
  return imported;
}

/**
 * Round 50 backups — the ids in `ids` that already have a
 * note-attachment row. The restore writes a file only for
 * attachments without a row: rewriting a file for an existing row
 * would orphan the bytes the row already points at (and a re-run
 * of the same restore must be a cheap no-op, not a full rewrite).
 */
export async function findExistingNoteAttachmentIds(
  ids: string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  if (ids.length === 0) return found;
  const db = await getDb();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const params = chunk.map((_, j) => `$${j + 1}`).join(", ");
    const rows = await db.select<{ id: string }[]>(
      `SELECT id FROM note_attachments WHERE id IN (${params})`,
      chunk,
    );
    for (const row of rows) found.add(row.id);
  }
  return found;
}

/**
 * Round 50 backups — the cached file paths of one note's
 * attachments. The sync-time merge deletes a restored note's files
 * along with its rows (a plain `deleteNote` would orphan them).
 */
export async function getNoteAttachmentPaths(noteId: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db.select<{ local_path: string | null }[]>(
    "SELECT a.local_path FROM note_attachments a " +
      "JOIN note_messages m ON m.id = a.note_message_id WHERE m.note_id = $1",
    [noteId],
  );
  return rows
    .map((row) => row.local_path)
    .filter((path): path is string => path !== null);
}

/** Fields a note row patch can change (partial — only present fields). */
export interface NoteFieldPatch {
  title?: string;
  lastMessagePreview?: string | null;
  lastMessageAt?: number | null;
  pinned?: boolean;
  archived?: boolean;
  messageCount?: number;
}

export async function updateNoteFields(
  id: string,
  patch: NoteFieldPatch,
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [];
  let n = 1;
  if (patch.title !== undefined) {
    sets.push(`title = $${n++}`);
    values.push(await encryptNoteText(patch.title));
  }
  if (patch.lastMessagePreview !== undefined) {
    sets.push(`last_message_preview = $${n++}`);
    values.push(
      patch.lastMessagePreview === null
        ? null
        : await encryptNoteText(patch.lastMessagePreview),
    );
  }
  if (patch.lastMessageAt !== undefined) {
    sets.push(`last_message_at = $${n++}`);
    values.push(patch.lastMessageAt);
  }
  if (patch.pinned !== undefined) {
    sets.push(`pinned = $${n++}`);
    values.push(patch.pinned ? 1 : 0);
  }
  if (patch.archived !== undefined) {
    sets.push(`archived = $${n++}`);
    values.push(patch.archived ? 1 : 0);
  }
  if (patch.messageCount !== undefined) {
    sets.push(`message_count = $${n++}`);
    values.push(patch.messageCount);
  }
  if (sets.length === 0) return;
  values.push(id);
  const db = await getDb();
  await db.execute(
    `UPDATE notes SET ${sets.join(", ")} WHERE id = $${n}`,
    values,
  );
}

/** Fields a `note_message_updated` frame can change (the edited body). */
export interface NoteMessageFieldPatch {
  body?: string;
}

export async function updateNoteMessageFields(
  id: string,
  patch: NoteMessageFieldPatch,
): Promise<void> {
  if (patch.body === undefined) return;
  const db = await getDb();
  await db.execute("UPDATE note_messages SET body = $1 WHERE id = $2", [
    await encryptNoteText(patch.body),
    id,
  ]);
}

/** Advance one note's walk frontier (see `upsertNotes`). */
export async function setNoteFrontier(
  id: string,
  minSyncedId: string | null,
  historyComplete: boolean,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE notes SET min_synced_id = $1, history_complete = $2 WHERE id = $3",
    [minSyncedId, historyComplete ? 1 : 0, id],
  );
}

// ---------------------------------------------------------------------------
// Slice 5: contacts (one row per phone number — see `src/lib/contacts.ts`)
// ---------------------------------------------------------------------------

/** Every stored contact row, for the engine's directory load. */
export async function listContactPhones(): Promise<
  (ContactEntry & { number: string })[]
> {
  const db = await getDb();
  const rows = await db.select<ContactPhoneRow[]>(
    "SELECT * FROM contact_phones ORDER BY display_name ASC",
  );
  return rows.map((row) => ({
    number: row.number,
    displayName: row.display_name,
    hasPhoto: row.has_photo === 1,
    photoUpdatedAt: row.photo_updated_at,
    avatarLocalPath: row.avatar_local_path,
    // A persisted local override (a photo picked here — the
    // directory restores it in `load`, so the picked photo survives
    // a restart). `local_avatar` is 0/1 (NOT NULL since migration
    // 4 — pre-migration rows took the DEFAULT 0).
    localAvatar: row.local_avatar === 1,
    localAvatarBaseline: row.local_avatar_baseline,
  }));
}

const CONTACT_PHONE_COLUMNS = [
  "number",
  "display_name",
  "has_photo",
  "photo_updated_at",
  "avatar_local_path",
];

/**
 * Upsert contact rows. `avatar_local_path` is never clobbered by a
 * metadata-only upsert (the wire rows carry no path): once an avatar
 * is downloaded, later snapshot refreshes keep the stored path — the
 * engine clears it explicitly (via `setContactAvatarPath`) when the
 * photo version changes. Same COALESCE shape as `upsertAttachments`.
 *
 * The local-override columns (`local_avatar`,
 * `local_avatar_baseline`) are NOT in this upsert at all: wire rows
 * never carry them (the phone knows nothing of a photo picked here),
 * and the upsert's only honest value for them would be NULL — which
 * the INSERT cannot take, because `local_avatar` is NOT NULL
 * (migration 4; the ON CONFLICT COALESCE only guarded the conflict
 * path, so every new row failed with error 1299). New rows take the
 * schema defaults instead (`local_avatar` 0, baseline NULL), and a
 * re-upsert leaves a stored override standing. The override is
 * written only by `setLocalAvatar` / `clearLocalAvatar`.
 */
export async function upsertContactPhones(
  rows: (ContactEntry & { number: string })[],
): Promise<void> {
  if (rows.length === 0) return;
  const db = await getDb();
  const update = CONTACT_PHONE_COLUMNS.slice(1)
    .map((c) =>
      c === "avatar_local_path"
        ? "avatar_local_path = COALESCE(excluded.avatar_local_path, contact_phones.avatar_local_path)"
        : `${c} = excluded.${c}`,
    )
    .join(", ");
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const values: unknown[] = [];
    for (const row of chunk) {
      values.push(
        row.number,
        row.displayName,
        row.hasPhoto ? 1 : 0,
        row.photoUpdatedAt,
        row.avatarLocalPath,
      );
    }
    await db.execute(
      `INSERT INTO contact_phones (${CONTACT_PHONE_COLUMNS.join(", ")}) ` +
        `VALUES ${placeholders(chunk.length, CONTACT_PHONE_COLUMNS.length)} ` +
        `ON CONFLICT(number) DO UPDATE SET ${update}`,
      values,
    );
  }
}

/** Delete contact rows by number (a `contact_deleted` delta, or removed phones). */
export async function deleteContactPhones(numbers: string[]): Promise<void> {
  if (numbers.length === 0) return;
  const db = await getDb();
  // Chunked: SQLite caps bound variables (999 by default), and an
  // address book can hold thousands of numbers.
  for (let i = 0; i < numbers.length; i += 500) {
    const chunk = numbers.slice(i, i + 500);
    const params = chunk.map((_, j) => `$${j + 1}`).join(", ");
    await db.execute(
      `DELETE FROM contact_phones WHERE number IN (${params})`,
      chunk,
    );
  }
}

/**
 * Delete every local contact number NOT in `keepNumbers` — the prune
 * step once a full contact snapshot has landed. The doomed set is
 * computed here (one SELECT + a JS diff) so the deletes stay chunked
 * no matter how large the address book is.
 */
export async function pruneContactPhones(
  keepNumbers: string[],
): Promise<void> {
  const db = await getDb();
  const keep = new Set(keepNumbers);
  const rows = await db.select<{ number: string }[]>(
    "SELECT number FROM contact_phones",
  );
  const doomed = rows
    .map((row) => row.number)
    .filter((number) => !keep.has(number));
  await deleteContactPhones(doomed);
}

/** Set (or clear, with `null`) one number's cached avatar path. */
export async function setContactAvatarPath(
  number: string,
  localPath: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE contact_phones SET avatar_local_path = $1 WHERE number = $2",
    [localPath, number],
  );
}

/**
 * Record a locally picked photo for one number: the override flag +
 * the phone's `photo_updated_at` at pick time (the baseline later
 * snapshot upserts compare against). The avatar path itself is set
 * separately, via `setContactAvatarPath`.
 */
export async function setLocalAvatar(
  number: string,
  baseline: number | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE contact_phones SET local_avatar = 1, local_avatar_baseline = $1 WHERE number = $2",
    [baseline, number],
  );
}

/** Clear a locally picked photo's override flag (the phone's photo replaced it). */
export async function clearLocalAvatar(number: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE contact_phones SET local_avatar = 0, local_avatar_baseline = NULL WHERE number = $1",
    [number],
  );
}

/**
 * Round 62, item 10 — delayed messages in the desktop SQLite store
 * (schema v13, see `src-tauri/src/db.rs`): the Scheduled view's
 * records (`scheduled_messages` — the durable copy of what was
 * localStorage-only) and the hold-before-send queue
 * (`delayed_sends` — one row per text message waiting out its
 * Settings → Sending delay, so a restart mid-delay never loses
 * it). The phone still holds the scheduled rows themselves and
 * sends at the chosen time (SYNC_PROTOCOL.md Phase 2); these tables
 * are the desktop's own records, not a second scheduler.
 */

interface ScheduledMessageRow {
  id: string;
  conversation_id: string;
  title: string;
  body: string;
  send_at: number;
  client_message_id: string | null;
  message_id: string | null;
}

function rowToScheduledMessage(row: ScheduledMessageRow): ScheduledMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    title: row.title,
    body: row.body,
    sendAt: row.send_at,
    ...(row.client_message_id !== null
      ? { clientMessageId: row.client_message_id }
      : {}),
    ...(row.message_id !== null ? { messageId: row.message_id } : {}),
  };
}

/** Every scheduled-message record, earliest send first. */
export async function listScheduledMessages(): Promise<ScheduledMessage[]> {
  const db = await getDb();
  const rows = await db.select<ScheduledMessageRow[]>(
    "SELECT * FROM scheduled_messages ORDER BY send_at ASC",
  );
  return rows.map(rowToScheduledMessage);
}

/**
 * Replace the whole scheduled-message table with `messages` — the
 * save path for the Scheduled view (one write per state change, a
 * handful of rows at most). A full replace, not an upsert: a
 * cancelled / fired schedule must leave no row behind.
 */
export async function replaceScheduledMessages(
  messages: ScheduledMessage[],
): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM scheduled_messages");
  for (const message of messages) {
    await db.execute(
      "INSERT INTO scheduled_messages " +
        "(id, conversation_id, title, body, send_at, client_message_id, message_id) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        message.id,
        message.conversationId,
        message.title,
        message.body,
        message.sendAt,
        message.clientMessageId ?? null,
        message.messageId ?? null,
      ],
    );
  }
}

interface DelayedSendRow {
  id: string;
  conversation_id: string;
  body: string;
  reply_to_message_id: string | null;
  send_at: number;
}

function rowToDelayedSend(row: DelayedSendRow): PendingDelayedSend {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    body: row.body,
    ...(row.reply_to_message_id !== null
      ? { replyToMessageId: row.reply_to_message_id }
      : {}),
    sendAt: row.send_at,
  };
}

/** Every held delayed send, earliest fire first. */
export async function listDelayedSends(): Promise<PendingDelayedSend[]> {
  const db = await getDb();
  const rows = await db.select<DelayedSendRow[]>(
    "SELECT * FROM delayed_sends ORDER BY send_at ASC",
  );
  return rows.map(rowToDelayedSend);
}

/** Insert (or replace) one held delayed send. */
export async function saveDelayedSend(
  send: PendingDelayedSend,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "INSERT OR REPLACE INTO delayed_sends " +
      "(id, conversation_id, body, reply_to_message_id, send_at) " +
      "VALUES ($1, $2, $3, $4, $5)",
    [
      send.id,
      send.conversationId,
      send.body,
      send.replyToMessageId ?? null,
      send.sendAt,
    ],
  );
}

/** Drop one held delayed send (fired, or cancelled). */
export async function deleteDelayedSend(id: string): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM delayed_sends WHERE id = $1", [id]);
}
