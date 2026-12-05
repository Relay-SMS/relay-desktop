import type { MessageCategory } from "./categories";
import type { KlipyGif } from "./klipy";

export interface Conversation {
  id: string;
  title: string;
  isGroup: boolean;
  /** Display names of the participants (other than the user). */
  participants: string[];
  /**
   * Sender address for 1:1 conversations: a phone number, a short code,
   * or an alphanumeric label. Omitted for groups and unknown senders.
   */
  phoneNumber?: string;
  /**
   * False for services and strangers; defaults to true — a named
   * conversation is someone the user knows.
   */
  isContact?: boolean;
  lastMessage: string;
  /** Unix milliseconds of the latest message. */
  lastMessageAt: number;
  unread: number;
  // ---- Synced fields (Slice 2, from the hub phone) ----
  /** The phone's system thread id, when the phone knows one. */
  threadId?: number | null;
  /** All participant addresses, raw as the phone reports them. */
  addresses?: string[];
  /** The phone's display name for this conversation (contact name). */
  displayName?: string | null;
  /** The user's custom name for this conversation, if they set one. */
  customName?: string | null;
  /**
   * Phone-side flags. After the first sync completes the phone is the
   * source of truth for these; desktop toggles write through to the
   * phone (Slice 3) and revert if the phone refuses. Block stays
   * local-only — the phone is unaffected by it.
   */
  pinned?: boolean;
  archived?: boolean;
  muted?: boolean;
  blocked?: boolean;
  /** Total message count on the phone (drives the detail pane). */
  messageCount?: number;
  /**
   * Round 62 — the phone's per-chat accent (`#RRGGBB`), or null
   * when the conversation uses the default accent. `undefined`
   * means the field was absent on the wire (an older hub, or mock
   * data) — the desktop leaves its local override alone then.
   * The phone is the source of truth after the first sync; desktop
   * picks write through to the phone and revert if it refuses.
   */
  chatColor?: string | null;
  /** Id of the pinned message, when one is pinned on the phone. */
  pinnedMessageId?: string | null;
  /** Unix milliseconds when the message was pinned. */
  pinnedMessageAt?: number | null;
  /** True once this conversation's full history has synced down. */
  historyComplete?: boolean;
  /** Walk frontier: the lowest message id stored so far (newest-first walk). */
  minSyncedId?: string | null;
  /**
   * Round 35 — the sticky category, computed from the FULL body of
   * the latest incoming message at receive time (see
   * `classifyConversation`): once a stranger's conversation is
   * Promotional it stays Promotional until the user replies. Stored
   * in `relay.db` (`sticky_category`, schema v5); null/undefined
   * means no sticky value and live classification applies. Never
   * set for contacts or groups.
   */
  stickyCategory?: MessageCategory | null;
  /**
   * E2E (§9.1) — true when the 1:1 peer's state is ENCRYPTED on the
   * hub, or for a group when EVERY member is ENCRYPTED (round 49).
   * The hub pushes a
   * `conversation_updated` when the state flips, so the row badge +
   * composer placeholder re-render without a re-sync. Omitted by
   * older hubs (treated as false) and stored in `relay.db`
   * (`encrypted`, schema v7).
   */
  encrypted?: boolean;
  /**
   * Round 50 backups — true when this row was restored from a
   * `.smsbk` file and the phone hasn't claimed it yet (schema v11
   * `restored`): the snapshot prune keeps it instead of deleting
   * it, and clears the flag the moment the phone's snapshot
   * includes the id. Never set by the sync engine.
   */
  restored?: boolean;
  /**
   * Desktop-only (round 36, notes): this row is a NOTE, mapped from
   * a `Note` by App for the conversation list — never from the wire,
   * never stored in the `conversations` table. Note rows render
   * through `ConversationRow` with the note avatar, no unread badge,
   * no mute icon; selection, flags and deletion branch on it, so a
   * note never reaches an SMS path (mark-read, send, block).
   */
  isNote?: boolean;
  /** Desktop-only row flag: this note lives in the Vault. */
  inVault?: boolean;
}

// ---- Round 42: E2E safety numbers + in-thread notices ----

/**
 * A 1:1 peer's encryption state, as the hub reports it (lowercase
 * wire names). The phone is the source of truth — the desktop
 * stores and renders these verbatim, never deriving them.
 */
export type E2ePeerState = "encrypted" | "probing" | "unknown" | "not_relay";

/**
 * One peer's safety number, synced from the hub phone
 * (`e2e_safety_numbers` frame — the full set, replaced wholesale).
 * `safetyNumber` is the FORMATTED string (12 groups of 5 digits) as
 * the phone derived it, or null when the peer has none (not
 * ENCRYPTED yet) — the desktop stores and displays it verbatim and
 * never derives or reformats it, so the desktop number is
 * guaranteed to match the phone's. `verified` is the user's
 * manual-verification marker (TOFU: messaging works encrypted
 * whether or not a peer is verified).
 */
export interface E2ePeer {
  address: string;
  state: E2ePeerState;
  safetyNumber: string | null;
  verified: boolean;
}

/**
 * How the phone re-probes a peer for Relay E2E (the desktop box's
 * popup offers both, mirroring mobile's Details-panel retry
 * methods): `standard` is the data-SMS probe (mobile "Retry
 * encryption"), `alternate` the regular-SMS RLYH: probe (mobile
 * "Retry another way"). The wire value is the same lowercase
 * string. An older phone build ignores the field
 * (`ignoreUnknownKeys`) and runs a standard probe.
 */
export type E2eProbeMethod = "standard" | "alternate";

/**
 * The phone's answer to a `retry_e2e_probe` (`action_result` with
 * `action: "retry_e2e_probe"`). `ok` says whether the probe went
 * out; a refusal still carries its wire `code` (blocked,
 * already_encrypted, invalid_address, not_one_to_one, send_failed,
 * unknown_conversation, rate_limited) and the phone's `message`,
 * which the failure dialog shows verbatim. `budgetExhausted` is
 * set on an ok:true answer when the send consumed the peer's last
 * probe-budget slot — the retry SUCCEEDED, so the app surfaces it
 * as its own notice, never through the error path.
 */
export interface E2eProbeResultInfo {
  address: string;
  ok: boolean;
  code?: string;
  message?: string;
  budgetExhausted: boolean;
}

/**
 * An in-thread E2E notice kind, as the hub reports it (lowercase
 * wire names). Unknown kinds parse as "activated" (mobile's
 * fallback rule). Round 49 adds the group kinds: the group
 * activation / deactivation / key-change notices (design §13).
 */
export type E2eNoticeKind =
  | "activated"
  | "key_changed"
  | "key_changed_verified"
  | "deactivated"
  | "group_activated"
  | "group_deactivated"
  | "group_key_changed"
  | "group_key_changed_verified";

/**
 * One in-thread E2E notice, synced from the hub phone
 * (`e2e_notices` frame — the full set, replaced wholesale). `id`
 * is a decimal string (the phone's row id); `date` is epoch millis
 * and positions the notice in the thread flow. The contact name in
 * the rendered text is resolved locally, never sent over the wire.
 * Round 49: `subject` is the canonical address of the member the
 * notice is about (the group kinds only) — the name resolves from
 * it locally; absent for the 1:1 kinds and for GROUP_ACTIVATED
 * (which names nobody), and for rows cached before the phone
 * started sending it.
 */
export interface E2eNotice {
  id: string;
  conversationId: string;
  kind: E2eNoticeKind;
  date: number;
  subject?: string;
}

// ---- Round 36: notes (phase 2 sync + desktop UI) ----

/**
 * A note, synced from the hub phone (the phone is the source of
 * truth). Mirrors `Conversation` where the list needs it (id, title,
 * last-message preview + time, pin/archive, message count) — the
 * list renders notes interleaved with conversations, sorted by
 * `lastMessageAt`. `title` / `lastMessagePreview` are PLAINTEXT in
 * memory; the cache stores them encrypted (§3.3) and `db.ts`
 * decrypts on read. Notes are never unread, never muted, never
 * blocked; there is no thread id, no addresses, no participants.
 */
export interface Note {
  /** The hub's notes.id, stringified (same convention as conversations.id). */
  id: string;
  title: string;
  /** Unix milliseconds the note was created. */
  createdAt: number;
  /** Unix milliseconds the note was last changed. */
  updatedAt: number;
  /** Unix milliseconds of the latest note message, if any. */
  lastMessageAt: number | null;
  /** Preview of the latest note message, if any. */
  lastMessagePreview: string | null;
  pinned: boolean;
  archived: boolean;
  /** Total note-message count on the phone. */
  messageCount: number;
  /** The note's chat color (ARGB), when the phone set one. */
  bubbleColorArgb?: number | null;
  /** True once this note's full history has synced down. */
  historyComplete?: boolean;
  /** Walk frontier: the lowest note-message id stored so far (newest-first walk). */
  minSyncedId?: string | null;
  /**
   * Round 50 backups — true when this note was restored from a
   * `.notebk` file and the phone hasn't claimed it yet (schema v11
   * `restored`, same rule as `Conversation.restored`). A restored
   * note keeps its backup UUID as its id, so the phone can only
   * claim it by the title + created-at match in the sync engine —
   * never by id.
   */
  restored?: boolean;
  /**
   * Category membership keys (`builtin:<name>` / `custom:<id>`,
   * the custom-categories key space) derived from the wire
   * `category` / `custom_category_id` fields. Absent/empty = the
   * default Personal filing — see `src/lib/notePlacement.ts`.
   */
  categoryKeys?: string[];
  /** True when the note lives in the Vault (wire `in_vault`). */
  inVault?: boolean;
}

/**
 * One entry in a note. All entries are the user's own (no direction,
 * no status lifecycle — a local save has no delivery). Mirrors
 * `Message` where the thread needs it: the note thread maps these
 * to `Message` (`is_outgoing: true`, no status) for bubble
 * rendering. `body` is PLAINTEXT in memory; the cache stores it
 * encrypted and `db.ts` decrypts on read.
 */
export interface NoteMessage {
  /** The hub's note_messages.id, stringified. */
  id: string;
  noteId: string;
  body: string;
  /** Unix milliseconds. */
  timestamp: number;
  /** True when this entry was edited after it was saved (the phone
   * stamps it; the marker shows under the bubble). Omitted when
   * false — the phone omits it on the wire too. */
  edited?: boolean;
  /** Phone id of the note entry this replies to, when it is a
   * reply (round 71, item 18 — notes reply like messages). The
   * phone sends it on `note_messages_batch` / `note_message_new`
   * and stores it in `relay.db` (`note_messages.reply_to_message_id`,
   * schema v15); the snapshot below is resolved at sync time, like
   * `Message.replyTo`, and is never stored. */
  replyToMessageId?: string | null;
  /** Reply quote, set when this entry was saved as a reply. A
   * snapshot (sender + quoted text) so the quote still renders if
   * the original entry is deleted later. The sender is always
   * "You" — every note entry is the user's own. */
  replyTo?: { sender: string; body: string };
  /** Synced note attachments (downloaded lazily, like MMS ones —
   * `localPath` is set once the ENCRYPTED bytes are cached). */
  syncAttachments?: SyncAttachment[];
  /**
   * Desktop-only optimistic preview (a pasted/staged image or
   * file) on an in-flight save, like `Message.attachment`: the
   * row renders it at once and keeps it through the ack until the
   * synced attachment lands, then it drops. Never on the wire,
   * never stored in relay.db.
   */
  attachment?: MessageAttachment;
  /**
   * The desktop's UUID v4 key for this save, present only on
   * entries this desktop saved (the phone stamps it on the row at
   * save time). Matched in memory, never stored in relay.db — it
   * is what lets a live push reconcile with the optimistic row.
   */
  clientMessageId?: string;
  /**
   * Why a save failed, shown inline under the bubble (React state
   * only — never written to relay.db). Set on
   * `note_message_failed`; cleared on retry and on reconcile.
   */
  saveError?: string;
}

/**
 * The phone refused a `create_note` request (`action_result` with
 * `action: "create_note"`, `ok: false`) — or the frame never left
 * (invoke failure). Unlike a write-back failure there is no `note_id`
 * and no optimistic change to revert: the dialog stays open and shows
 * the phone's `message`. `code` is the wire code (or the engine's
 * own `not_connected` / `timeout`).
 */
export interface NoteCreateFailureInfo {
  code: string;
  message: string;
}

/**
 * A note save the phone refused (`note_message_failed`) or that
 * never reached the phone (invoke failure / disconnect). `messageId`
 * is the optimistic row id (`local-<key>`) or the real id after
 * reconcile; `noteId` locates the note thread. `code` is the wire
 * code (`unknown_note`, or the engine's own `not_connected`);
 * `message` is human-readable, never a stack trace.
 */
export interface NoteMessageFailureInfo {
  messageId: string;
  noteId: string;
  code: string;
  message: string;
}

/**
 * A note action the phone did not apply (`action_result` with
 * `ok: false`, or an invoke failure that means the frame never
 * left). The app reverts its optimistic change from the phone's
 * last-known row value. `messageId` is present for
 * `delete_note_message` / `edit_note_message`.
 */
export interface NoteActionRevertInfo {
  action:
    | "rename_note"
    | "delete_note"
    | "delete_note_message"
    | "set_note_pin"
    | "set_note_archived"
    | "edit_note_message";
  noteId: string;
  messageId?: string;
  code: string;
  message: string;
}

/** Theme choice in Settings: an explicit mode, or follow the OS. */
export type ThemePreference = "light" | "dark" | "system";

/** Message text size (Settings → Appearance), mirroring mobile's TextScale. */
export type TextScaleOption = "xs" | "s" | "medium" | "l" | "xl" | "xxl";

/**
 * Per-step scale factors, exactly mobile's MessageTextSize coefficients
 * (XS 0.85, S 0.92, Medium 1, L 1.2, XL 1.45, XXL 1.75).
 */
export const TEXT_SCALE_FACTORS: Record<TextScaleOption, number> = {
  xs: 0.85,
  s: 0.92,
  medium: 1,
  l: 1.2,
  xl: 1.45,
  xxl: 1.75,
};

/** Conversation-list row density (Settings → Appearance), mirroring mobile's ListDensity. */
export type ListDensityOption = "comfort" | "standard" | "compact";

/** Notification preview mode (Settings → Notifications), mirroring mobile's PreviewMode. */
export type PreviewModeOption = "always" | "when-unlocked" | "never";

/** Conversation-list sort order, picked in the list's sort menu (the filter icon on the first section header). */
export type SortOrder = "recent" | "unread";

/** What the middle column shows: the conversation list, or a side view. */
export type ListView = "conversations" | "scheduled" | "archived" | "vault";

/** A message scheduled to send at `sendAt` — the hub phone sends it at
 * the chosen time, and the item waits in the Scheduled view until it
 * fires (or fails) and can be cancelled. The conversation title is
 * captured at schedule time so the row still renders when the
 * conversation is gone; the row looks the conversation up by id for
 * its avatar (photo / unknown glyph / group minis) and falls back to
 * the title initials when there is no conversation to find. */
export interface ScheduledMessage {
  id: string;
  conversationId: string;
  title: string;
  body: string;
  /** Unix milliseconds of the scheduled send time. */
  sendAt: number;
  /**
   * The desktop's UUID v4 dedup key for this schedule (the phone's
   * `client_message_id`) — present on schedules sent to the phone,
   * absent on legacy local-only entries from before phone scheduling.
   * The engine matches the ack, a failure, and the fired message by it.
   */
  clientMessageId?: string;
  /**
   * The phone's scheduled-message row id — from the `message_scheduled`
   * ack for a desktop-created schedule, or from the
   * `scheduled_messages` snapshot for a phone-originated one. Kept
   * for display/debug, and it IS the cancel key for phone-originated
   * entries (`cancel_scheduled_by_id`); cancelling a
   * desktop-created entry keys by `clientMessageId`, not this id. A
   * record with a `messageId` and no `clientMessageId` is a
   * phone-originated schedule.
   */
  messageId?: string;
}

export type MessageStatus = "sending" | "sent" | "delivered" | "read" | "failed";

/**
 * An image attached to a message: a GIF from Klipy, a Twemoji sticker,
 * a photo, or a generic file. Mobile sends all of these as MMS image
 * attachments; on desktop the image URL is the Klipy download URL
 * (GIFs animate natively in the webview <img>), the bundled Twemoji
 * SVG path (stickers, vector-crisp), or a Blob object URL for a photo
 * staged from the desktop (the optimistic row, until the send
 * reconciles and the real synced attachment replaces it). `width` /
 * `height` are the intrinsic size: the GIF's own aspect ratio, 1:1
 * for a sticker, the prepared photo's size — or 0 when unknown. A file
 * carries no image: `url` is empty and the thread renders a file row
 * from the `title` (the file name). Optional — mock messages carry none.
 */
export interface MessageAttachment {
  kind: "gif" | "sticker" | "photo" | "file";
  /** Image URL: Klipy download URL, `/twemoji/<codepoint>.svg`, or a Blob URL for a staged photo. Empty for files. */
  url: string;
  width: number;
  height: number;
  /** Alt text / title (the GIF title, the sticker emoji, or the file name). */
  title?: string;
  /**
   * Round B — a custom-pack sticker on the optimistic row: the pack
   * file to render from the local pack store (a `.tgs` has no image
   * URL; it renders through lottie-web). `url` stays empty then.
   */
  packSticker?: { packId: string; file: string };
}

/**
 * Round B — one sticker from an installed pack, as staged in the
 * composer. The bytes stay in the pack store until send time (the
 * engine reads + uploads them like a photo, never recompressed).
 */
export interface PackStickerRef {
  packId: string;
  /** File name inside the pack dir, e.g. `0.webp`. */
  file: string;
  emoji: string;
  mimeType: string;
}

/**
 * A photo prepared for sending: the bytes to upload (the original file
 * when it already fits its budget share, else a recompressed JPEG) +
 * the wire metadata. Built by `preparePhoto` in mediaPrep.ts.
 */
export interface PreparedPhoto {
  blob: Blob;
  mimeType: string;
  /** Intrinsic size — 0 when unknown (an undecodable GIF sent as-is). */
  width: number;
  height: number;
}

/**
 * One staged attachment in the composer. Photos and files carry the
 * real `File` (the send prepares + uploads its bytes); a GIF carries
 * the Klipy entry (its bytes download at send time); a built-in
 * sticker is just its emoji (the phone renders it — no bytes cross
 * at all); a pack sticker (Round B) carries its pack reference and
 * the send uploads the stored bytes.
 * `prepared` is the send-time prepared photo, when one was built.
 * A voice clip (round 69) is a recorded 3GP `File` (`audio/3gpp`,
 * "Voice message") with its duration — it uploads like a file, but
 * the wire carries `duration_ms` so the phone renders a voice
 * bubble, not a file row.
 */
export type StagedItem =
  | { kind: "photo"; file: File; prepared?: PreparedPhoto }
  | { kind: "file"; file: File }
  | { kind: "voice"; file: File; durationMs: number }
  | { kind: "gif"; gif: KlipyGif }
  | { kind: "sticker"; emoji: string; pack?: PackStickerRef };

export interface Message {
  id: string;
  conversationId: string;
  body: string;
  isOutgoing: boolean;
  /** Unix milliseconds. */
  timestamp: number;
  status: MessageStatus;
  /**
   * Round 69, item 3(a) — the peer's FIRST-read time for an outgoing
   * message (epoch millis), synced from the phone's `read_at`
   * (`MessageDao.markOutgoingReadUpTo`, mobile round 68). Only the
   * first read is kept: later receipts never rewrite it, so the
   * bubble shows when the peer FIRST read it. Absent on pre-sync
   * rows and on incoming messages; the bubble shows "Read 2:34 PM"
   * from it, in place of "time • Delivered".
   */
  readAt?: number | null;
  /** Sender name on incoming group messages; omitted otherwise. */
  senderName?: string;
  /**
   * The reaction on this message, whoever set it — the old "the
   * user's own quick reaction" reading died in round 54, when the
   * badge learned to carry a peer's tapback too. Ownership rides
   * alongside ([reactionBy] / [reactionIsOwn]).
   */
  reaction?: string;
  /**
   * Round 54 — who set [reaction]: the reactor's raw address for a
   * peer's tapback, synced from the phone. Absent when the reaction
   * is the user's own or its owner is unknown (an older hub, or a
   * row stored before the phone's author columns existed).
   */
  reactionBy?: string | null;
  /**
   * Round 54 — `true` only when the reaction is the user's own
   * (set on the phone or from this desktop). Absent reads as
   * not-mine: tapping the same emoji is a no-op, never a removal.
   */
  reactionIsOwn?: boolean;
  /** Image attachment (GIF or sticker), if any. */
  attachment?: MessageAttachment;
  /**
   * Reply quote, set when this message was sent as a reply. A snapshot
   * (sender + quoted text) so the quote still renders if the original
   * message is deleted later.
   */
  replyTo?: { sender: string; body: string };
  // ---- Synced fields (Slice 2, from the hub phone) ----
  /** Sender's address (for group messages, the sender, not the group). */
  address?: string;
  /** SMS or MMS, as the phone reports it. */
  type?: "sms" | "mms";
  /** Unix milliseconds the carrier accepted the message (may differ from `timestamp`). */
  dateSent?: number;
  /** Read state on the phone. */
  read?: boolean;
  /** Starred on the phone. */
  starred?: boolean;
  /** Carrier error code on failed sends, if the phone reports one. */
  errorCode?: number | null;
  /** Phone id of the message this replies to, when it is a reply. */
  replyToMessageId?: string | null;
  // ---- Slice 3 (send from the desktop) ----
  /**
   * The desktop's UUID v4 key for this send, present only on messages
   * this desktop sent (the phone stamps it on the row at send time).
   * Matched in memory, never stored in relay.db — it is what lets a
   * live push reconcile with the optimistic row.
   */
  clientMessageId?: string;
  /**
   * Why a send failed, shown inline under the bubble (React state only
   * — never written to relay.db). Set on `message_failed`; cleared on
   * retry and on reconcile.
   */
  sendError?: string;
  /**
   * Synced MMS attachments (Slice 4 downloads their bytes lazily —
   * `localPath` is set once the file is cached, and the thread shows
   * the real media; until then it shows a placeholder). A new kind
   * alongside the GIF/sticker `attachment`.
   */
  syncAttachments?: SyncAttachment[];
  /**
   * True when this message was edited after it was sent/saved — a
   * note entry, or an E2E message whose `editedAt` is set. The
   * marker shows under the bubble.
   */
  edited?: boolean;
  /**
   * E2E edit/delete — the hub's stable id for this encrypted
   * message (wire `e2e_message_id`), present only on encrypted
   * messages the hub can edit/delete for everyone. Stored in
   * `relay.db` (`e2e_message_id`, schema v17); absent on plain
   * messages and on rows synced from an older hub.
   */
  e2eMessageId?: string | null;
  /**
   * E2E edit — when the message was last edited (epoch millis,
   * wire `edited_at`). Sets `edited`; stored in `relay.db`
   * (`edited_at`, schema v17).
   */
  editedAt?: number | null;
  /**
   * E2E edit — the hub's edit counter (wire `edit_revision`),
   * higher is newer. A stale batch/`message_updated` carrying a
   * lower revision never overwrites a newer body. Stored in
   * `relay.db` (`edit_revision`, schema v17).
   */
  editRevision?: number | null;
  /**
   * E2E (§9.1) — true when this message was encrypted on the wire
   * (Relay-to-Relay 1:1 text). The thread shows a lock on its
   * timestamp line; plain messages (MMS, attachments, the first
   * plain message) carry no lock. Omitted by older hubs (treated
   * as false) and stored in `relay.db` (`encrypted`, schema v7).
   */
  encrypted?: boolean;
  /**
   * E2E (§9.1) — the ciphertext arrived but could not be decrypted
   * on the hub: the thread renders the undecryptable placeholder
   * row instead of a bubble. The hub never sends the ciphertext
   * bytes — only this flag. Omitted by older hubs (treated as
   * false) and stored in `relay.db` (`decrypt_failed`, schema v7).
   */
  decryptFailed?: boolean;
}

/**
 * An MMS attachment synced from the hub phone. `localPath` stays null
 * until Slice 4's lazy download caches the bytes; until then the
 * thread shows a placeholder built from the MIME type, file name,
 * size, and dimensions. Reused for NOTE attachments (round 36):
 * `isNote` marks one, and its cached bytes are the AES-256-GCM
 * envelope (§3.3), decrypted on render — never served raw.
 */
export interface SyncAttachment {
  id: string;
  messageId: string;
  mimeType: string;
  fileName: string | null;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  localPath: string | null;
  thumbBase64?: string | null;
  /**
   * Desktop-only (round 36, notes): this attachment belongs to a
   * note message — its cached file holds ENCRYPTED bytes, and its
   * id lives in the note-attachment id space (which can collide
   * with MMS attachment ids, so the downloader + progress sets
   * namespace it as `note:<id>`).
   */
  isNote?: boolean;
}

/** How much of the phone's history this desktop syncs (chosen once per hub). */
export type SyncMode = "full" | "new_only";

/** One row of the `sync_state` table: the sync state for one hub. */
export interface SyncState {
  hubId: string;
  mode: SyncMode;
  /** Max message id durably stored — the incremental cursor (§7). */
  globalLastMessageId: string;
  /**
   * Max NOTE-message id durably stored — the note delta cursor
   * (round 36, schema v6). Note messages live in their own id
   * space, so they need their own cursor. Absent on pre-v6 rows
   * (treated as "0").
   */
  noteLastMessageId?: string;
  initialSyncDone: boolean;
  /** Unix milliseconds of the last completed sync, if any. */
  lastSyncAt: number | null;
}

// ---- Slice 5: contact sync (names + avatars) ----

/**
 * One synced contact, keyed by a normalized phone number (one row per
 * number — a multi-number contact fans out, and every number resolves
 * to the same name and photo). `photoUpdatedAt` is the phone's
 * `CONTACT_LAST_UPDATED_TIMESTAMP` for the contact, present only when
 * `hasPhoto` is true — it is the photo-staleness version: a cached
 * file is current only while the stored version still matches it.
 * `avatarLocalPath` is the cached photo's relative path under the app
 * data dir (`avatars/<hub_id>/<hash>.<ext>`), null until downloaded.
 *
 * `localAvatar` / `localAvatarBaseline` are desktop-local, never on
 * the wire: a photo the user picked here (the detail pane's camera
 * badge) while the phone's photo still stands. `localAvatarBaseline`
 * is the phone's `photo_updated_at` at pick time (null when the
 * contact had no photo): the directory keeps the local photo across
 * re-syncs while the phone's version still equals the baseline, and
 * the phone's photo replaces it the moment the version moves — the
 * phone is the source of truth. While an override stands, the
 * directory reports `hasPhoto: true` with `photoUpdatedAt` equal to
 * the baseline, so the avatar renders from the local file.
 */
export interface ContactEntry {
  displayName: string;
  hasPhoto: boolean;
  photoUpdatedAt: number | null;
  avatarLocalPath: string | null;
  /** A locally picked photo stands for this contact (see above). */
  localAvatar?: boolean;
  /** The phone's `photo_updated_at` at pick time (see above). */
  localAvatarBaseline?: number | null;
}

/**
 * A contact's avatar as the UI renders it: `src` is the display URL
 * (an `asset://` URL from `convertFileSrc`, resolved once per path),
 * `path` the relative cache path it came from (the Blob-URL fallback
 * reads the bytes back through it when the asset URL doesn't serve).
 * Both null when there is no cached photo to show.
 */
export interface AvatarSource {
  src: string | null;
  path: string | null;
  /**
   * Photo version (`photo_updated_at`): changes when the contact's photo
   * changes. The file path — and the display URL — stay the same across a
   * re-download, so the Avatar keys its reload on this, not on `src`.
   */
  version: number | null;
}

// ---- Slice 3: send from the desktop + write-back ----

/** One pin per conversation: which message, and when it was pinned (the
 * banner shows the pin date, like mobile's `pinnedAt`). */
export interface PinnedEntry {
  messageId: string;
  pinnedAt: number;
}

/** The write-back actions the desktop can send (§2.1): each maps 1:1 to
 * a wire type, and `action_result` echoes it back. */
export type WriteBackAction =
  | "mark_read"
  | "mark_all_read"
  | "set_pin"
  | "set_archived"
  | "set_muted"
  | "set_blocked"
  | "set_reaction"
  | "set_pinned_message"
  // E2E edit/delete — both carry a `message_id` (not a
  // conversation), echoed by `action_result`, so they branch
  // before the `conversation_id` guard in `onActionResult`.
  | "edit_message"
  | "delete_message"
  | "set_category_muted"
  // Round 57: the maps-provider write — it branches before the
  // `conversation_id` guard in `onActionResult` (it carries a
  // provider, not a conversation), like `set_category_muted`.
  | "set_maps_provider"
  // Round 62: the per-chat accent write — a `conversation_id`
  // write-back like `set_pin`, reverted through `onActionResult`.
  | "set_chat_color"
  // Round 71, group UI: the group-name write — a `conversation_id`
  // write-back like `set_chat_color`. No optimistic change (the
  // phone's `conversation_updated` echo carries the new name), so a
  // refusal only shows the error dialog.
  | "rename_conversation"
  // Round 42: the E2E actions — both carry an `address` (not a
  // conversation), echoed by `action_result`, so they branch before
  // the `conversation_id` guard in `onActionResult` like
  // `set_category_muted`.
  | "set_e2e_verified"
  | "retry_e2e_probe"
  // GAP 12-desktop: the Encryption-settings write — it carries a
  // `setting` (not a conversation), so it branches before the
  // `conversation_id` guard in `onActionResult` like
  // `set_category_muted`.
  | "set_encryption_setting"
  // Display-settings write (round 73 follow-up) — it carries a
  // `setting` (not a conversation), so it branches before the
  // `conversation_id` guard in `onActionResult` like
  // `set_encryption_setting`.
  | "set_display_setting"
  // Round 74 — the profile write: it carries a display name +
  // avatar (not a conversation), so it branches before the
  // `conversation_id` guard in `onActionResult` like
  // `set_display_setting`. A refusal reverts the optimistic
  // profile edit; `ok: true` needs nothing (the phone re-sends
  // the full `own_profile` frame on change).
  | "set_profile";

/**
 * One of the phone's Encryption-settings toggles, keyed by the
 * snapshot field name (GAP 12-desktop — the phone's
 * `AppSettings.EncryptionSettings` wire shape, verbatim):
 * `auto_discover_relay_contacts` (the hub's auto-probe toggle),
 * `typing_indicators`, `presence_indicators`, `read_receipts`.
 * All four are send-only toggles.
 */
export type EncryptionSettingKey =
  | "auto_discover_relay_contacts"
  | "typing_indicators"
  | "presence_indicators"
  | "read_receipts";

/**
 * The phone's Encryption-settings snapshot (GAP 12-desktop): the
 * four send-only toggles, as carried by the `encryption_settings`
 * frame (sent after every `sync_request` and on any toggle change).
 * The phone is the source of truth — the snapshot replaces the
 * desktop's values wholesale.
 */
export interface EncryptionSettings {
  autoDiscoverRelayContacts: boolean;
  typingIndicators: boolean;
  presenceIndicators: boolean;
  readReceipts: boolean;
}

/**
 * The phone's defaults for the four toggles (GAP 12-desktop):
 * auto-discover off, the three indicators on. The desktop shows
 * these until the first `encryption_settings` frame arrives — the
 * hub sends the frame after every sync, so the pre-sync display is
 * brief, and it matches what a fresh phone holds.
 */
export const DEFAULT_ENCRYPTION_SETTINGS: EncryptionSettings = {
  autoDiscoverRelayContacts: false,
  typingIndicators: true,
  presenceIndicators: true,
  readReceipts: true,
};

/**
 * One of the phone's Display-settings values, keyed by the snapshot
 * field name (round 73 follow-up — the phone's display-settings wire
 * shape, verbatim): `show_avatars` (the conversation-list avatars),
 * `show_categories` (the category tabs / filtering), `preview_lines`
 * (the conversation-list preview line count, 1 or 2 — NOT
 * notification previews, NOT link previews).
 */
export type DisplaySettingKey =
  | "show_avatars"
  | "show_categories"
  | "preview_lines"
  | "use_address_book_photos";

/**
 * The phone's Display-settings snapshot (round 73 follow-up): the
 * three display values, as carried by the `display_settings` frame
 * (sent after every `sync_request` and on any change). The phone is
 * the source of truth — the snapshot replaces the desktop's values
 * wholesale. `previewLines` is `1 | 2`.
 */
export interface DisplaySettings {
  showAvatars: boolean;
  showCategories: boolean;
  previewLines: 1 | 2;
  /** Address-book contact photo/name override the Relay profile when true (default). */
  useAddressBookPhotos: boolean;
}

/**
 * The phone's defaults for the three display values (round 73
 * follow-up): avatars on, categories on, 2 preview lines. The
 * desktop shows its localStorage cache until the first
 * `display_settings` frame arrives — the hub sends the frame after
 * every sync, so the pre-sync display is brief, and the cache
 * matches what the phone last held.
 */
export const DEFAULT_DISPLAY_SETTINGS: DisplaySettings = {
  showAvatars: true,
  showCategories: true,
  previewLines: 2,
  useAddressBookPhotos: true,
};

/**
 * The phone's OWN profile (round 74): the display name the user
 * chose + the phone number + the 96 px avatar thumbnail, as
 * carried by the `own_profile` frame (sent after every sync and
 * on any profile change). The phone is the source of truth — the
 * snapshot replaces the desktop's profile wholesale.
 * `avatarBase64` is the thumbnail as standard base64 (JPEG,
 * ≤ 8 KB), or null when no avatar is set; `avatarHash` is the
 * first 8 bytes of its SHA-256 as 16 lowercase hex chars, or
 * null with no avatar. `updatedAtMs` is the phone's write time
 * (the LWW key — the desktop never compares it, the phone
 * already resolved conflicts).
 */
export interface OwnProfile {
  displayName: string | null;
  phoneNumber: string | null;
  avatarBase64: string | null;
  avatarHash: string | null;
  updatedAtMs: number;
}

/** The empty own profile, shown before the first `own_profile` frame arrives. */
export const DEFAULT_OWN_PROFILE: OwnProfile = {
  displayName: null,
  phoneNumber: null,
  avatarBase64: null,
  avatarHash: null,
  updatedAtMs: 0,
};

/**
 * One peer's pushed profile (round 74): the display name + the
 * 96 px avatar thumbnail that peer chose, as carried by the
 * `peer_profiles` frame (sent after every sync and on any peer
 * profile change). `address` is the canonical phone number (the
 * key the desktop resolves against). Same avatar shape as
 * [OwnProfile].
 */
export interface PeerProfile {
  address: string;
  displayName: string | null;
  avatarBase64: string | null;
  avatarHash: string | null;
  updatedAtMs: number;
}

/**
 * Round 74 — the peer avatar as a data URL, for `<img>` / the
 * Avatar component: `data:image/jpeg;base64,…` when the profile
 * carries a thumbnail, null otherwise. The thumbnail is always
 * JPEG (the phone re-encodes on send), so the MIME is fixed.
 * Takes the thumbnail shape, not the whole profile, so the own
 * profile (which has no address) uses it too.
 */
export function peerAvatarSrc(
  profile: { avatarBase64: string | null } | null | undefined,
): string | null {
  if (!profile || !profile.avatarBase64) return null;
  return `data:image/jpeg;base64,${profile.avatarBase64}`;
}

/**
 * Round 74 — the override rule, desktop half (mirrors the
 * phone's `PeerProfileResolver`): a contact entry wins when
 * present — the contact name overrides the pushed display name,
 * the contact photo overrides the pushed avatar. With no
 * contact entry the pushed profile is used; with neither, the
 * number (as the name) and no avatar (the initial disc).
 * Each half resolves independently: a contact with a name but
 * no photo shows the contact name + the pushed avatar.
 */
export function resolvePeerProfile(
  contactName: string | null | undefined,
  contactPhotoSrc: string | null | undefined,
  peer: PeerProfile | null | undefined,
  number: string,
  useAddressBookPhotos: boolean = true,
): { displayName: string; avatarSrc: string | null } {
  const contact = contactName?.trim() ? contactName : null;
  const pushed = peer?.displayName?.trim() ? peer.displayName : null;
  const displayName = useAddressBookPhotos
    ? (contact ?? pushed ?? number)
    : (pushed ?? contact ?? number);
  const contactPhoto = contactPhotoSrc?.trim() ? contactPhotoSrc : null;
  const pushedPhoto = peerAvatarSrc(peer);
  const avatarSrc = useAddressBookPhotos
    ? (contactPhoto ?? pushedPhoto)
    : (pushedPhoto ?? contactPhoto);
  return { displayName, avatarSrc };
}

/**
 * A send the phone refused (`message_failed`) or that never reached the
 * phone (invoke failure / disconnect). `messageId` is the optimistic
 * row id (`local-<key>`) or the real id after reconcile;
 * `conversationId` locates the thread. `code` is the wire code
 * (`hub_not_default_sms`, `unknown_conversation`, `blocked_recipient`,
 * `message_too_long`, `send_failed`, `internal`, or the engine's own
 * `not_connected`); `message` is human-readable, never a stack trace.
 */
export interface SendFailureInfo {
  messageId: string;
  conversationId: string;
  code: string;
  message: string;
}

/**
 * A dial that never got through: the phone refused it (`dial_result`
 * with `ok: false`), or both dial paths failed (the Wi-Fi send and
 * the HFP fallback). `message` is human-readable, never a stack
 * trace; the wire error code, when the phone sent one, is
 * diagnostic-only and never shown.
 */
export interface CallDialFailureInfo {
  message: string;
}

/**
 * An action the phone did not apply (`action_result` with `ok: false`,
 * or an invoke failure that means the frame never left). The app
 * reverts its optimistic change from the phone's last-known row value
 * (or its own backup for mark-read / reactions). `messageId` is present
 * for `set_reaction` / `set_pinned_message`; `conversationId` is
 * absent for `mark_all_read`, which has no single conversation; and
 * `category` is present for `set_category_muted` (the phone echoes the
 * toggled category in its `action_result`, like `conversation_id` for
 * the flag actions). `address` is present for the round-42 E2E
 * actions (`set_e2e_verified` / `retry_e2e_probe`) — the phone
 * echoes the peer address the same way. `setting` is present for
 * the GAP 12-desktop encryption write (`set_encryption_setting`) and
 * the display write (`set_display_setting`) — the phone echoes the
 * toggled setting the same way, when it sends one.
 */
export interface ActionRevertInfo {
  action: WriteBackAction;
  conversationId?: string;
  messageId?: string;
  category?: MessageCategory;
  address?: string;
  setting?: EncryptionSettingKey | DisplaySettingKey;
  code: string;
  message: string;
}

/**
 * The phone refused a `create_conversation` request (`action_result`
 * with `action: "create_conversation"`, `ok: false`) — or the frame
 * never left (invoke failure). Unlike a write-back failure there is
 * no `conversation_id` and no optimistic change to revert: the dialog
 * stays open and shows the phone's `message`. `code` is the wire code
 * (or the engine's own `not_connected`).
 */
export interface ConversationCreateFailureInfo {
  code: string;
  message: string;
}

/**
 * The phone refused a `set_contact_photo` request (`action_result`
 * with `action: "set_contact_photo"`, `ok: false`) — or the frame
 * never left (invoke failure / no contact for the number). The local
 * choice STAYS applied: the desktop keeps showing the picked photo
 * and the detail pane shows `message` under the name. `message` is
 * the full display sentence (the phone's reason is already folded
 * into it); `code` is the wire code (or the engine's own
 * `not_connected` / `unknown_contact`).
 */
export interface ContactPhotoFailureInfo {
  address: string;
  code: string;
  message: string;
}

/** Why the composer is disabled, if it is (`null` = ready to send). */
export type SendDisabledReason =
  | "reconnecting"
  | "not-connected"
  | "hub-not-default";
