/**
 * Desktop backups (round 50, part 5): `.smsbk` / `.notebk` export +
 * restore in Settings, using the EXACT file formats the phone's
 * `BackupService` / `NotesBackupService` write, so a backup written
 * on one device restores on the other:
 *
 *   "SMBK" (or "NTBK") || version(1) || salt(16) || iter(4 BE) || aeadBlob
 *
 * The envelope crypto lives in Rust (`src-tauri/src/backup.rs` —
 * PBKDF2-HMAC-SHA512 + AES-256-GCM, golden-vector tested against
 * Node's crypto); this module owns the JSON payloads (the mobile
 * schemas, field for field), the strict parsers, and the import
 * into the local SQLite cache.
 *
 * ## Restore semantics (the phone is the source of truth)
 *
 * Restored rows land in the desktop's local SQLite ONLY — nothing is
 * ever pushed to the phone, and there is no phone-bound restore path
 * this round. How they interact with the next sync:
 *
 * - **SMS — reconciled by hub id.** The backup carries the phone's
 *   Room ids, and the desktop's ids ARE the phone's Room ids
 *   (stringified), so a restored conversation/message upserts onto
 *   the exact row the phone syncs — no duplicates, ever. Messages
 *   insert-or-ignore (never overwrite live state); the local-only
 *   flags (starred, reaction) merge onto existing rows like the
 *   phone's restore does.
 * - **Restored rows are never silently wiped.** A restored
 *   conversation/note the phone no longer has would be deleted by
 *   the snapshot prune — so restored rows carry the `restored` flag
 *   (schema v11) and the prune keeps them. The flag clears the
 *   moment the phone's snapshot includes the id, so a restored row
 *   the phone later deletes is pruned like any other.
 * - **A backup from another phone (or the same phone after a
 *   reinstall) is detected, not merged.** The desktop cannot know
 *   the phone's `sourceDeviceId` (a hash of the phone's install id
 *   that never crosses the wire), so it detects foreignness by
 *   collision: if ANY backup conversation id already exists in the
 *   cache with a DIFFERENT address set, the whole restore runs in
 *   foreign mode — every id namespaced as `restored:<id>`, so
 *   foreign rows can never land in the wrong thread or be claimed
 *   by the phone. They stay local-only, visible, and deletable.
 * - **Notes — reconciled by title + created-at.** The backup keys
 *   notes by UUID; the sync wire keys them by the phone's Room id,
 *   and the wire never sends a UUID — so there is NO shared key.
 *   Restored notes keep their backup UUID as their id (a namespace
 *   the phone's decimal ids can never collide with) and are flagged
 *   restored. A restored note twins a synced note when title +
 *   created-at match exactly: at restore time the twin is skipped
 *   (its messages merge in — see below); at sync time the engine
 *   drops the restored twin in favour of the phone's row (the phone
 *   is the source of truth; the backup file remains the archive).
 *   If a note's title changed on the phone after the backup, the
 *   match misses and both copies show — delete the stale restored
 *   copy. A future protocol change (UUID on the wire) would make
 *   this exact.
 * - **Restored note messages under a synced note** are imported
 *   only when they don't match a cached entry by (timestamp, body)
 *   AND the note's history is complete — otherwise the phone's
 *   gap-fill would later deliver the same entry under its Room id
 *   and duplicate it.
 * - **The sync cursors are never moved by a restore.** A restored
 *   message with an id above the delta cursor is simply re-sent by
 *   the next delta run and deduped by id; advancing the cursor
 *   could skip phone messages the backup doesn't hold.
 * - **Resync / forget-the-phone wipes restored rows too** (and
 *   their files): those actions rebuild the cache from the phone by
 *   definition. The Settings copy says so — keep the backup file.
 * - **No atomicity on desktop.** The plugin-sql JS side has no
 *   transaction API, so a restore is a sequence of idempotent
 *   statements, not one transaction (unlike the phone). A crash
 *   mid-restore leaves a partial import — but re-running the same
 *   restore is idempotent (insert-or-ignore + dedup), so it heals
 *   by re-running. A corrupt attachment is validated BEFORE any
 *   write (see `importNotesBackupPayload`), so a bad payload fails
 *   fast instead of half-importing.
 *
 * ## What the formats do NOT carry
 *
 * - `.smsbk` carries no attachment bytes (the phone's rule — MMS
 *   attachments also live in the system store). Restored messages
 *   land with `attachments_count` 0, and the result counts how many
 *   imported messages lost their attachments.
 * - `.notebk` DOES embed attachment bytes (base64) — a note photo
 *   has no other copy. Export decrypts each cached file from its
 *   notes-key envelope first; an attachment that hasn't downloaded
 *   yet fails the export loudly (never silently dropped).
 * - Neither format carries the E2E flags, the sticky category, or
 *   the hub ids (`@Transient` on the phone): restored rows show no
 *   lock and no sticky value, and the next sync re-derives them.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  deleteAttachmentFile,
  extensionForMime,
  readCachedFile,
  writeVerifiedFile,
} from "./attachments";
import {
  findExistingMessageIds,
  findExistingNoteAttachmentIds,
  insertConversationsIgnore,
  insertMessagesIgnore,
  insertNoteAttachmentsIgnore,
  insertNoteMessagesIgnore,
  insertNotesIgnore,
  listAllMessages,
  listAllNoteMessages,
  listConversations,
  listNoteMessages,
  listNotes,
  markConversationsRestored,
  markNotesRestored,
  mergeRestoredMessageFlags,
  setConversationFrontier,
  setNoteFrontier,
} from "./db";
import {
  base64Decode,
  base64Encode,
  decryptNoteBytes,
  encryptNoteBytes,
} from "./notesCrypto";
import { recordNotePlacements } from "./notePlacement";
import type {
  Conversation,
  Message,
  MessageStatus,
  Note,
  NoteMessage,
  SyncAttachment,
} from "./types";

// ---------------------------------------------------------------------------
// Format constants — mirrored from the phone's BackupService /
// NotesBackupService / PasswordKdf (single source of truth is the
// phone; change these only when the phone's change).
// ---------------------------------------------------------------------------

export const SMSBK_MAGIC = "SMBK";
export const NOTBK_MAGIC = "NTBK";
export const BACKUP_VERSION = 1;
export const BACKUP_APP_TAG = "Relay";

/** Reader caps (same numbers as the phone's restore). */
export const MAX_RESTORE_CONVERSATIONS = 10_000;
export const MAX_RESTORE_MESSAGES = 1_000_000;
export const MAX_RESTORE_NOTES = 10_000;
export const MAX_RESTORE_NOTE_MESSAGES = 100_000;
export const MAX_RESTORE_BYTES_SMSBK = 50 * 1024 * 1024;
export const MAX_RESTORE_BYTES_NOTBK = 100 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Base64 length of a max-size attachment, plus padding slack —
 * checked BEFORE decoding, so a forged oversized blob is refused
 * without allocating the decoded bytes. */
export const MAX_ATTACHMENT_BASE64_LENGTH =
  ((MAX_ATTACHMENT_BYTES + 2) / 3) * 4 + 4;

/**
 * Id namespace for a foreign restore (see the module header): a
 * backup conversation/message id `7` becomes `restored:7`, which
 * the phone's decimal ids can never collide with.
 */
export const RESTORED_ID_PREFIX = "restored:";

// ---------------------------------------------------------------------------
// The mobile JSON schemas — field for field, in the Kotlin
// declaration order (`@Transient` fields excluded: hub ids, sticky
// category, E2E flags, ciphertext). The phone's parser is strict
// (`ignoreUnknownKeys = false`); the parsers below are strict too.
// ---------------------------------------------------------------------------

export interface MobileBackupHeader {
  createdAt: number;
  app: string;
  version: number;
  sourceDeviceId: string | null;
}

export interface MobileConversation {
  id: number;
  threadId: number | null;
  addressesCsv: string;
  displayName: string | null;
  lastMessageAt: number;
  lastMessagePreview: string | null;
  unreadCount: number;
  pinned: boolean;
  archived: boolean;
  muted: boolean;
  inVault: boolean;
  draft: string | null;
  notificationChannelId: string | null;
  bubbleColorArgb: number | null;
  avatarUri: string | null;
  customName: string | null;
  pinnedMessageId: number | null;
  pinnedMessageAt: number | null;
}

/** Message enums serialise as their raw ints (see `MessageEnums.kt`):
 * type 0=SMS 1=MMS; direction 0=INCOMING 1=OUTGOING; status
 * 0=PENDING 1=SENT 2=DELIVERED 3=FAILED 4=RECEIVED 5=SCHEDULED. */
export interface MobileMessage {
  id: number;
  conversationId: number;
  telephonyUri: string | null;
  address: string;
  body: string;
  type: number;
  direction: number;
  date: number;
  dateSent: number | null;
  read: boolean;
  starred: boolean;
  status: number;
  errorCode: number | null;
  subId: number | null;
  scheduledAt: number | null;
  attachmentsCount: number;
  replyToMessageId: number | null;
  mmsSystemId: number | null;
  reactionEmoji: string | null;
  sendAttempt: number;
  hidden: boolean;
}

export interface SmsBackupPayload {
  header: MobileBackupHeader;
  conversations: MobileConversation[];
  messages: MobileMessage[];
}

export interface MobileNotesHeader {
  createdAt: number;
  app: string;
  version: number;
}

export interface MobileNoteEntry {
  uuid: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  archived: boolean;
  bubbleColorArgb: number | null;
  /** Vault/category placement (absent in older backups = defaults).
   * `category` is the phone's enum name (e.g. "TRANSACTIONS"). */
  inVault?: boolean;
  category?: string | null;
  customCategoryId?: number | null;
}

export interface MobileNoteMessageEntry {
  uuid: string;
  noteUuid: string;
  body: string;
  date: number;
}

export interface MobileNoteAttachmentEntry {
  uuid: string;
  messageUuid: string;
  mimeType: string;
  fileName: string | null;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  dataBase64: string;
}

export interface NotesBackupPayload {
  header: MobileNotesHeader;
  notes: MobileNoteEntry[];
  messages: MobileNoteMessageEntry[];
  attachments: MobileNoteAttachmentEntry[];
}

// ---------------------------------------------------------------------------
// Results (mirroring the phone's RestoreResult / RestoreNotesResult)
// ---------------------------------------------------------------------------

export interface SmsRestoreResult {
  conversationsReused: number;
  conversationsCreated: number;
  messagesImported: number;
  messagesSkipped: number;
  messagesWithoutAttachments: number;
  /** True when the backup came from another phone (or a
   * reinstalled one) — every row landed under `restored:` ids. */
  foreignIds: boolean;
}

export interface NotesRestoreResult {
  notesReused: number;
  notesCreated: number;
  messagesImported: number;
  messagesSkipped: number;
  attachmentsImported: number;
  attachmentsSkipped: number;
}

export interface SmsExportResult {
  conversations: number;
  messages: number;
  /** Rows that cannot be represented in the mobile schema
   * (optimistic `local-` rows — unconfirmed sends the phone will
   * sync as real rows). */
  skippedConversations: number;
  skippedMessages: number;
  bytes: number;
}

export interface NotesExportResult {
  notes: number;
  messages: number;
  attachments: number;
  bytes: number;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** Compare decimal hub ids numerically (length, then lexicographic)
 * — safe past 2^53, where `Number()` loses precision. */
export function compareHubIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The canonical form of an address set for comparison: sorted,
 * comma-joined (order-insensitive — the phone's stored order is an
 * implementation detail, not identity). */
export function canonicalAddressKey(addresses: string[]): string {
  return [...addresses].sort().join(",");
}

/**
 * The mobile Room id a desktop id exports as, or null when the row
 * cannot be represented in the mobile schema. Plain decimal ids
 * pass through; foreign-restored ids (`restored:<n>`) export under
 * their original number (the backup they came from used it); any
 * other shape (optimistic `local-` rows) is skipped.
 */
export function exportableRoomId(id: string): number | null {
  const raw = id.startsWith(RESTORED_ID_PREFIX)
    ? id.slice(RESTORED_ID_PREFIX.length)
    : id;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** True when `id` already looks like a UUID (a mobile-origin id
 * being re-exported — its UUID is kept verbatim, so a desktop →
 * phone → desktop round-trip keeps the same identity). */
export function isUuidShape(id: string): boolean {
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  );
}

/** The deterministic-UUID fallback when WebCrypto is unavailable
 * (see `backupUuidFor`): still deterministic and still a valid
 * payload string — the phone only requires it non-blank, and it is
 * slash-free so it works as an attachment filename too. */
export function fallbackBackupUuid(
  kind: "note" | "note-message" | "note-attachment",
  id: string,
): string {
  return `relay-desktop-${kind}-${id}`;
}

function formatUuidV8(bytes: Uint8Array): string {
  const hex = [...bytes.slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  );
}

/**
 * The UUID a desktop note/message/attachment exports under. The
 * phone's `.notebk` keys everything by UUID, but the desktop's ids
 * are the phone's Room ids — so the export derives a STABLE UUID
 * per row: a UUID-shaped id is kept verbatim (a mobile-origin row
 * round-trips exactly), otherwise a UUIDv8 (SHA-256 of a Relay
 * namespace + the id, version 8 = custom per RFC 9562). Stable
 * across exports, so importing the same desktop export twice on
 * the phone dedups instead of duplicating.
 */
export async function backupUuidFor(
  kind: "note" | "note-message" | "note-attachment",
  id: string,
): Promise<string> {
  if (isUuidShape(id)) return id;
  try {
    const subtle = globalThis.crypto?.subtle;
    if (subtle === undefined) return fallbackBackupUuid(kind, id);
    const digest = await subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`relay-desktop:${kind}:${id}`),
    );
    const bytes = new Uint8Array(digest);
    // Version 8 (custom) + variant 10.
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return formatUuidV8(bytes);
  } catch {
    return fallbackBackupUuid(kind, id);
  }
}

/** The relative cache path for a restored note attachment's
 * ENCRYPTED file: `attachments/restored/note-<uuid>.<ext>` — a
 * hub-independent dir (a restored file belongs to no hub), inside
 * the fs plugin's `$APPDATA/attachments/**` scope. */
export function restoredNoteAttachmentPath(
  uuid: string,
  mimeType: string,
): string {
  return `attachments/restored/note-${uuid}.${extensionForMime(mimeType)}`;
}

/**
 * Foreign-restore detection (see the module header): true when ANY
 * backup conversation id already exists in the cache with a
 * DIFFERENT address set. A same-phone backup can never collide —
 * same Room ids, same addresses — so any collision means another
 * phone (or a reinstall with new Room ids).
 */
export function detectForeignSmsRestore(
  backupConversations: MobileConversation[],
  cachedById: Map<string, Conversation>,
): boolean {
  for (const entry of backupConversations) {
    const cached = cachedById.get(String(entry.id));
    if (cached === undefined) continue;
    const backupKey = canonicalAddressKey(
      entry.addressesCsv
        .split(",")
        .map((a) => a.trim())
        .filter((a) => a !== ""),
    );
    if (backupKey !== canonicalAddressKey(cached.addresses ?? [])) {
      return true;
    }
  }
  return false;
}

/**
 * The sync-time note merge (see the module header): the restored
 * notes that twin a synced note (same title + created-at). The
 * engine deletes the twins — the phone's row is the source of
 * truth. Pure, so the rule is unit-testable without the engine.
 */
export function findRestoredNoteTwins(
  synced: Note[],
  restored: Note[],
): Note[] {
  const syncedKeys = new Set(
    synced.map((n) => `${n.title}\n${n.createdAt}`),
  );
  return restored.filter((r) => syncedKeys.has(`${r.title}\n${r.createdAt}`));
}

// ---------------------------------------------------------------------------
// Desktop → mobile payload builders (export)
// ---------------------------------------------------------------------------

const DESKTOP_STATUS_TO_MOBILE: Record<MessageStatus, number> = {
  sending: 0, // PENDING
  sent: 1, // SENT
  delivered: 2, // DELIVERED
  failed: 3, // FAILED
  // "read" only ever arises for incoming messages (see `mapStatus`),
  // so it exports as RECEIVED. An incoming-but-unread message
  // exports as SENT — the desktop doesn't preserve the distinction
  // (both map to "sent"/"read"); status is display-only, and the
  // phone's restore accepts either.
  read: 4, // RECEIVED
};

/** One cached conversation → its mobile backup row, or null when
 * the row cannot be represented (see `exportableRoomId`). The
 * desktop has no vault, no drafts, no per-conversation bubble
 * color and no avatar URI in the cache — those export as the
 * phone's empty values. */
export function toMobileConversation(
  conversation: Conversation,
): MobileConversation | null {
  const id = exportableRoomId(conversation.id);
  if (id === null) return null;
  const pinnedMessageId =
    conversation.pinnedMessageId == null
      ? null
      : exportableRoomId(conversation.pinnedMessageId);
  return {
    id,
    threadId: conversation.threadId ?? null,
    addressesCsv: (conversation.addresses ?? []).join(","),
    displayName: conversation.displayName ?? null,
    lastMessageAt: conversation.lastMessageAt,
    lastMessagePreview:
      conversation.lastMessage === "" ? null : conversation.lastMessage,
    unreadCount: conversation.unread,
    pinned: conversation.pinned ?? false,
    archived: conversation.archived ?? false,
    muted: conversation.muted ?? false,
    inVault: false,
    draft: null,
    notificationChannelId: null,
    bubbleColorArgb: null,
    avatarUri: null,
    customName: conversation.customName ?? null,
    pinnedMessageId,
    pinnedMessageAt: conversation.pinnedMessageAt ?? null,
  };
}

/** One cached message → its mobile backup row, or null when the
 * row cannot be represented. The desktop never sees
 * `telephonyUri` / `mmsSystemId` / `subId` (the wire doesn't send
 * them) — they export as null, and the phone's restore treats a
 * null-URI row by its content dedup key, exactly like its own
 * foreign-device path. */
export function toMobileMessage(
  message: Message,
  conversationId: number,
): MobileMessage | null {
  const id = exportableRoomId(message.id);
  if (id === null) return null;
  const replyToMessageId =
    message.replyToMessageId == null
      ? null
      : exportableRoomId(message.replyToMessageId);
  return {
    id,
    conversationId,
    telephonyUri: null,
    address: message.address ?? "",
    body: message.body,
    type: message.type === "mms" ? 1 : 0,
    direction: message.isOutgoing ? 1 : 0,
    date: message.timestamp,
    dateSent: message.dateSent ?? null,
    read: message.read ?? false,
    starred: message.starred ?? false,
    status: DESKTOP_STATUS_TO_MOBILE[message.status] ?? 1,
    errorCode: message.errorCode ?? null,
    subId: null,
    scheduledAt: null,
    attachmentsCount: message.syncAttachments?.length ?? 0,
    replyToMessageId,
    mmsSystemId: null,
    reactionEmoji: message.reaction ?? null,
    sendAttempt: 0,
    hidden: false,
  };
}

/**
 * Build the `.smsbk` payload from the cache. Messages whose
 * conversation was skipped (unexportable id) are skipped with it —
 * an orphan message must never create a phantom conversation on
 * the other side. `sourceDeviceId` is null: the desktop has no
 * install id to hash, and null means "unknown provenance" to the
 * phone — which is exactly right for a desktop-written backup
 * (the phone strips device-local references on import, and the
 * desktop exports none anyway).
 */
export function buildSmsBackupPayload(
  conversations: Conversation[],
  messagesByConversation: Record<string, Message[]>,
): {
  payload: SmsBackupPayload;
  skippedConversations: number;
  skippedMessages: number;
} {
  const mobileConversations: MobileConversation[] = [];
  const mobileMessages: MobileMessage[] = [];
  let skippedConversations = 0;
  let skippedMessages = 0;
  for (const conversation of conversations) {
    const mobile = toMobileConversation(conversation);
    if (mobile === null) {
      skippedConversations++;
      skippedMessages += messagesByConversation[conversation.id]?.length ?? 0;
      continue;
    }
    mobileConversations.push(mobile);
    for (const message of messagesByConversation[conversation.id] ?? []) {
      const mobileMessage = toMobileMessage(message, mobile.id);
      if (mobileMessage === null) {
        skippedMessages++;
        continue;
      }
      mobileMessages.push(mobileMessage);
    }
  }
  return {
    payload: {
      header: {
        createdAt: Date.now(),
        app: BACKUP_APP_TAG,
        version: BACKUP_VERSION,
        sourceDeviceId: null,
      },
      conversations: mobileConversations,
      messages: mobileMessages,
    },
    skippedConversations,
    skippedMessages,
  };
}

/**
 * Decrypt one cached note attachment to its plaintext bytes (the
 * export path — the backup embeds plaintext, like the phone's).
 * An attachment that hasn't downloaded yet fails loudly: the
 * phone's rule is that nothing is ever silently dropped to fit.
 */
export async function loadNoteAttachmentBytes(
  attachment: SyncAttachment,
): Promise<Uint8Array> {
  if (attachment.localPath === null) {
    throw new Error(
      "an attachment has not downloaded yet — open its note first, then export again",
    );
  }
  const envelope = await readCachedFile(attachment.localPath);
  return decryptNoteBytes(envelope);
}

/**
 * Build the `.notebk` payload from the cache. Attachment bytes come
 * from `loadAttachment` (injected so tests can fake the file +
 * decrypt boundary). An oversize attachment fails the export
 * loudly, like the phone's writer — the reader would refuse it.
 */
export async function buildNotesBackupPayload(
  notes: Note[],
  messagesByNote: Record<string, NoteMessage[]>,
  loadAttachment: (
    attachment: SyncAttachment,
  ) => Promise<Uint8Array> = loadNoteAttachmentBytes,
): Promise<{ payload: NotesBackupPayload }> {
  const noteEntries: MobileNoteEntry[] = [];
  const messageEntries: MobileNoteMessageEntry[] = [];
  const attachmentEntries: MobileNoteAttachmentEntry[] = [];
  for (const note of notes) {
    const noteUuid = await backupUuidFor("note", note.id);
    const customKey = (note.categoryKeys ?? []).find((k) =>
      k.startsWith("custom:"),
    );
    const builtinKey = (note.categoryKeys ?? []).find((k) =>
      k.startsWith("builtin:"),
    );
    noteEntries.push({
      uuid: noteUuid,
      title: note.title,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      pinned: note.pinned,
      archived: note.archived,
      bubbleColorArgb: note.bubbleColorArgb ?? null,
      inVault: note.inVault === true,
      category:
        customKey === undefined && builtinKey !== undefined
          ? builtinKey.slice("builtin:".length).toUpperCase()
          : null,
      customCategoryId:
        customKey === undefined
          ? null
          : Number(customKey.slice("custom:".length)) || null,
    });
    for (const message of messagesByNote[note.id] ?? []) {
      const messageUuid = await backupUuidFor("note-message", message.id);
      messageEntries.push({
        uuid: messageUuid,
        noteUuid,
        body: message.body,
        date: message.timestamp,
      });
      for (const attachment of message.syncAttachments ?? []) {
        if (attachment.sizeBytes > MAX_ATTACHMENT_BYTES) {
          throw new Error(
            `attachment in note "${note.title}" is ${attachment.sizeBytes} B, above the ${MAX_ATTACHMENT_BYTES} B cap`,
          );
        }
        let plaintext: Uint8Array;
        try {
          plaintext = await loadAttachment(attachment);
        } catch (e: unknown) {
          throw new Error(
            `cannot export an attachment from note "${note.title}": ${e instanceof Error ? e.message : "unknown error"}`,
          );
        }
        if (plaintext.length !== attachment.sizeBytes) {
          throw new Error(
            `attachment in note "${note.title}" decrypted to ${plaintext.length} B, expected ${attachment.sizeBytes} B`,
          );
        }
        attachmentEntries.push({
          uuid: await backupUuidFor("note-attachment", attachment.id),
          messageUuid,
          mimeType: attachment.mimeType,
          fileName: attachment.fileName,
          sizeBytes: attachment.sizeBytes,
          width: attachment.width,
          height: attachment.height,
          durationMs: attachment.durationMs,
          dataBase64: base64Encode(plaintext),
        });
      }
    }
  }
  return {
    payload: {
      header: {
        createdAt: Date.now(),
        app: BACKUP_APP_TAG,
        version: BACKUP_VERSION,
      },
      notes: noteEntries,
      messages: messageEntries,
      attachments: attachmentEntries,
    },
  };
}

// ---------------------------------------------------------------------------
// Strict parsers (mobile → desktop) — mirror the phone's strict JSON
// parser: unknown keys rejected, required fields type-checked,
// missing defaulted fields filled with the Kotlin defaults.
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(message);
}

/**
 * Strict key check: every key in `required` must be present, every
 * key present must be in `required ∪ optional` — the phone's
 * `ignoreUnknownKeys = false`, including its asymmetry (a missing
 * defaulted field is fine, an unknown field is not).
 */
function checkKeys(
  obj: JsonRecord,
  what: string,
  required: string[],
  optional: string[],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(`invalid JSON payload: unknown key "${key}" in ${what}`);
  }
  for (const key of required) {
    if (!(key in obj)) fail(`invalid JSON payload: missing key "${key}" in ${what}`);
  }
}

function asInt(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    fail(`invalid JSON payload: "${what}" must be an integer`);
  }
  return value;
}

function asNullableInt(value: unknown, what: string): number | null {
  if (value === null) return null;
  return asInt(value, what);
}

function asString(value: unknown, what: string): string {
  if (typeof value !== "string") fail(`invalid JSON payload: "${what}" must be a string`);
  return value;
}

function asNullableString(value: unknown, what: string): string | null {
  if (value === null) return null;
  return asString(value, what);
}

function asBool(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") fail(`invalid JSON payload: "${what}" must be a boolean`);
  return value;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) fail(`invalid JSON payload: "${what}" must be an array`);
  return value;
}

/** The phone's `fromRaw` fallback: an unknown enum int reads as the
 * default, never an error. */
function asMessageType(value: unknown): number {
  const n = asInt(value, "type");
  return n === 0 || n === 1 ? n : 0;
}

function asMessageDirection(value: unknown): number {
  const n = asInt(value, "direction");
  return n === 0 || n === 1 ? n : 0;
}

function asMessageStatus(value: unknown): number {
  const n = asInt(value, "status");
  return n >= 0 && n <= 5 ? n : 0;
}

function parseSmsHeader(value: unknown): MobileBackupHeader {
  if (!isRecord(value)) fail("invalid JSON payload: header must be an object");
  checkKeys(value, "header", ["createdAt", "app", "version"], ["sourceDeviceId"]);
  const version = asInt(value.version, "header.version");
  if (version !== BACKUP_VERSION) {
    fail(`unsupported backup version ${version} (expected ${BACKUP_VERSION})`);
  }
  return {
    createdAt: asInt(value.createdAt, "header.createdAt"),
    app: asString(value.app, "header.app"),
    version,
    sourceDeviceId:
      value.sourceDeviceId === undefined
        ? null
        : asNullableString(value.sourceDeviceId, "header.sourceDeviceId"),
  };
}

function parseMobileConversation(value: unknown): MobileConversation {
  if (!isRecord(value)) fail("invalid JSON payload: conversation must be an object");
  checkKeys(
    value,
    "conversation",
    ["threadId", "addressesCsv", "displayName", "lastMessageAt", "lastMessagePreview"],
    [
      "id",
      "unreadCount",
      "pinned",
      "archived",
      "muted",
      "inVault",
      "draft",
      "notificationChannelId",
      "bubbleColorArgb",
      "avatarUri",
      "customName",
      "pinnedMessageId",
      "pinnedMessageAt",
    ],
  );
  return {
    id: value.id === undefined ? 0 : asInt(value.id, "conversation.id"),
    threadId: asNullableInt(value.threadId, "conversation.threadId"),
    addressesCsv: asString(value.addressesCsv, "conversation.addressesCsv"),
    displayName: asNullableString(value.displayName, "conversation.displayName"),
    lastMessageAt: asInt(value.lastMessageAt, "conversation.lastMessageAt"),
    lastMessagePreview: asNullableString(
      value.lastMessagePreview,
      "conversation.lastMessagePreview",
    ),
    unreadCount:
      value.unreadCount === undefined ? 0 : asInt(value.unreadCount, "conversation.unreadCount"),
    pinned: value.pinned === undefined ? false : asBool(value.pinned, "conversation.pinned"),
    archived:
      value.archived === undefined ? false : asBool(value.archived, "conversation.archived"),
    muted: value.muted === undefined ? false : asBool(value.muted, "conversation.muted"),
    inVault: value.inVault === undefined ? false : asBool(value.inVault, "conversation.inVault"),
    draft: value.draft === undefined ? null : asNullableString(value.draft, "conversation.draft"),
    notificationChannelId:
      value.notificationChannelId === undefined
        ? null
        : asNullableString(value.notificationChannelId, "conversation.notificationChannelId"),
    bubbleColorArgb:
      value.bubbleColorArgb === undefined
        ? null
        : asNullableInt(value.bubbleColorArgb, "conversation.bubbleColorArgb"),
    avatarUri:
      value.avatarUri === undefined
        ? null
        : asNullableString(value.avatarUri, "conversation.avatarUri"),
    customName:
      value.customName === undefined
        ? null
        : asNullableString(value.customName, "conversation.customName"),
    pinnedMessageId:
      value.pinnedMessageId === undefined
        ? null
        : asNullableInt(value.pinnedMessageId, "conversation.pinnedMessageId"),
    pinnedMessageAt:
      value.pinnedMessageAt === undefined
        ? null
        : asNullableInt(value.pinnedMessageAt, "conversation.pinnedMessageAt"),
  };
}

function parseMobileMessage(value: unknown): MobileMessage {
  if (!isRecord(value)) fail("invalid JSON payload: message must be an object");
  checkKeys(
    value,
    "message",
    ["conversationId", "telephonyUri", "address", "body", "type", "direction", "date", "dateSent"],
    [
      "id",
      "read",
      "starred",
      "status",
      "errorCode",
      "subId",
      "scheduledAt",
      "attachmentsCount",
      "replyToMessageId",
      "mmsSystemId",
      "reactionEmoji",
      "sendAttempt",
      "hidden",
    ],
  );
  return {
    id: value.id === undefined ? 0 : asInt(value.id, "message.id"),
    conversationId: asInt(value.conversationId, "message.conversationId"),
    telephonyUri: asNullableString(value.telephonyUri, "message.telephonyUri"),
    address: asString(value.address, "message.address"),
    body: asString(value.body, "message.body"),
    type: asMessageType(value.type),
    direction: asMessageDirection(value.direction),
    date: asInt(value.date, "message.date"),
    dateSent: asNullableInt(value.dateSent, "message.dateSent"),
    read: value.read === undefined ? false : asBool(value.read, "message.read"),
    starred: value.starred === undefined ? false : asBool(value.starred, "message.starred"),
    status: value.status === undefined ? 0 : asMessageStatus(value.status),
    errorCode:
      value.errorCode === undefined
        ? null
        : asNullableInt(value.errorCode, "message.errorCode"),
    subId: value.subId === undefined ? null : asNullableInt(value.subId, "message.subId"),
    scheduledAt:
      value.scheduledAt === undefined
        ? null
        : asNullableInt(value.scheduledAt, "message.scheduledAt"),
    attachmentsCount:
      value.attachmentsCount === undefined
        ? 0
        : asInt(value.attachmentsCount, "message.attachmentsCount"),
    replyToMessageId:
      value.replyToMessageId === undefined
        ? null
        : asNullableInt(value.replyToMessageId, "message.replyToMessageId"),
    mmsSystemId:
      value.mmsSystemId === undefined
        ? null
        : asNullableInt(value.mmsSystemId, "message.mmsSystemId"),
    reactionEmoji:
      value.reactionEmoji === undefined
        ? null
        : asNullableString(value.reactionEmoji, "message.reactionEmoji"),
    sendAttempt:
      value.sendAttempt === undefined ? 0 : asInt(value.sendAttempt, "message.sendAttempt"),
    hidden: value.hidden === undefined ? false : asBool(value.hidden, "message.hidden"),
  };
}

/** Parse + validate a decrypted `.smsbk` JSON payload (strict, with
 * the phone's volume caps). Throws on anything malformed. */
export function parseSmsBackupPayload(jsonText: string): SmsBackupPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    fail("invalid JSON payload");
  }
  if (!isRecord(parsed)) fail("invalid JSON payload: top level must be an object");
  checkKeys(parsed, "payload", ["header", "conversations", "messages"], []);
  const header = parseSmsHeader(parsed.header);
  const conversations = asArray(parsed.conversations, "conversations").map(
    parseMobileConversation,
  );
  const messages = asArray(parsed.messages, "messages").map(parseMobileMessage);
  if (conversations.length > MAX_RESTORE_CONVERSATIONS) {
    fail(
      `payload too large: ${conversations.length} conversations`,
    );
  }
  if (messages.length > MAX_RESTORE_MESSAGES) {
    fail(`payload too large: ${messages.length} messages`);
  }
  return { header, conversations, messages };
}

function parseNotesHeader(value: unknown): MobileNotesHeader {
  if (!isRecord(value)) fail("invalid JSON payload: header must be an object");
  checkKeys(value, "header", ["createdAt", "app", "version"], []);
  const version = asInt(value.version, "header.version");
  if (version !== BACKUP_VERSION) {
    fail(`unsupported backup version ${version} (expected ${BACKUP_VERSION})`);
  }
  return {
    createdAt: asInt(value.createdAt, "header.createdAt"),
    app: asString(value.app, "header.app"),
    version,
  };
}

function parseMobileNoteEntry(value: unknown): MobileNoteEntry {
  if (!isRecord(value)) fail("invalid JSON payload: note must be an object");
  checkKeys(
    value,
    "note",
    ["uuid", "title", "createdAt", "updatedAt", "pinned", "archived", "bubbleColorArgb"],
    ["inVault", "category", "customCategoryId"],
  );
  const uuid = asString(value.uuid, "note.uuid");
  const title = asString(value.title, "note.title");
  if (uuid === "" || title === "") {
    fail("invalid payload: note with blank uuid or title");
  }
  return {
    uuid,
    title,
    createdAt: asInt(value.createdAt, "note.createdAt"),
    updatedAt: asInt(value.updatedAt, "note.updatedAt"),
    pinned: asBool(value.pinned, "note.pinned"),
    archived: asBool(value.archived, "note.archived"),
    bubbleColorArgb: asNullableInt(value.bubbleColorArgb, "note.bubbleColorArgb"),
    inVault:
      value.inVault === undefined ? false : asBool(value.inVault, "note.inVault"),
    category:
      value.category === undefined || value.category === null
        ? null
        : typeof value.category === "string"
          ? value.category
          : fail("invalid JSON payload: note.category must be a string or null"),
    customCategoryId:
      value.customCategoryId === undefined
        ? null
        : asNullableInt(value.customCategoryId, "note.customCategoryId"),
  };
}

function parseMobileNoteMessageEntry(value: unknown): MobileNoteMessageEntry {
  if (!isRecord(value)) fail("invalid JSON payload: note message must be an object");
  checkKeys(value, "note message", ["uuid", "noteUuid", "body", "date"], []);
  const uuid = asString(value.uuid, "note message.uuid");
  const noteUuid = asString(value.noteUuid, "note message.noteUuid");
  if (uuid === "" || noteUuid === "") {
    fail("invalid payload: message with blank uuid or noteUuid");
  }
  return {
    uuid,
    noteUuid,
    body: asString(value.body, "note message.body"),
    date: asInt(value.date, "note message.date"),
  };
}

function parseMobileNoteAttachmentEntry(value: unknown): MobileNoteAttachmentEntry {
  if (!isRecord(value)) fail("invalid JSON payload: note attachment must be an object");
  checkKeys(
    value,
    "note attachment",
    [
      "uuid",
      "messageUuid",
      "mimeType",
      "fileName",
      "sizeBytes",
      "width",
      "height",
      "durationMs",
      "dataBase64",
    ],
    [],
  );
  const uuid = asString(value.uuid, "note attachment.uuid");
  const messageUuid = asString(value.messageUuid, "note attachment.messageUuid");
  if (uuid === "" || messageUuid === "") {
    fail("invalid payload: attachment with blank uuid or messageUuid");
  }
  const sizeBytes = asInt(value.sizeBytes, "note attachment.sizeBytes");
  if (sizeBytes < 0 || sizeBytes > MAX_ATTACHMENT_BYTES) {
    fail(`payload too large: attachment of ${sizeBytes} B`);
  }
  const dataBase64 = asString(value.dataBase64, "note attachment.dataBase64");
  if (dataBase64.length > MAX_ATTACHMENT_BASE64_LENGTH) {
    fail(
      `payload too large: attachment ${uuid} exceeds the ${MAX_ATTACHMENT_BYTES} B cap`,
    );
  }
  return {
    uuid,
    messageUuid,
    mimeType: asString(value.mimeType, "note attachment.mimeType"),
    fileName: asNullableString(value.fileName, "note attachment.fileName"),
    sizeBytes,
    width: asNullableInt(value.width, "note attachment.width"),
    height: asNullableInt(value.height, "note attachment.height"),
    durationMs: asNullableInt(value.durationMs, "note attachment.durationMs"),
    dataBase64,
  };
}

/** Parse + validate a decrypted `.notebk` JSON payload (strict, with
 * the phone's volume caps). Throws on anything malformed. */
export function parseNotesBackupPayload(jsonText: string): NotesBackupPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    fail("invalid JSON payload");
  }
  if (!isRecord(parsed)) fail("invalid JSON payload: top level must be an object");
  checkKeys(parsed, "payload", ["header", "notes", "messages", "attachments"], []);
  const header = parseNotesHeader(parsed.header);
  const notes = asArray(parsed.notes, "notes").map(parseMobileNoteEntry);
  const messages = asArray(parsed.messages, "messages").map(parseMobileNoteMessageEntry);
  const attachments = asArray(parsed.attachments, "attachments").map(
    parseMobileNoteAttachmentEntry,
  );
  if (notes.length > MAX_RESTORE_NOTES) {
    fail(`payload too large: ${notes.length} notes`);
  }
  if (messages.length > MAX_RESTORE_NOTE_MESSAGES) {
    fail(`payload too large: ${messages.length} messages`);
  }
  return { header, notes, messages, attachments };
}

// ---------------------------------------------------------------------------
// Importers (mobile → desktop cache)
// ---------------------------------------------------------------------------

const MOBILE_STATUS_TO_DESKTOP: Record<number, MessageStatus> = {
  0: "sending", // PENDING
  1: "sent", // SENT
  2: "delivered", // DELIVERED
  3: "failed", // FAILED
  4: "sent", // RECEIVED — read ones become "read" below
  5: "sent", // SCHEDULED — the desktop has no scheduled status
};

function mobileStatusToDesktop(status: number, read: boolean): MessageStatus {
  if (status === 4 && read) return "read";
  return MOBILE_STATUS_TO_DESKTOP[status] ?? "sent";
}

/**
 * Import a parsed `.smsbk` payload into the local cache (see the
 * module header for the restore semantics). Re-running the same
 * restore is a no-op: conversations reuse by id, messages
 * insert-or-ignore by id.
 */
export async function importSmsBackupPayload(
  payload: SmsBackupPayload,
): Promise<SmsRestoreResult> {
  // Sentinel rows (tapback traces) never restore — the phone's
  // export excludes them, and a foreign writer's would render as
  // empty bubbles here. They count as skipped, like the phone's
  // orphans.
  const messages = payload.messages.filter((m) => !m.hidden);
  const skippedHidden = payload.messages.length - messages.length;

  const cached = await listConversations();
  const cachedById = new Map(cached.map((c) => [c.id, c]));
  const foreign = detectForeignSmsRestore(payload.conversations, cachedById);

  // The desktop id for a backup id: same-device keeps the hub id
  // (the phone claims it later); foreign namespaces it.
  const desktopConvId = (backupId: number): string =>
    foreign ? `${RESTORED_ID_PREFIX}${backupId}` : String(backupId);
  const desktopMsgId = (backupId: number): string =>
    foreign ? `${RESTORED_ID_PREFIX}${backupId}` : String(backupId);

  // Pass 1 — conversations: reuse by id, else create (insert-only,
  // never overwrite a live row).
  const convIdMap = new Map<number, string>();
  let conversationsReused = 0;
  const createdIds: string[] = [];
  const messageCountByConv = new Map<number, number>();
  for (const m of messages) {
    messageCountByConv.set(
      m.conversationId,
      (messageCountByConv.get(m.conversationId) ?? 0) + 1,
    );
  }
  const minMsgIdByConv = new Map<number, string>();
  for (const m of messages) {
    const id = desktopMsgId(m.id);
    const prev = minMsgIdByConv.get(m.conversationId);
    if (prev === undefined || compareHubIds(id, prev) < 0) {
      minMsgIdByConv.set(m.conversationId, id);
    }
  }
  const toCreate: Conversation[] = [];
  for (const entry of payload.conversations) {
    const id = desktopConvId(entry.id);
    convIdMap.set(entry.id, id);
    if (cachedById.has(id)) {
      conversationsReused++;
      continue;
    }
    const addresses = entry.addressesCsv
      .split(",")
      .map((a) => a.trim())
      .filter((a) => a !== "");
    const isGroup = addresses.length > 1;
    toCreate.push({
      id,
      // No `title` in the backup — derive it like the wire mapper
      // does (custom name, then display name, then addresses).
      title:
        entry.customName ??
        entry.displayName ??
        (addresses.length > 0 ? addresses.join(", ") : "Unknown"),
      isGroup,
      participants: addresses,
      ...(isGroup || addresses.length !== 1
        ? {}
        : { phoneNumber: addresses[0] }),
      lastMessage: entry.lastMessagePreview ?? "",
      lastMessageAt: entry.lastMessageAt,
      unread: entry.unreadCount,
      threadId: entry.threadId,
      addresses,
      displayName: entry.displayName,
      customName: entry.customName,
      pinned: entry.pinned,
      archived: entry.archived,
      muted: entry.muted,
      blocked: false,
      messageCount: messageCountByConv.get(entry.id) ?? 0,
      pinnedMessageId:
        entry.pinnedMessageId === null
          ? null
          : desktopMsgId(entry.pinnedMessageId),
      pinnedMessageAt: entry.pinnedMessageAt,
      encrypted: false,
    });
    createdIds.push(id);
  }
  // insertConversationsIgnore returns the inserted count, but the
  // reused/created split above already knows it — a concurrent
  // sync could have inserted one first, in which case the row is
  // live and the restore correctly reuses it.
  await insertConversationsIgnore(toCreate);
  await markConversationsRestored(createdIds);
  // Frontiers: a created same-device conversation walks from the
  // phone (its backup may predate messages the phone has); a
  // foreign one is complete by definition (the phone can never
  // walk a `restored:` id). A reused conversation's frontier only
  // ever moves DOWN, to the oldest restored message.
  const createdIdSet = new Set(createdIds);
  for (const entry of payload.conversations) {
    const id = desktopConvId(entry.id);
    const minRestored = minMsgIdByConv.get(entry.id) ?? null;
    if (createdIdSet.has(id)) {
      await setConversationFrontier(id, minRestored, foreign);
    } else {
      const existing = cachedById.get(id);
      if (existing !== undefined && minRestored !== null) {
        const prev = existing.minSyncedId ?? null;
        if (prev === null || compareHubIds(minRestored, prev) < 0) {
          await setConversationFrontier(
            id,
            minRestored,
            existing.historyComplete ?? false,
          );
        }
      }
    }
  }

  // Pass 2 — messages: insert-or-ignore by id (never overwrite),
  // orphans skipped (never a phantom conversation).
  const toInsert: Message[] = [];
  let messagesSkipped = skippedHidden;
  let messagesWithoutAttachments = 0;
  const starredIds: string[] = [];
  const reactions: { id: string; reaction: string }[] = [];
  for (const entry of messages) {
    const conversationId = convIdMap.get(entry.conversationId);
    if (conversationId === undefined) {
      messagesSkipped++;
      continue;
    }
    const id = desktopMsgId(entry.id);
    toInsert.push({
      id,
      conversationId,
      body: entry.body,
      isOutgoing: entry.direction === 1,
      timestamp: entry.date,
      status: mobileStatusToDesktop(entry.status, entry.read),
      address: entry.address,
      type: entry.type === 1 ? "mms" : "sms",
      ...(entry.dateSent === null ? {} : { dateSent: entry.dateSent }),
      read: entry.read,
      starred: entry.starred,
      errorCode: entry.errorCode,
      replyToMessageId:
        entry.replyToMessageId === null
          ? null
          : desktopMsgId(entry.replyToMessageId),
      ...(entry.reactionEmoji === null
        ? {}
        : { reaction: entry.reactionEmoji }),
      encrypted: false,
      decryptFailed: false,
    });
    if (entry.starred) starredIds.push(id);
    if (entry.reactionEmoji !== null) {
      reactions.push({ id, reaction: entry.reactionEmoji });
    }
  }
  // Exact imported/skipped split (the insert's rowsAffected agrees,
  // but the flag merge below needs the existing set anyway).
  const existingIds = await findExistingMessageIds(toInsert.map((m) => m.id));
  let messagesImported = 0;
  for (const entry of messages) {
    const conversationId = convIdMap.get(entry.conversationId);
    if (conversationId === undefined) continue;
    if (existingIds.has(desktopMsgId(entry.id))) {
      messagesSkipped++;
    } else {
      messagesImported++;
      if (entry.attachmentsCount > 0) messagesWithoutAttachments++;
    }
  }
  await insertMessagesIgnore(toInsert);
  // Merge the local-only flags onto the rows that already existed
  // (a fresh insert already carries them — the merge is a no-op
  // there, so filtering to existing rows is just thrift).
  await mergeRestoredMessageFlags(
    starredIds.filter((id) => existingIds.has(id)),
    reactions.filter((r) => existingIds.has(r.id)),
  );

  return {
    conversationsReused,
    conversationsCreated: createdIds.length,
    messagesImported,
    messagesSkipped,
    messagesWithoutAttachments,
    foreignIds: foreign,
  };
}

/**
 * Store one restored note attachment's plaintext bytes as its
 * ENCRYPTED cache file (the notes-key envelope, like every cached
 * note attachment) and return the relative path for the row.
 */
export async function storeRestoredNoteAttachment(
  uuid: string,
  mimeType: string,
  plaintext: Uint8Array,
): Promise<string> {
  const relativePath = restoredNoteAttachmentPath(uuid, mimeType);
  const envelope = await encryptNoteBytes(plaintext);
  await writeVerifiedFile(relativePath, envelope);
  return relativePath;
}

/** Decode one payload attachment, checking the size claim — a
 * mismatch means a forged or corrupt payload, fail-closed (the
 * phone's import rule). */
function decodeBackupAttachment(
  entry: MobileNoteAttachmentEntry,
): Uint8Array {
  let plaintext: Uint8Array;
  try {
    plaintext = base64Decode(entry.dataBase64);
  } catch {
    throw new Error(
      `invalid payload: attachment ${entry.uuid} is not valid base64`,
    );
  }
  if (plaintext.length !== entry.sizeBytes) {
    throw new Error(
      `invalid payload: attachment ${entry.uuid} decodes to ${plaintext.length} B, expected ${entry.sizeBytes} B`,
    );
  }
  return plaintext;
}

/**
 * Import a parsed `.notebk` payload into the local cache (see the
 * module header for the restore semantics). Attachments are
 * validated (base64 + size) BEFORE any write, so a corrupt payload
 * fails fast instead of half-importing — the desktop has no
 * transaction to roll back with.
 */
export async function importNotesBackupPayload(
  payload: NotesBackupPayload,
  storeAttachment: (
    uuid: string,
    mimeType: string,
    plaintext: Uint8Array,
  ) => Promise<string> = storeRestoredNoteAttachment,
): Promise<NotesRestoreResult> {
  // Fail-fast pre-pass: every attachment decodes and matches its
  // size claim before a single row is written.
  for (const entry of payload.attachments) {
    decodeBackupAttachment(entry);
  }

  const cached = await listNotes();
  const cachedByTwinKey = new Map(
    cached.map((n) => [`${n.title}\n${n.createdAt}`, n]),
  );

  // Pass 1 — notes: twin-match by (title, createdAt), else create
  // under the backup UUID (insert-only, never overwrite a live row).
  const noteIdMap = new Map<string, string>();
  let notesReused = 0;
  const createdIds: string[] = [];
  const messagesByNoteUuid = new Map<string, MobileNoteMessageEntry[]>();
  for (const m of payload.messages) {
    const list = messagesByNoteUuid.get(m.noteUuid) ?? [];
    list.push(m);
    messagesByNoteUuid.set(m.noteUuid, list);
  }
  const toCreate: Note[] = [];
  for (const entry of payload.notes) {
    const twin = cachedByTwinKey.get(`${entry.title}\n${entry.createdAt}`);
    if (twin !== undefined) {
      noteIdMap.set(entry.uuid, twin.id);
      notesReused++;
      continue;
    }
    const entries = messagesByNoteUuid.get(entry.uuid) ?? [];
    const latest =
      entries.length === 0
        ? null
        : entries.reduce((a, b) => (b.date > a.date ? b : a));
    toCreate.push({
      id: entry.uuid,
      title: entry.title,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      lastMessageAt: latest === null ? null : latest.date,
      lastMessagePreview: latest === null ? null : latest.body,
      pinned: entry.pinned,
      archived: entry.archived,
      messageCount: entries.length,
      bubbleColorArgb: entry.bubbleColorArgb,
      historyComplete: true,
      minSyncedId: null,
    });
    noteIdMap.set(entry.uuid, entry.uuid);
    createdIds.push(entry.uuid);
  }
  await insertNotesIgnore(toCreate);
  await markNotesRestored(createdIds);
  // Vault/category placement rides the sidecar (no DB columns):
  // record it for the notes this restore created.
  const createdIdSetForPlacement = new Set(createdIds);
  recordNotePlacements(
    payload.notes
      .filter((entry) => createdIdSetForPlacement.has(entry.uuid))
      .map((entry) => ({
        id: entry.uuid,
        title: entry.title,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        lastMessageAt: null,
        lastMessagePreview: null,
        pinned: entry.pinned,
        archived: entry.archived,
        messageCount: 0,
        categoryKeys:
          entry.customCategoryId !== null &&
          entry.customCategoryId !== undefined
            ? [`custom:${entry.customCategoryId}`]
            : entry.category
              ? [`builtin:${entry.category.toLowerCase()}`]
              : [],
        inVault: entry.inVault === true,
      })),
  );
  for (const id of createdIds) {
    // A restored note's history IS the backup — complete by
    // definition, and the phone can never walk a UUID id.
    await setNoteFrontier(id, null, true);
  }

  // Pass 2 — messages. Under a created note every entry imports
  // (dedup by UUID). Under a twin note an entry imports only when
  // no cached entry shares its (timestamp, body) AND the note's
  // history is complete — otherwise the phone's gap-fill would
  // deliver the same entry under its Room id and duplicate it.
  const createdIdSet = new Set(createdIds);
  const cachedById = new Map(cached.map((n) => [n.id, n]));
  const cachedMessagesByNote = new Map<string, NoteMessage[]>();
  const messageIdMap = new Map<string, string>();
  const toInsert: NoteMessage[] = [];
  let messagesSkipped = 0;
  for (const entry of payload.messages) {
    const noteId = noteIdMap.get(entry.noteUuid);
    if (noteId === undefined) {
      messagesSkipped++;
      continue;
    }
    const createdNote = createdIdSet.has(noteId);
    if (!createdNote) {
      if (cachedMessagesByNote.get(noteId) === undefined) {
        cachedMessagesByNote.set(noteId, await listNoteMessages(noteId));
      }
      const cachedMessages = cachedMessagesByNote.get(noteId) ?? [];
      const twin = cachedMessages.some(
        (m) => m.timestamp === entry.date && m.body === entry.body,
      );
      if (twin) {
        messagesSkipped++;
        continue;
      }
      const cachedNote = cachedById.get(noteId);
      if (cachedNote?.historyComplete !== true) {
        // The phone may still deliver this entry — importing it
        // now would duplicate it under its Room id later.
        messagesSkipped++;
        continue;
      }
    }
    messageIdMap.set(entry.uuid, entry.uuid);
    toInsert.push({
      id: entry.uuid,
      noteId,
      body: entry.body,
      timestamp: entry.date,
    });
  }
  const messagesImported = await insertNoteMessagesIgnore(toInsert);
  messagesSkipped += toInsert.length - messagesImported;

  // Pass 3 — attachments: rows that already exist skip the file
  // write (their bytes are already cached); new ones get their
  // encrypted file first, then their row.
  const existingAttachmentIds = await findExistingNoteAttachmentIds(
    payload.attachments.map((a) => a.uuid),
  );
  const toInsertAttachments: SyncAttachment[] = [];
  let attachmentsSkipped = 0;
  for (const entry of payload.attachments) {
    const messageId = messageIdMap.get(entry.messageUuid);
    if (messageId === undefined) {
      attachmentsSkipped++;
      continue;
    }
    if (existingAttachmentIds.has(entry.uuid)) {
      attachmentsSkipped++;
      continue;
    }
    const plaintext = decodeBackupAttachment(entry);
    const localPath = await storeAttachment(
      entry.uuid,
      entry.mimeType,
      plaintext,
    );
    toInsertAttachments.push({
      id: entry.uuid,
      messageId,
      mimeType: entry.mimeType,
      fileName: entry.fileName,
      sizeBytes: entry.sizeBytes,
      width: entry.width,
      height: entry.height,
      durationMs: entry.durationMs,
      localPath,
      isNote: true,
    });
  }
  const attachmentsImported =
    await insertNoteAttachmentsIgnore(toInsertAttachments);
  attachmentsSkipped += toInsertAttachments.length - attachmentsImported;

  return {
    notesReused,
    notesCreated: createdIds.length,
    messagesImported,
    messagesSkipped,
    attachmentsImported,
    attachmentsSkipped,
  };
}

// ---------------------------------------------------------------------------
// Export / restore orchestrators (dialogs live in the Settings UI;
// these take a chosen path + passphrase and do the work)
// ---------------------------------------------------------------------------

/** A user-facing message for a backup failure. The Rust errors are
 * already plain strings; the AEAD failure reads as a wrong
 * passphrase first (the common case), with corruption as the
 * alternative. */
export function userFacingBackupError(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? "unknown error");
  if (message.includes("decrypt failed")) {
    return "Wrong passphrase, or the backup file is damaged.";
  }
  return message;
}

/** Export every cached conversation + message to a `.smsbk` file
 * (the writer enforces its own reader's caps BEFORE encrypting, so
 * a backup this app writes is always a backup it can read back). */
export async function exportSmsBackup(
  password: string,
  destPath: string,
): Promise<SmsExportResult> {
  const conversations = await listConversations();
  const messagesByConversation = await listAllMessages();
  const { payload, skippedConversations, skippedMessages } =
    buildSmsBackupPayload(conversations, messagesByConversation);
  if (payload.conversations.length > MAX_RESTORE_CONVERSATIONS) {
    throw new Error(
      `backup holds ${payload.conversations.length} conversations, above the ${MAX_RESTORE_CONVERSATIONS} its own reader accepts`,
    );
  }
  if (payload.messages.length > MAX_RESTORE_MESSAGES) {
    throw new Error(
      `backup holds ${payload.messages.length} messages, above the ${MAX_RESTORE_MESSAGES} its own reader accepts`,
    );
  }
  const bytes = await invoke<number>("backup_write_file", {
    path: destPath,
    magic: SMSBK_MAGIC,
    plaintext: JSON.stringify(payload),
    password,
  });
  return {
    conversations: payload.conversations.length,
    messages: payload.messages.length,
    skippedConversations,
    skippedMessages,
    bytes,
  };
}

/** Export every cached note + entry + attachment to a `.notebk`
 * file. Attachment bytes load through `loadAttachment` (injected
 * for tests; the default reads + decrypts the cached file). */
export async function exportNotesBackup(
  password: string,
  destPath: string,
  loadAttachment: (
    attachment: SyncAttachment,
  ) => Promise<Uint8Array> = loadNoteAttachmentBytes,
): Promise<NotesExportResult> {
  const notes = await listNotes();
  const messagesByNote = await listAllNoteMessages();
  const { payload } = await buildNotesBackupPayload(
    notes,
    messagesByNote,
    loadAttachment,
  );
  if (payload.notes.length > MAX_RESTORE_NOTES) {
    throw new Error(
      `backup holds ${payload.notes.length} notes, above the ${MAX_RESTORE_NOTES} its own reader accepts`,
    );
  }
  if (payload.messages.length > MAX_RESTORE_NOTE_MESSAGES) {
    throw new Error(
      `backup holds ${payload.messages.length} messages, above the ${MAX_RESTORE_NOTE_MESSAGES} its own reader accepts`,
    );
  }
  const bytes = await invoke<number>("backup_write_file", {
    path: destPath,
    magic: NOTBK_MAGIC,
    plaintext: JSON.stringify(payload),
    password,
  });
  return {
    notes: payload.notes.length,
    messages: payload.messages.length,
    attachments: payload.attachments.length,
    bytes,
  };
}

/** Restore a `.smsbk` file into the local cache (desktop-only —
 * nothing is pushed to the phone). */
export async function restoreSmsBackup(
  password: string,
  sourcePath: string,
): Promise<SmsRestoreResult> {
  const json = await invoke<string>("backup_read_file", {
    path: sourcePath,
    magic: SMSBK_MAGIC,
    password,
  });
  return importSmsBackupPayload(parseSmsBackupPayload(json));
}

/** Restore a `.notebk` file into the local cache (desktop-only —
 * nothing is pushed to the phone). */
export async function restoreNotesBackup(
  password: string,
  sourcePath: string,
  storeAttachment: (
    uuid: string,
    mimeType: string,
    plaintext: Uint8Array,
  ) => Promise<string> = storeRestoredNoteAttachment,
): Promise<NotesRestoreResult> {
  const json = await invoke<string>("backup_read_file", {
    path: sourcePath,
    magic: NOTBK_MAGIC,
    password,
  });
  return importNotesBackupPayload(parseNotesBackupPayload(json), storeAttachment);
}

/**
 * Delete a restored note's cached attachment files (the sync-time
 * merge calls this after `deleteNote` — the row delete alone would
 * orphan the files). Missing files are fine.
 */
export async function deleteRestoredNoteFiles(
  localPaths: string[],
): Promise<void> {
  for (const path of localPaths) {
    await deleteAttachmentFile(path);
  }
}
