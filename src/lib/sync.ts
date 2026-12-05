/**
 * The sync engine: the TypeScript state machine that owns conversation +
 * message sync with the hub phone (Slice 2), sending + write-back
 * (Slice 3), attachment bytes + media sends (Slice 4), scheduled
 * messages through the phone (Phase 2), and contact sync — names +
 * avatars (Slice 5). Rust is only a pipe — it forwards raw
 * `sync-message` frames here, and this module parses them,
 * stores batches in `relay.db`, tracks cursors, fills gaps, and pushes
 * live updates into React state via callbacks.
 *
 * Wire contract: ARCHITECTURE.md ("Sync — Slice 2", "Slice 3 — send
 * from the desktop + write-back", "Slice 4 — attachment bytes + media
 * sends"). All ids on the wire are decimal strings of the phone's ids;
 * they are compared with BigInt (phone ids are 64-bit and can exceed
 * JS number precision).
 *
 * Cursor rule (§7): the global cursor advances only AFTER a batch is
 * durably stored, and it is always the max id actually stored — never
 * the server's cursor from `sync_complete` (a live message could still
 * be in flight past it). The one exception is `new_only` mode, where
 * there are no batches: the `sync_started` cursor IS the "now" baseline.
 *
 * Send rule (Slice 3): optimistic rows live in React state only, never
 * in `relay.db` — the pending outbox is in-memory, keyed by the
 * desktop's UUID v4 client message id, and the phone is the source of
 * truth, so a restart loses the pending row and the next sync shows
 * what actually sent. Media sends (Slice 4) extend the outbox with the
 * prepared upload bytes, kept until reconcile so an `upload_expired`
 * retry can re-upload without re-preparing.
 */
import {
  accentValueString,
  parseAccentColor,
  parseAccentValue,
} from "./accent";
import { GRADIENT_VALUE_PREFIX } from "./chatGradients";
import {
  AVATAR_ID_PREFIX,
  AttachmentDownloader,
  AttachmentUploader,
  NOTE_ATTACHMENT_ID_PREFIX,
  UploadError,
  avatarNumber,
  base64urlEncode,
  cacheRelativePath,
  cachedAvatarOk,
  deleteAttachmentFile,
  thumbnailPathFor,
  displayUrlFor,
  isAvatarId,
  isNoteAttachmentId,
  localAvatarRelativePath,
  noteAttachmentId,
  rawNoteAttachmentId,
  readCachedFile,
  writeVerifiedFile,
} from "./attachments";
import { findRestoredNoteTwins } from "./backup";
import { loadCacheHubId, saveCacheHubId } from "./cacheHub";
import {
  CATEGORY_ORDER,
  classifyMessage,
  computeStickyCategory,
  parseCustomCategories,
  updateStickyCategory,
  type CustomCategoriesSyncState,
  type MessageCategory,
} from "./categories";
import {
  callStore,
  connectCall,
  hangupCall,
  remoteEndCall,
  resolveEndCallResult,
  startIncomingCall,
  startOutgoingCall,
  type CallParty,
} from "./calls";
import {
  chatBackgroundFileValue,
  chatBackgroundRelativePath,
  clearChatBackground as clearStoredChatBackground,
  getChatBackground,
  setChatBackground as storeChatBackground,
  setChatBrightness as storeChatBrightness,
  type ChatBackgroundPick,
} from "./chatBackground";
import {
  deleteChatBackgroundFile,
  saveChatBackgroundImage,
} from "./chatBackgroundFiles";
import { base64Decode, base64Encode } from "./notesCrypto";
import {
  ContactDirectory,
  nanpSuffix,
  normalizePhone,
  samePhoneNumber,
  type ContactRow,
  type StaleAvatar,
} from "./contacts";
import { diag } from "./diag";
import { validThumbBase64 } from "./thumb"; // Error log (local-only, see src/lib/diag.ts)
import { dialViaHfp } from "./hfp";
import {
  countMessages,
  clearLocalAvatar,
  deleteContactPhones,
  deleteConversation,
  deleteMessageRow,
  getConversation,
  getMessageById,
  getSyncState,
  hasOutgoingMessage,
  listAllMessages,
  listContactPhones,
  listConversations,
  listMessages,
  markConversationRead,
  pruneContactPhones,
  pruneConversations,
  saveSyncState,
  setAttachmentLocalPath,
  setContactAvatarPath,
  setConversationFrontier,
  setLocalAvatar,
  setStickyCategory,
  updateConversationPreview,
  updateMessageFields,
  upsertContactPhones,
  upsertConversations,
  upsertMessages,
  wipeCache,
  type MessageFieldPatch,
} from "./db";
// Round 36: the note cache functions come in through a NAMESPACE
// import, not named imports — the engine tests resolve `./db` to
// `tests/stubs/sync-db.mjs`, which is FROZEN (round 35) and cannot
// gain the new exports; a named import of a missing export fails
// ESM linking for every engine test. A namespace import links
// regardless, and the note handlers only run when a note frame
// arrives (no existing test sends one). New tests use a stub that
// provides the note functions (see `tests/stubs/sync-notes-db.mjs`).
// Round 42: the E2E cache functions ride the same namespace import
// for the same reason (see `tests/stubs/sync-e2e-db.mjs`) — and
// `loadCache` guards them with a `typeof` check, because the older
// engine-test stubs resolve `./db` to a stub without the E2E
// functions (the launch load must not throw there).
import * as notesDb from "./db";
import {
  cancelScheduled as invokeCancelScheduled,
  cancelScheduledById as invokeCancelScheduledById,
  conversationAction,
  createConversation as invokeCreateConversation,
  createNote as invokeCreateNote,
  deleteMessage as invokeDeleteMessage,
  deleteNote as invokeDeleteNote,
  deleteNoteMessage as invokeDeleteNoteMessage,
  editMessage as invokeEditMessage,
  dialRequest as invokeDialRequest,
  editNoteMessage as invokeEditNoteMessage,
  markAllRead as invokeMarkAllRead,
  markRead as invokeMarkRead,
  noteAction as invokeNoteAction,
  noteHubTunnelIp as invokeNoteHubTunnelIp,
  onSyncMessage,
  renameConversation as invokeRenameConversation,
  renameNote as invokeRenameNote,
  requestAttachment as invokeRequestAttachment,
  requestAvatar as invokeRequestAvatar,
  requestContacts as invokeRequestContacts,
  requestMessages,
  requestStickerPackFile as invokeRequestStickerPackFile,
  requestNoteMessages as invokeRequestNoteMessages,
  retryE2eProbe as invokeRetryE2eProbe,
  saveNoteMessage as invokeSaveNoteMessage,
  scheduleMessage as invokeScheduleMessage,
  sendGroupReadReceipt as invokeSendGroupReadReceipt,
  sendMessage,
  sendPresence as invokeSendPresence,
  sendReadReceipt as invokeSendReadReceipt,
  sendTyping as invokeSendTyping,
  setCategoryMuted as invokeSetCategoryMuted,
  setChatBackground as invokeSetChatBackground,
  setChatColor as invokeSetChatColor,
  setDisplaySetting as invokeSetDisplaySetting,
  setProfile as invokeSetProfile,
  setE2eVerified as invokeSetE2eVerified,
  setEncryptionSetting as invokeSetEncryptionSetting,
  setMapsProvider as invokeSetMapsProvider,
  setContactPhoto as invokeSetContactPhoto,
  setPinnedMessage as invokeSetPinnedMessage,
  setReaction as invokeSetReaction,
  startSync,
  uploadAttachmentChunk,
  uploadAttachmentStart,
  type ConnectionStatus,
  type ConversationFlagAction,
  type NoteFlagAction,
  type SendAttachmentWire,
} from "./link";
import {
  MMS_CAP_MESSAGE,
  MMS_PAYLOAD_CAP_BYTES,
  MIN_IMAGE_BYTES,
  partParImage,
  prepareGif,
  preparePhoto,
  utf8ByteLength,
} from "./mediaPrep";
import { formatPhoneNumberForDisplay } from "./phoneFormat";
import { voiceLabel } from "./voiceRecorder";
import {
  previewAfterMessageChange,
  type DeleteMessageScope,
} from "./messageEditDelete";
import { stickerSvgUrl } from "./twemoji";
import {
  parseStickerPackFileChunk,
  parseStickerPacksFrame,
} from "./stickerPacks";
import {
  applyStickerPackFileChunk,
  applySyncedStickerPacks,
} from "./stickerPackStore";
import { preparePackSticker } from "./stickerSendPrep";
import {
  parseVaultPinSettings,
  type VaultPinSettings,
} from "./vaultPin";
import type {
  ActionRevertInfo,
  AvatarSource,
  CallDialFailureInfo,
  ContactPhotoFailureInfo,
  Conversation,
  ConversationCreateFailureInfo,
  E2eNotice,
  E2eNoticeKind,
  E2ePeer,
  E2ePeerState,
  E2eProbeMethod,
  E2eProbeResultInfo,
  EncryptionSettingKey,
  EncryptionSettings,
  DisplaySettingKey,
  DisplaySettings,
  OwnProfile,
  PeerProfile,
  Message,
  MessageAttachment,
  MessageStatus,
  Note,
  NoteActionRevertInfo,
  NoteCreateFailureInfo,
  NoteMessage,
  NoteMessageFailureInfo,
  ScheduledMessage,
  SendFailureInfo,
  StagedItem,
  SyncAttachment,
  SyncMode,
  SyncState,
  WriteBackAction,
} from "./types";
import type { MapsProvider } from "./smartActions";
import type { TypingSendersByConversation } from "./typing";
import {
  bumpLastSeenForward,
  type GroupPresenceByConversation,
  type PresenceByConversation,
} from "./presence";
import {
  clearGroupPresenceLastSeen,
  clearPresenceLastSeen,
  loadGroupPresenceLastSeen,
  loadPresenceLastSeen,
  saveGroupPresenceLastSeen,
  savePresenceLastSeen,
} from "./presenceLastSeen";
import {
  applyNotePlacements,
  clearNotePlacements,
  forgetNotePlacement,
  parseNotePlacement,
  pruneNotePlacements,
  recordNotePlacements,
} from "./notePlacement";

/**
 * Round 66 — how long a typing sender stays live after its last
 * START (or heartbeat) frame: the hub re-sends START every few
 * seconds while the peer keeps typing, and a lost STOP clears
 * within this window (same safety net as the phone). Receivers
 * expire on their OWN clock, from receipt time — the frame's `t`
 * (the hub's receipt time) is informational only, never used for
 * expiry (clock skew). Exported for the node tests
 * (`tests/syncTyping.test.ts`).
 */
export const TYPING_EXPIRY_MS = 10_000;

export type SyncPhase = "idle" | "prompting" | "syncing" | "live" | "error";

export interface SyncProgress {
  imported: number;
  total: number;
}

export interface SyncErrorInfo {
  code: string;
  message: string;
}

export interface SyncUiState {
  phase: SyncPhase;
  progress: SyncProgress | null;
  error: SyncErrorInfo | null;
  hubId: string | null;
  /**
   * Whether the hub phone app is the phone's default SMS app.
   * `null` = unknown (not connected yet, or no sync has reported it)
   * — the warning banner only shows on a definite `false`.
   */
  isDefaultSms: boolean | null;
  /**
   * Whether contact sync is working. `false` only after a
   * `contacts_error` — Settings shows the reason + Retry then.
   * Starts `true`: no error known yet, and a phone that never sends
   * contacts (an older build) is a documented mixed-version state,
   * not an error.
   */
  contactsAvailable: boolean;
  /** The last `contacts_error`, when `contactsAvailable` is false. */
  contactsError: SyncErrorInfo | null;
  /**
   * True while the current run is a delta (resumed from a stored
   * cursor — a reconnect or a retry) rather than a first sync. The
   * dialog shows at once for a first sync; for a delta it waits for
   * real work or a moment's delay (see `shouldShowSyncDialog`), so
   * a brief blip never flashes the popup.
   */
  isDelta: boolean;
}

/**
 * How long a delta (reconnect) sync must run before its dialog
 * appears when the phone has not announced any work yet — long
 * enough that a sub-second empty catch-up stays invisible, short
 * enough that a real catch-up never feels stuck.
 */
export const DELTA_SYNC_DIALOG_DELAY_MS = 1000;

/**
 * Whether the sync dialog shows for this UI state. A first sync
 * shows at once; a delta shows only once the phone has announced
 * real work (`total > 0`, from `sync_started`) or the run has
 * lasted past `DELTA_SYNC_DIALOG_DELAY_MS` (`deltaElapsed`) — a
 * sub-second empty delta, the usual shape of a brief Wi-Fi blip,
 * never flashes the popup, while a catch-up with messages to pull
 * shows as soon as its size is known.
 */
export function shouldShowSyncDialog(
  ui: SyncUiState,
  deltaElapsed: boolean,
): boolean {
  if (ui.phase !== "syncing" || !ui.progress) return false;
  if (!ui.isDelta) return true;
  return deltaElapsed || ui.progress.total > 0;
}

/**
 * Parse a `category_mutes` frame payload: the phone's full set of
 * muted categories. The wire field is `muted_categories` (an array of
 * lowercase wire names); `categories` is accepted as a fallback.
 * Unknown names are dropped, duplicates collapsed, and the order is
 * normalized to `CATEGORY_ORDER` so the state is comparable by value.
 * Anything malformed yields an empty set — never a throw (a bad frame
 * must not kill the engine).
 */
export function parseCategoryMutes(
  payload: Record<string, unknown>,
): MessageCategory[] {
  const primary = payload["muted_categories"];
  const list = Array.isArray(primary) ? primary : payload["categories"];
  if (!Array.isArray(list)) return [];
  const found = new Set<string>();
  for (const value of list) {
    if (typeof value === "string") found.add(value);
  }
  return CATEGORY_ORDER.filter((category) => found.has(category));
}

/**
 * Canonicalise a sender address, the desktop port of the phone's
 * `String.canonicalPhone()` (core StringExt): NANP numbers reduce to
 * their 10 digits (a leading +1 / 1 is stripped); anything else keeps
 * its normalized form. The snapshot's group senders arrive canonical
 * from the hub already — this is the defensive half, so a sender in
 * another form still keys the same member as the live frames and the
 * render-side lookups.
 */
function canonicalSender(sender: string): string {
  const normalized = normalizePhone(sender);
  return nanpSuffix(normalized) ?? normalized;
}

/**
 * Parse a `presence_snapshot` frame payload (round 71, item 7 — the
 * presence backfill): the phone's full per-conversation last-seen
 * set, sent on (re)connect so a linked device that missed live
 * `presence` frames learns the current values. The phone is the
 * source of truth — the snapshot replaces the desktop's map
 * wholesale.
 *
 * The wire field is `entries` (an array of `{conversation_id,
 * last_seen}` objects, mirroring the `peers` / `notices` arrays of
 * the other wholesale-replace frames); a `last_seen` object map
 * (`{conversation_id: epochMillis}`) is accepted as a fallback.
 * Entries with a missing/blank conversation id or a non-finite,
 * non-positive timestamp are dropped. A payload carrying neither
 * field is not a snapshot at all and yields null (the caller drops
 * it silently, keeping the map — a corrupt frame must not wipe good
 * data); a valid but empty snapshot yields an empty array, which
 * the caller applies as "nothing seen". Never a throw — a bad frame
 * must not kill the engine.
 *
 * Round 72 — a group entry carries its member as an optional
 * `sender` (the phone's `PresenceManager.groupLastSeenMs` keys are
 * `(conversationId, canonical member)` pairs, so the snapshot's
 * group entries are per-member). A sender-bearing entry is a group
 * entry; one without is 1:1 (the `last_seen` map fallback has no
 * sender, so it is 1:1-only). The same conversation id can appear
 * once per member, so duplicates are keyed by (conversation,
 * sender) — a later entry for the same pair wins.
 */
export function parsePresenceSnapshot(
  payload: Record<string, unknown>,
): Array<{
  conversationId: string;
  lastSeenMs: number;
  sender?: string;
}> | null {
  const found = new Map<
    string,
    { conversationId: string; lastSeenMs: number; sender?: string }
  >();
  const raw = payload["entries"];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const conversationId = asString(entry["conversation_id"], "");
      const lastSeenMs = entry["last_seen"];
      if (conversationId === "") continue;
      if (
        typeof lastSeenMs !== "number" ||
        !Number.isFinite(lastSeenMs) ||
        lastSeenMs <= 0
      ) {
        continue;
      }
      const sender = asString(entry["sender"], "");
      const key = `${conversationId}\0${sender}`;
      found.set(key, {
        conversationId,
        lastSeenMs,
        ...(sender === "" ? {} : { sender }),
      });
    }
    return [...found.values()];
  }
  const map = payload["last_seen"];
  if (!isRecord(map)) return null;
  for (const [conversationId, lastSeenMs] of Object.entries(map)) {
    if (conversationId === "") continue;
    if (
      typeof lastSeenMs !== "number" ||
      !Number.isFinite(lastSeenMs) ||
      lastSeenMs <= 0
    ) {
      continue;
    }
    found.set(conversationId, { conversationId, lastSeenMs });
  }
  return [...found.values()];
}

/**
 * Parse an `encryption_settings` frame payload (GAP 12-desktop):
 * the phone's full Encryption-settings snapshot — the four
 * send-only toggles under their wire names
 * (`auto_discover_relay_contacts`, `typing_indicators`,
 * `presence_indicators`, `read_receipts`). All four fields are
 * JSON booleans and all four are REQUIRED: a missing or
 * non-boolean flag is malformed and yields null — the caller drops
 * it silently, keeping the last-known values (the hub skips the
 * frame when its settings are unreadable, so a missing frame must
 * never reset the desktop to defaults). Never a throw — a bad
 * frame must not kill the engine.
 */
export function parseEncryptionSettings(
  payload: Record<string, unknown>,
): EncryptionSettings | null {
  const autoDiscover = payload["auto_discover_relay_contacts"];
  const typing = payload["typing_indicators"];
  const presence = payload["presence_indicators"];
  const readReceipts = payload["read_receipts"];
  if (
    typeof autoDiscover !== "boolean" ||
    typeof typing !== "boolean" ||
    typeof presence !== "boolean" ||
    typeof readReceipts !== "boolean"
  ) {
    return null;
  }
  return {
    autoDiscoverRelayContacts: autoDiscover,
    typingIndicators: typing,
    presenceIndicators: presence,
    readReceipts,
  };
}

/** The four snapshot field names, as the `set_encryption_setting` write-back keys them. */
const ENCRYPTION_SETTING_KEYS: ReadonlySet<string> = new Set([
  "auto_discover_relay_contacts",
  "typing_indicators",
  "presence_indicators",
  "read_receipts",
]);

/**
 * GAP 12-desktop — narrow a wire string to an
 * `EncryptionSettingKey` (an `action_result` echo, or a caller
 * value). Anything else is not a setting the phone knows.
 */
export function isEncryptionSettingKey(
  value: string,
): value is EncryptionSettingKey {
  return ENCRYPTION_SETTING_KEYS.has(value);
}

/**
 * Parse a `display_settings` frame payload (round 73 follow-up):
 * the phone's full Display-settings snapshot — the three display
 * values under their wire names (`show_avatars`,
 * `show_categories`, `preview_lines`). The two toggles are JSON
 * booleans and `preview_lines` is `1 | 2`; all three fields are
 * REQUIRED: a missing or wrong-typed field is malformed and yields
 * null — the caller drops it silently, keeping the last-known
 * values (the hub skips the frame when its settings are unreadable,
 * so a missing frame must never reset the desktop to defaults).
 * Never a throw — a bad frame must not kill the engine.
 */
export function parseDisplaySettings(
  payload: Record<string, unknown>,
): DisplaySettings | null {
  const showAvatars = payload["show_avatars"];
  const showCategories = payload["show_categories"];
  const previewLines = payload["preview_lines"];
  // Optional for hubs that predate the toggle: absent = the
  // preserving-current-behaviour default (address book wins).
  const useAddressBookPhotos = payload["use_address_book_photos"];
  if (
    typeof showAvatars !== "boolean" ||
    typeof showCategories !== "boolean" ||
    (previewLines !== 1 && previewLines !== 2) ||
    (useAddressBookPhotos !== undefined &&
      typeof useAddressBookPhotos !== "boolean")
  ) {
    return null;
  }
  return {
    showAvatars,
    showCategories,
    previewLines,
    useAddressBookPhotos: useAddressBookPhotos ?? true,
  };
}

/** The three snapshot field names, as the `set_display_setting` write-back keys them. */
const DISPLAY_SETTING_KEYS: ReadonlySet<string> = new Set([
  "show_avatars",
  "show_categories",
  "preview_lines",
  "use_address_book_photos",
]);

/**
 * Round 74 — parse an `own_profile` frame payload: the phone's
 * own profile under its wire names (`display_name`,
 * `phone_number`, `avatar_base64`, `avatar_hash`,
 * `updated_at`). The name is a string or null, the number a
 * string or null, the avatar base64 a string or null, the hash a
 * 16-hex-char string or null, and `updated_at` a number — all
 * REQUIRED as fields (a missing or wrong-typed field is
 * malformed and yields null). The name is capped at 50 chars
 * and the avatar at 12,000 base64 chars (≈ 8 KB decoded) —
 * longer is malformed, never truncated (the hub only ever
 * sends a valid profile, so a longer value means a corrupt
 * frame). Never a throw.
 */
/**
 * Round 74 — the profile fields shared by an own profile and
 * a peer entry (`display_name`, `avatar_base64`, `avatar_hash`,
 * `updated_at`). The phone number belongs to the own profile
 * only: a peer entry never carries one (its `address` IS its
 * number — the phone's `PeerProfile` has no `phone_number`
 * field), so it must not be required here. A missing or
 * wrong-typed field, an over-long name/avatar, or a malformed
 * hash yields null. Never a throw.
 */
function parseSharedProfileFields(
  record: Record<string, unknown>,
): Omit<OwnProfile, "phoneNumber"> | null {
  const displayName = record["display_name"];
  const avatarBase64 = record["avatar_base64"];
  const avatarHash = record["avatar_hash"];
  const updatedAtMs = record["updated_at"];
  if (
    !(displayName === null || typeof displayName === "string") ||
    !(avatarBase64 === null || typeof avatarBase64 === "string") ||
    !(avatarHash === null || typeof avatarHash === "string") ||
    typeof updatedAtMs !== "number"
  ) {
    return null;
  }
  if (
    (displayName !== null && displayName.length > 50) ||
    (avatarBase64 !== null && avatarBase64.length > 12000) ||
    (avatarHash !== null && !/^[0-9a-f]{16}$/.test(avatarHash))
  ) {
    return null;
  }
  return {
    displayName,
    avatarBase64,
    avatarHash,
    updatedAtMs,
  };
}

export function parseOwnProfile(
  payload: Record<string, unknown>,
): OwnProfile | null {
  const phoneNumber = payload["phone_number"];
  if (!(phoneNumber === null || typeof phoneNumber === "string")) {
    return null;
  }
  const shared = parseSharedProfileFields(payload);
  if (shared === null) return null;
  return {
    ...shared,
    phoneNumber,
  };
}

/**
 * Round 74 — parse a `peer_profiles` frame payload: the list of
 * peer profiles under `profiles` — each entry the same wire
 * shape as `own_profile` plus the canonical `address`. An entry
 * that fails its own validation is dropped (not fatal — one bad
 * peer must not lose the rest); a missing or non-array
 * `profiles` field is malformed and yields null. Never a throw.
 */
export function parsePeerProfiles(
  payload: Record<string, unknown>,
): PeerProfile[] | null {
  const profiles = payload["profiles"];
  if (!Array.isArray(profiles)) return null;
  const out: PeerProfile[] = [];
  for (const entry of profiles) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const address = record["address"];
    if (typeof address !== "string" || address.length === 0) continue;
    // A peer entry carries no phone_number (its address IS
    // its number) — validate the shared fields only.
    const shared = parseSharedProfileFields(record);
    if (shared === null) continue;
    out.push({ address, ...shared });
  }
  return out;
}

/**
 * Round 73 follow-up — narrow a wire string to a
 * `DisplaySettingKey` (an `action_result` echo, or a caller
 * value). Anything else is not a setting the phone knows.
 */
export function isDisplaySettingKey(
  value: string,
): value is DisplaySettingKey {
  return DISPLAY_SETTING_KEYS.has(value);
}

/**
 * One phone-originated scheduled message, as carried by a
 * `scheduled_messages` snapshot (round 71, item 19 — the
 * phone → desktop scheduled listing): the phone's scheduled-message
 * row id (`messageId`), the conversation, the body, and the send
 * time. `title` is the conversation title when the phone sends it;
 * the app resolves it from its conversation list when absent.
 */
export interface PhoneScheduledEntry {
  messageId: string;
  conversationId: string;
  body: string;
  sendAt: number;
  title?: string;
}

/**
 * One phone-originated scheduled entry, validated: a missing/blank
 * row id or conversation id, a non-string body, or a non-finite,
 * non-positive send time is malformed; so is an entry whose `state`
 * is present and not `"pending"` (a fired or cancelled row must not
 * render). A `title` is carried only when a non-empty string. Null
 * when malformed — never a throw, so a bad frame can't kill the
 * engine. Shared by the snapshot parser below and the live
 * `scheduled_message_new` frame (round 72, item 1): the two carry
 * the same entry shape, one in an `entries` array, one flat.
 */
function parsePhoneScheduledEntry(
  entry: unknown,
): PhoneScheduledEntry | null {
  if (!isRecord(entry)) return null;
  const messageId = asString(entry["message_id"], "");
  const conversationId = asString(entry["conversation_id"], "");
  const body = entry["body"];
  const sendAt = entry["send_at"];
  if (messageId === "" || conversationId === "") return null;
  if (typeof body !== "string") return null;
  if (typeof sendAt !== "number" || !Number.isFinite(sendAt) || sendAt <= 0) {
    return null;
  }
  const state = entry["state"];
  if (state !== undefined && state !== "pending") return null;
  const title = entry["title"];
  return {
    messageId,
    conversationId,
    body,
    sendAt,
    ...(typeof title === "string" && title !== "" ? { title } : {}),
  };
}

/**
 * Parse a `scheduled_message_new` frame payload (round 72, item 1):
 * the phone created a schedule live, so the payload IS one entry —
 * the same shape as a snapshot entry, flat. Null when malformed
 * (the caller drops it silently); never a throw.
 */
export function parseScheduledMessageNew(
  payload: Record<string, unknown>,
): PhoneScheduledEntry | null {
  return parsePhoneScheduledEntry(payload);
}

/**
 * Parse a `scheduled_messages` frame payload (round 71, item 19):
 * the phone's full set of pending schedules, sent on (re)connect so
 * a linked device learns the schedules the phone itself created.
 * The phone is the source of truth — the snapshot replaces the
 * desktop's view of phone-originated schedules wholesale.
 *
 * The wire field is `entries` (an array of `{message_id,
 * conversation_id, body, send_at, state?, title?}` objects).
 * A payload carrying no `entries` array is not a snapshot at all
 * and yields null (the caller drops it silently, keeping the list
 * — a corrupt frame must not wipe good data); a valid but empty
 * snapshot yields an empty array, which the caller applies as "no
 * phone schedules". Duplicate row ids keep the last entry. Never a
 * throw — a bad frame must not kill the engine.
 */
export function parseScheduledMessagesSnapshot(
  payload: Record<string, unknown>,
): PhoneScheduledEntry[] | null {
  const raw = payload["entries"];
  if (!Array.isArray(raw)) return null;
  const found = new Map<string, PhoneScheduledEntry>();
  for (const entry of raw) {
    const parsed = parsePhoneScheduledEntry(entry);
    if (parsed === null) continue;
    found.set(parsed.messageId, parsed);
  }
  return [...found.values()];
}

/** One parsed `set_chat_background` frame (round 72 — background
 * sync): a discriminated union, so `kind` narrows the payload. */
export type SetChatBackgroundFrame =
  | {
      conversationId: string;
      kind: "image";
      /** Standard-base64 JPEG. */
      imageB64: string;
      /** Effective brightness 0–100 (null = absent). */
      brightness: number | null;
    }
  | {
      conversationId: string;
      kind: "color";
      /** `#RRGGBB`. */
      color: string;
    }
  | { conversationId: string; kind: "clear" };

/**
 * Parse a `set_chat_background` frame payload (round 72 —
 * background sync): the hub's background for one conversation —
 * a background set on another linked device, or one of the hub's
 * current backgrounds on (re)connect. Null when malformed (the
 * caller drops it silently — a corrupt frame must not wipe a good
 * background); never a throw. `brightness`, when present and
 * numeric, is clamped to 0–100; a non-numeric brightness reads as
 * absent (the image still applies).
 */
export function parseSetChatBackground(
  payload: Record<string, unknown>,
): SetChatBackgroundFrame | null {
  const conversationId = asString(payload["conversation_id"], "");
  if (conversationId === "") return null;
  const kind = asString(payload["kind"], "");
  if (kind === "image") {
    const imageB64 = asString(payload["image_b64"], "");
    if (imageB64 === "") return null;
    const rawBrightness = asNumberOrNull(payload["brightness"]);
    const brightness =
      rawBrightness === null
        ? null
        : Math.min(100, Math.max(0, Math.round(rawBrightness)));
    return { conversationId, kind: "image", imageB64, brightness };
  }
  if (kind === "color") {
    const color = parseAccentColor(asString(payload["color"], ""));
    if (color === null) return null;
    return { conversationId, kind: "color", color };
  }
  if (kind === "clear") {
    return { conversationId, kind: "clear" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Maps provider sync (round 57)
// ---------------------------------------------------------------------------

/** One side's maps-provider choice plus its write marker. */
export interface MapsProviderSyncState {
  provider: MapsProvider;
  updatedAt: number;
}

/** What a `maps_provider` frame resolves to. */
export type MapsProviderSyncDecision = "adopt" | "push" | "keep";

/**
 * Parse a `maps_provider` frame payload: the phone's choice plus
 * its write marker. The wire fields are `provider` (one of
 * "system" | "google" | "apple" | "osm") and `updated_at` (epoch
 * millis of the last write, 0 = never written). Unlike
 * `parseMapsProvider` — which defaults an unknown value to
 * "system" for stored settings — an unknown provider here is a
 * malformed frame: it parses to null and the frame is dropped, so
 * a future provider name can never silently become "system" on
 * this desktop. A missing or non-numeric marker is malformed the
 * same way. Never throws — a bad frame must not kill the engine.
 */
export function parseMapsProviderFrame(
  payload: Record<string, unknown>,
): MapsProviderSyncState | null {
  const provider = payload["provider"];
  if (
    provider !== "system" &&
    provider !== "google" &&
    provider !== "apple" &&
    provider !== "osm"
  ) {
    return null;
  }
  const updatedAt = payload["updated_at"];
  if (
    typeof updatedAt !== "number" ||
    !Number.isFinite(updatedAt) ||
    updatedAt < 0
  ) {
    return null;
  }
  return { provider, updatedAt };
}

/**
 * Resolve one `maps_provider` frame against the desktop's local
 * state — the last-write-wins rule (SYNC_PROTOCOL.md, "Maps
 * provider sync"):
 *
 * - the phone's marker is newer → "adopt": take the phone's
 *   value (this is also the first-sync case: the desktop has no
 *   marker yet, so any phone marker wins);
 * - the markers tie and the values differ → "adopt": the phone
 *   wins ties, so the two sides can never diverge permanently;
 * - the markers tie and the values agree → "keep": already
 *   converged, nothing to do;
 * - the desktop's marker is newer → "push": the desktop holds a
 *   write the phone has not seen yet (picked while offline, or
 *   sent but unacknowledged) — send it to the phone instead of
 *   adopting the older value, so no value is ever clobbered by a
 *   stale one.
 *
 * Clock skew note: the markers are wall-clock millis from two
 * devices, so a write stamped inside the skew window can lose to
 * an older write from the faster clock; the next write on either
 * side converges the value.
 */
export function resolveMapsProviderSync(
  local: MapsProviderSyncState,
  remote: MapsProviderSyncState,
): MapsProviderSyncDecision {
  if (remote.updatedAt > local.updatedAt) return "adopt";
  if (remote.updatedAt < local.updatedAt) return "push";
  return remote.provider === local.provider ? "keep" : "adopt";
}

/** The wire peer states (`e2e_safety_numbers`), lowercase. */
const E2E_PEER_STATES: ReadonlySet<string> = new Set([
  "encrypted",
  "probing",
  "unknown",
  "not_relay",
]);

/** The wire notice kinds (`e2e_notices`), lowercase. */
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

/**
 * Parse an `e2e_safety_numbers` frame payload: the phone's full set
 * of per-peer safety numbers. The wire field is `peers` (an array
 * of `{address, state, safety_number, verified}`). Rows without an
 * address are dropped; an unknown state reads as "unknown"; the
 * safety number is stored VERBATIM — the formatted string the phone
 * derived (12 groups of 5 digits) or null — the desktop never
 * derives or reformats it, so the desktop number is guaranteed to
 * match the phone's. Sorted by address, so the state is comparable
 * by value. Anything malformed yields an empty set — never a throw
 * (a bad frame must not kill the engine).
 */
export function parseE2eSafetyNumbers(
  payload: Record<string, unknown>,
): E2ePeer[] {
  const list = payload["peers"];
  if (!Array.isArray(list)) return [];
  const peers: E2ePeer[] = [];
  for (const value of list) {
    if (!isRecord(value)) continue;
    const address = asString(value.address, "");
    if (address === "") continue;
    const state = asString(value.state, "");
    peers.push({
      address,
      state: (E2E_PEER_STATES.has(state)
        ? state
        : "unknown") as E2ePeerState,
      safetyNumber: asStringOrNull(value.safety_number),
      verified: asBool(value.verified),
    });
  }
  peers.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  return peers;
}

/**
 * Parse an `e2e_notices` frame payload: the phone's full set of
 * in-thread E2E notices. The wire field is `notices` (an array of
 * `{id, conversation_id, kind, date}` — ids are decimal strings,
 * `date` is epoch millis and positions the notice in the thread;
 * round 49 adds an optional `subject`, the canonical address of
 * the member a group notice is about). Rows without an id, a
 * conversation, or a finite date are dropped; an unknown kind
 * reads as "activated" (mobile's fallback rule). A blank subject
 * reads as absent. Sorted by date, so the thread merge can assume
 * the order. Anything malformed yields an empty set — never a
 * throw.
 */
export function parseE2eNotices(
  payload: Record<string, unknown>,
): E2eNotice[] {
  const list = payload["notices"];
  if (!Array.isArray(list)) return [];
  const notices: E2eNotice[] = [];
  for (const value of list) {
    if (!isRecord(value)) continue;
    const id = asString(value.id, "");
    if (id === "") continue;
    const conversationId = asString(value.conversation_id, "");
    if (conversationId === "") continue;
    const date = value.date;
    if (typeof date !== "number" || !Number.isFinite(date)) continue;
    const kind = asString(value.kind, "");
    const notice: E2eNotice = {
      id,
      conversationId,
      kind: (E2E_NOTICE_KINDS.has(kind)
        ? kind
        : "activated") as E2eNoticeKind,
      date,
    };
    const subject = asString(value.subject, "");
    if (subject !== "") notice.subject = subject;
    notices.push(notice);
  }
  notices.sort((a, b) => a.date - b.date);
  return notices;
}

/** A wire category name, or null when the value isn't a known one. */
function asCategory(value: unknown): MessageCategory | null {
  return typeof value === "string" &&
    (CATEGORY_ORDER as string[]).includes(value)
    ? (value as MessageCategory)
    : null;
}

/** What the engine reports back to the app (App wires these to setState). */
export interface SyncEngineCallbacks {
  /** Phase / progress / error for the dialog + mode prompt. */
  onSyncUi: (state: SyncUiState) => void;
  /** The full conversation list, freshly read from the cache. */
  onConversations: (conversations: Conversation[]) => void;
  /** All cached threads, freshly read from the cache. */
  onMessages: (messagesById: Record<string, Message[]>) => void;
  /**
   * One thread's cached messages, freshly read after a fetch-on-open
   * walk finished (Fix D) — `messages_batch` frames otherwise never
   * notify the UI, so without this the fetched thread would sit
   * empty in React state until the next full refresh.
   */
  onThreadMessages: (conversationId: string, messages: Message[]) => void;
  /** One conversation row arrived (live push). */
  onConversationUpsert: (conversation: Conversation) => void;
  /** One conversation disappeared on the phone. */
  onConversationDeleted: (id: string) => void;
  // ---- New group ----
  /**
   * The phone created the group (or found the existing one with the
   * same members — same frame): the conversation is already upserted
   * and the list refreshed, so the app just opens it.
   */
  onConversationCreated: (conversationId: string) => void;
  /**
   * The phone refused a `create_conversation` request — the dialog
   * stays open and shows the phone's message. No conversation id,
   * no optimistic change to revert.
   */
  onConversationCreateFailed: (info: ConversationCreateFailureInfo) => void;
  // ---- Round 36: notes ----
  /** The full note list, freshly read from the cache. */
  onNotes: (notes: Note[]) => void;
  /** All cached note threads, freshly read from the cache. */
  onNoteMessages: (messagesById: Record<string, NoteMessage[]>) => void;
  /**
   * One note's cached entries, freshly read after a fetch-on-open
   * walk finished — `note_messages_batch` frames otherwise never
   * notify the UI, so without this the fetched note would sit
   * empty in React state until the next full refresh.
   */
  onNoteThreadMessages: (noteId: string, messages: NoteMessage[]) => void;
  /** One note row arrived (live push). */
  onNoteUpsert: (note: Note) => void;
  /** One note disappeared on the phone. */
  onNoteDeleted: (id: string) => void;
  /**
   * The phone created the note — the note is already upserted and
   * the list refreshed, so the app just opens it.
   */
  onNoteCreated: (noteId: string) => void;
  /**
   * The phone refused a `create_note` request — the dialog stays
   * open and shows the phone's message. No note id, no optimistic
   * change to revert.
   */
  onNoteCreateFailed: (info: NoteCreateFailureInfo) => void;
  /** One live note entry arrived. */
  onNoteMessageNew: (message: NoteMessage) => void;
  /** One note entry's text changed (an edit from the phone). */
  onNoteMessageUpdated: (noteId: string, message: NoteMessage) => void;
  /** One note entry was deleted on the phone. */
  onNoteMessageDeleted: (noteId: string, messageId: string) => void;
  /** A save just started: the optimistic row, to append to the thread. */
  onOptimisticNoteMessage: (message: NoteMessage) => void;
  /**
   * The optimistic row with `localId` is now the real entry (ack or
   * live push won the race): replace the row. A no-op when the row
   * is already gone (a `sync_complete` refresh dropped it first).
   */
  onNoteMessageReconciled: (localId: string, message: NoteMessage) => void;
  /** A save failed — mark the row failed (or drop it, see the code). */
  onNoteMessageFailed: (failure: NoteMessageFailureInfo) => void;
  /** The phone did not apply a note action — revert the optimistic change. */
  onNoteActionReverted: (info: NoteActionRevertInfo) => void;
  /**
   * A note attachment's bytes are cached (`localPath` set) — patch
   * the entry's attachment in React state. `localPath: null` clears
   * a stale path (the cached file was gone or the wrong size) so
   * the placeholder re-renders and the download starts.
   */
  onNoteAttachmentReady: (
    attachmentId: string,
    messageId: string,
    localPath: string | null,
  ) => void;
  /** One live message arrived. */
  onMessageNew: (message: Message) => void;
  /** One message's state changed (status / reaction / read / starred / E2E edit). */
  onMessageUpdated: (
    conversationId: string,
    messageId: string,
    patch: Partial<
      Pick<
        Message,
        | "status"
        | "readAt"
        | "reaction"
        | "reactionBy"
        | "reactionIsOwn"
        | "read"
        | "starred"
        | "body"
        | "edited"
        | "editedAt"
        | "editRevision"
        | "e2eMessageId"
      >
    >,
  ) => void;
  /**
   * One message was deleted on the hub (`message_deleted` — for me
   * or for everyone, from any of the user's devices or the peer).
   * The cache row + attachment files are already gone; the app
   * drops the row from thread/preview/search state.
   * `attachmentIds` names the media that went with it, so download
   * progress / sticker / lightbox state can clear too.
   */
  onMessageDeleted: (
    conversationId: string,
    messageId: string,
    attachmentIds: string[],
  ) => void;
  /** The phone marked a whole conversation read (`unread: 0`). */
  onConversationRead: (conversationId: string) => void;
  /**
   * Round 66 — the live typing snapshot changed (a `typing` frame
   * started/stopped a sender, or the expiry sweep dropped one).
   * Conversation id → sender addresses currently typing there, in
   * first-seen order; only conversations with a live typist appear.
   * Hub → desktop only — this callback is the display half. The
   * send half is round 70: `sendTyping` (below) + `TypingSender`
   * (`src/lib/typingSend.ts`). Optional: only the app shell reads it.
   */
  onTypingChanged?: (typing: TypingSendersByConversation) => void;
  /**
   * Round 69, item 3(b) — the live presence snapshot changed (a
   * `presence` frame refreshed a peer's last-seen time). Conversation
   * id → epoch-millis of the peer's last VIEWING signal, on this
   * desktop's clock; only conversations with a signal appear. Fed by
   * hub `presence` frames (the desktop also sends its own presence —
   * see `sendPresence`). Optional: only the app shell reads it.
   */
  onPresenceChanged?: (presence: PresenceByConversation) => void;
  /**
   * Round 72, item 3 — the live group-presence snapshot changed (a
   * `presence` frame refreshed a group member's last-seen time).
   * Group conversation id → member address → epoch-millis of that
   * member's last VIEWING signal, on this desktop's clock; only
   * members with a signal appear. Fed by hub `presence` frames (the
   * desktop also sends its own presence — see `sendPresence`).
   * Optional: only the app shell reads it.
   */
  onGroupPresenceChanged?: (
    presence: GroupPresenceByConversation,
  ) => void;
  // ---- Slice 3: send + write-back ----
  /** A send just started: the optimistic row, to append to the thread. */
  onOptimisticMessage: (message: Message) => void;
  /**
   * The optimistic row with `localId` is now the real message (ack or
   * live push won the race): replace the row. A no-op when the row is
   * already gone (a `sync_complete` refresh dropped it first).
   */
  onSendReconciled: (localId: string, message: Message) => void;
  /** A send failed — mark the row failed (or drop it, see the code). */
  onSendFailed: (failure: SendFailureInfo) => void;
  /** The phone did not apply an action — revert the optimistic change. */
  onActionReverted: (info: ActionRevertInfo) => void;
  /**
   * The phone's full set of muted categories (`category_mutes` frame,
   * sent on connect and on every change). The phone is the source of
   * truth — this replaces the desktop's list outright, and the
   * localStorage copy is only the pre-sync cache.
   */
  onCategoryMutes: (muted: MessageCategory[]) => void;
  /**
   * Round 67 item 14 — the phone's full custom-category state
   * (`custom_categories` frame, sent on connect and on every
   * change). The phone is the source of truth — this replaces the
   * desktop's state outright, and an empty state clears the tabs.
   * Optional: only the app shell reads it.
   */
  onCustomCategories?: (state: CustomCategoriesSyncState) => void;
  /**
   * The phone's maps-provider choice plus its write marker
   * (`maps_provider` frame, sent on connect and on every change).
   * Last-write-wins, not phone-wins-always: the app resolves the
   * frame against its local state with `resolveMapsProviderSync`
   * (adopt / push its own newer value back / keep) — the frame
   * never replaces the desktop's choice outright.
   */
  onMapsProvider: (state: MapsProviderSyncState) => void;
  // ---- Round 42: E2E safety numbers + in-thread notices ----
  /**
   * The phone's full set of per-peer safety numbers
   * (`e2e_safety_numbers` frame, sent after `sync_complete` and on
   * every change). The phone is the source of truth — this replaces
   * the desktop's set outright. The safety numbers are the
   * phone's formatted strings, verbatim.
   */
  onE2eSafetyNumbers: (peers: E2ePeer[]) => void;
  /**
   * The phone's full set of in-thread E2E notices (`e2e_notices`
   * frame, sent after `sync_complete` and on every change). The
   * phone is the source of truth — this replaces the desktop's set
   * outright.
   */
  onE2eNotices: (notices: E2eNotice[]) => void;
  /**
   * The phone answered a `retry_e2e_probe` (`action_result`, ok or
   * refused). Fires IN ADDITION to `onActionReverted` for a
   * refusal — the two serve different readers: the revert drives
   * the failure dialog, this one clears the box's RETRYING state
   * and surfaces `budgetExhausted` (an ok:true answer that spent
   * the peer's last probe-budget slot) as its own notice. Optional:
   * only the app shell reads it.
   */
  onE2eProbeResult?: (info: E2eProbeResultInfo) => void;
  /**
   * GAP 12-desktop — the phone's Encryption-settings snapshot
   * changed (`encryption_settings` frame, sent after every sync
   * and on any toggle change). The phone is the source of truth —
   * this replaces the desktop's values outright. Optional: only
   * the app shell reads it.
   */
  onEncryptionSettingsChanged?: (settings: EncryptionSettings) => void;
  /**
   * Round 73 follow-up — the phone's Display-settings snapshot
   * changed (`display_settings` frame, sent after every sync and
   * on any display change). The phone is the source of truth —
   * this replaces the desktop's values outright. Optional: only
   * the app shell reads it.
   */
  onDisplaySettingsChanged?: (settings: DisplaySettings) => void;
  /**
   * Vault PIN gate — the phone's vault PIN state (`vault_pin`
   * frame: `vault_pin_enabled` + `vault_pin_verifier`, a salted
   * PBKDF2-HMAC-SHA512 verifier, never the raw PIN; sent after
   * every snapshot and live on change/disable). The phone is the
   * sole source, no write-back — this replaces the desktop's copy
   * outright. Optional: only the app shell reads it.
   */
  onVaultPinSettingsChanged?: (settings: VaultPinSettings) => void;
  /**
   * Round 74 — the phone's OWN profile changed (`own_profile`
   * frame, sent after every sync and on any profile change).
   * The phone is the source of truth — this replaces the
   * desktop's profile outright. Optional: only the app shell
   * reads it.
   */
  onOwnProfileChanged?: (profile: OwnProfile) => void;
  /**
   * Round 74 — the peer profiles changed (`peer_profiles`
   * frame, sent after every sync and on any peer profile
   * change). The phone is the source of truth — this replaces
   * the desktop's peer profiles outright (a genuinely empty
   * list clears them). Optional: only the app shell reads it.
   */
  onPeerProfilesChanged?: (profiles: PeerProfile[]) => void;
  // ---- Phase 2: scheduled messages ----
  /**
   * The phone stored a schedule (`message_scheduled`): the local
   * Scheduled-view record for `key` gains the phone's
   * scheduled-message row id (`messageId`, kept for display/debug —
   * the cancel frame keys by the client key, not the row id).
   */
  onScheduleConfirmed: (key: string, messageId: string) => void;
  /** A schedule failed — drop its local record and tell the user. */
  onScheduleFailed: (key: string, code: string, message: string) => void;
  /** A scheduled message fired — clear its local record (the message
   * itself arrives via `onMessageNew` and lives in the thread). */
  onScheduleFired: (key: string) => void;
  /**
   * The phone cancelled a schedule (`schedule_cancelled`) — clear its
   * local record. The ack is idempotent, so this also fires for a
   * cancel of a schedule the phone never held.
   */
  onScheduleCancelled: (key: string) => void;
  /**
   * The phone failed a cancel (`message_failed` answering
   * `cancel_scheduled`) — tell the user and KEEP the local record:
   * the phone still holds the schedule, so the entry must stay until
   * it fires or a later cancel succeeds.
   */
  onScheduleCancelFailed: (
    key: string,
    code: string,
    message: string,
  ) => void;
  // ---- Round 71, item 19: phone-originated scheduled messages ----
  /**
   * The phone's full set of pending schedules (`scheduled_messages`
   * snapshot): the desktop replaces its view of phone-originated
   * schedules wholesale with these entries. Optional: only the app
   * shell reads it.
   */
  onPhoneSchedules?: (entries: PhoneScheduledEntry[]) => void;
  /**
   * The phone created a schedule live (`scheduled_message_new`,
   * round 72, item 1): one new phone-originated schedule. The app
   * merges it into its phone-originated view (upsert by phone row
   * id) — the snapshot stays the reconciler. Optional: only the app
   * shell reads it.
   */
  onPhoneScheduleNew?: (entry: PhoneScheduledEntry) => void;
  /**
   * The phone cancelled a phone-originated schedule
   * (`schedule_cancelled` carrying `message_id`): the desktop drops
   * its local record for that row id. Fires for a cancel this
   * desktop requested and for one another device requested — either
   * way the schedule is gone. Optional: only the app shell reads it.
   */
  onPhoneScheduleCancelled?: (messageId: string) => void;
  // ---- Round 72: background sync ----
  /**
   * The hub set a conversation's background (`set_chat_background`
   * frame — another linked device picked it, or the hub's own
   * current backgrounds on (re)connect): the engine already stored
   * it (file + localStorage), so the app just re-reads the
   * background store and re-renders the thread. Optional: only the
   * app shell reads it.
   */
  onChatBackgroundChanged?: (conversationId: string) => void;
  /**
   * The phone failed a cancel of a phone-originated schedule
   * (`message_failed` answering `cancel_scheduled_by_id`) — tell the
   * user and KEEP the local record: the phone still holds the
   * schedule, so the entry must stay until it fires or a later cancel
   * succeeds. Optional: only the app shell reads it.
   */
  onPhoneScheduleCancelFailed?: (
    messageId: string,
    code: string,
    message: string,
  ) => void;
  // ---- Slice 4: attachments ----
  /**
   * An attachment's bytes are cached (`localPath` set) — patch the
   * message's attachment in React state. `localPath: null` clears a
   * stale path (the cached file was gone or the wrong size) so the
   * placeholder re-renders and the download starts.
   */
  onAttachmentReady: (
    attachmentId: string,
    messageId: string,
    localPath: string | null,
  ) => void;
  /** Download progress (received bytes vs the metadata total). */
  onAttachmentProgress: (
    attachmentId: string,
    receivedBytes: number,
    totalBytes: number,
  ) => void;
  /** A download failed for good — the placeholder shows tap-to-retry. */
  onAttachmentFailed: (attachmentId: string, messageId: string) => void;
  /**
   * A verified transfer of zero bytes: the phone's file is genuinely
   * empty — the placeholder shows the empty state, not a retry.
   */
  onAttachmentEmpty: (attachmentId: string, messageId: string) => void;
  // ---- Slice 5: contacts ----
  /**
   * The contact directory changed (snapshot, live delta, avatar
   * ready, hub change, re-sync) — re-render the name/avatar surfaces.
   * The directory itself lives in the engine; App reads it through
   * `resolveContactName` / `avatarFor` on each render.
   */
  onContactsChanged: () => void;
  /**
   * The phone refused a `set_contact_photo` (or the frame never
   * left): the detail pane shows the reason under the name. The
   * local choice STAYS applied — the failure only explains why the
   * phone doesn't have the photo yet.
   */
  onContactPhotoFailed: (info: ContactPhotoFailureInfo) => void;
  /**
   * The phone saved a `set_contact_photo`: clear any earlier failure
   * shown for that address. Nothing else to do — the phone's photo
   * sync brings the same image back, and the local choice and the
   * synced photo are the same bytes.
   */
  onContactPhotoSaved: (address: string) => void;
  // ---- Live audio calling ----
  /**
   * An incoming call just started (`incoming_call` frame): the popup
   * is already on screen (the store transitioned to `incoming`) and
   * this is the app's hook for the OS notification. Fires exactly
   * once per call — a repeat frame for the same call, or a call
   * arriving while one is live, never reaches here (the store drops
   * both; see `onIncomingCall`).
   */
  onIncomingCall: (party: CallParty) => void;
  /**
   * A dial never got through: the phone refused it (`dial_result`
   * with `ok: false`), or both dial paths failed (the Wi-Fi send
   * and the HFP fallback). The outgoing popup is already gone by
   * the time this fires — the app just tells the user.
   */
  onCallDialFailed: (info: CallDialFailureInfo) => void;
}

// ---------------------------------------------------------------------------
// Wire parsing (defensive: a malformed row is skipped, never fatal)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asBool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/** Compare decimal-string ids numerically (BigInt: phone ids are 64-bit). */
function compareIds(a: string, b: string): number {
  try {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  } catch {
    return a < b ? -1 : a > b ? 1 : 0;
  }
}

function maxId(a: string, b: string): string {
  return compareIds(a, b) >= 0 ? a : b;
}

/**
 * UUID v4 for client message ids (§3): `crypto.randomUUID` when the
 * webview offers it, else a `getRandomValues` fallback (same version +
 * variant bits). No dependency — a UUID is 16 random bytes.
 */
function uuidV4(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}` +
    `-${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

const WRITE_BACK_ACTIONS: ReadonlySet<string> = new Set([
  "mark_read",
  "mark_all_read",
  "set_pin",
  "set_archived",
  "set_muted",
  "set_blocked",
  "set_reaction",
  "set_pinned_message",
  "edit_message",
  "delete_message",
  "set_category_muted",
  "set_maps_provider",
  // Round 62: the per-chat accent write — a `conversation_id`
  // write-back like `set_pin`, reverted through `onActionResult`.
  "set_chat_color",
  // Round 42: the E2E actions — they branch before the
  // `conversation_id` guard in `onActionResult` (they carry an
  // address, not a conversation), but they are write-backs all the
  // same, so the set mirrors the `WriteBackAction` type.
  "set_e2e_verified",
  "retry_e2e_probe",
  // Round 73 follow-up: the Display-settings write — it branches
  // before the `conversation_id` guard in `onActionResult` (it
  // carries a setting, not a conversation), like
  // `set_encryption_setting`, so the set mirrors the
  // `WriteBackAction` type.
  "set_display_setting",
]);

function isWriteBackAction(value: string): value is WriteBackAction {
  return WRITE_BACK_ACTIONS.has(value);
}

/** Wire status → desktop status (§3.3). */
const STATUS_MAP: Record<string, MessageStatus> = {
  pending: "sending",
  sent: "sent",
  delivered: "delivered",
  // Round 69, item 3(a) — the phone may report an outgoing message
  // as `read` once a receipt lands (older hubs send `read_at`
  // instead — see `mapStatus`); either way the bubble shows Read.
  read: "read",
  received: "sent",
  failed: "failed",
  scheduled: "sent",
};

function mapStatus(
  wire: string,
  incoming: boolean,
  read: boolean,
  readAtMs: number | null = null,
): MessageStatus {
  const status = STATUS_MAP[wire] ?? "sent";
  // An outgoing message the peer read shows as read — the `read_at`
  // the phone stamps on first receipt (mobile round 68) wins over
  // any earlier `sent` / `delivered` wire status.
  if (!incoming && readAtMs !== null) return "read";
  // An incoming message the phone already marked read shows as read,
  // like the messages the app rendered before sync.
  return incoming && read && status === "sent" ? "read" : status;
}

function mapWireAttachment(
  value: Record<string, unknown>,
  messageId: string,
): SyncAttachment | null {
  const id = asString(value.id, "");
  if (id === "") return null;
  return {
    id,
    messageId,
    mimeType: asString(value.mime_type, "application/octet-stream"),
    fileName: asStringOrNull(value.file_name),
    sizeBytes: asNumber(value.size_bytes, 0),
    width: asNumberOrNull(value.width),
    height: asNumberOrNull(value.height),
    durationMs: asNumberOrNull(value.duration_ms),
    thumbBase64: validThumbBase64(value.thumb_base64),
    // Metadata only in Slice 2 — no bytes yet.
    localPath: null,
  };
}

/**
 * Wire conversation → desktop conversation. Exported for the node
 * tests (`tests/e2eFlags.test.ts`) — the mapping is pure, and the
 * flags are load-bearing (a dropped `encrypted` loses the lock
 * badge and the "Relay message" placeholder).
 */
export function mapWireConversation(
  value: Record<string, unknown>,
  directory: ContactDirectory,
): Conversation | null {
  const id = asString(value.id, "");
  if (id === "") return null;
  const addresses = asStringArray(value.addresses);
  const displayName = asStringOrNull(value.display_name);
  const customName = asStringOrNull(value.custom_name);
  const isGroup = addresses.length > 1;
  const title =
    asString(value.title, "") ||
    customName ||
    displayName ||
    addresses.join(", ") ||
    "Unknown";
  return {
    id,
    title,
    isGroup,
    participants: addresses,
    ...(isGroup || addresses.length !== 1
      ? {}
      : { phoneNumber: addresses[0] }),
    // Derived, never stored: true when EVERY address resolves to a
    // known contact. This closes the Slice 3 cold-pitch loop —
    // `classifyConversation` reads it, and `false` now means
    // "checked, not a contact" instead of "unknown". The phone's
    // title above stays authoritative for display — the desktop never
    // recomputes 1:1 titles from contacts.
    isContact: directory.isContact(addresses),
    lastMessage: asString(value.last_message_preview, ""),
    lastMessageAt: asNumber(value.last_message_at, 0),
    unread: asNumber(value.unread, 0),
    threadId: asNumberOrNull(value.thread_id),
    addresses,
    displayName,
    customName,
    pinned: asBool(value.pinned),
    archived: asBool(value.archived),
    muted: asBool(value.muted),
    blocked: asBool(value.blocked),
    messageCount: asNumber(value.message_count, 0),
    pinnedMessageId: asStringOrNull(value.pinned_message_id),
    pinnedMessageAt: asNumberOrNull(value.pinned_message_at),
    // E2E (§9.1): omitted by older hubs — `asBool` defaults to false.
    encrypted: asBool(value.encrypted),
    // Round 62 — the phone's per-chat accent, as its stored accent
    // value (a solid `#RRGGBB` or a `gradient:<id>`). The phone
    // sends a gradient as `chat_gradient` (the bare preset id, with
    // `chat_color` null — the two are mutually exclusive, like the
    // phone's snapshot) and a solid as `chat_color`; a present
    // gradient id wins over the solid. Absent on the wire stays
    // `undefined` — App leaves the local override alone then, so a
    // desktop-only color survives syncs with an older hub that never
    // sends the fields. A present-but-invalid value normalizes to
    // null, so a corrupt wire value clears the override instead of
    // breaking the theme (same fail-soft rule as `chatColors.ts` —
    // and the phone's own rule: an unknown gradient id parses to
    // "no gradient", never a dropped conversation).
    chatColor: (() => {
      const gradientId = asStringOrNull(value.chat_gradient);
      if (gradientId !== null && gradientId !== "") {
        const parsed = parseAccentValue(
          `${GRADIENT_VALUE_PREFIX}${gradientId}`,
        );
        return parsed === null ? null : accentValueString(parsed);
      }
      return "chat_color" in value
        ? (() => {
            const parsed = parseAccentValue(asStringOrNull(value.chat_color));
            return parsed === null ? null : accentValueString(parsed);
          })()
        : undefined;
    })(),
  };
}

/**
 * Wire message → desktop message. Exported for the node tests (see
 * `mapWireConversation`) — a dropped `decrypt_failed` would render
 * an empty bubble instead of the placeholder row.
 */
export function mapWireMessage(
  value: Record<string, unknown>,
  isGroup: boolean,
  directory: ContactDirectory,
): Message | null {
  const id = asString(value.id, "");
  const conversationId = asString(value.conversation_id, "");
  if (id === "" || conversationId === "") return null;
  const incoming = asString(value.direction, "incoming") !== "outgoing";
  const address = asString(value.address, "");
  const read = asBool(value.read);
  // Round 69, item 3(a) — the peer's first-read time (epoch ms),
  // stamped by the phone on first receipt (mobile round 68) and
  // absent on older hubs (null = never read, or unknown).
  const readAt = asNumberOrNull(value.read_at);
  const attachmentsRaw = Array.isArray(value.attachments)
    ? value.attachments
    : [];
  const syncAttachments = attachmentsRaw
    .filter(isRecord)
    .map((a) => mapWireAttachment(a, id))
    .filter((a): a is SyncAttachment => a !== null);
  return {
    id,
    conversationId,
    body: asString(value.body, ""),
    isOutgoing: !incoming,
    timestamp: asNumber(value.date, 0),
    status: mapStatus(asString(value.status, "received"), incoming, read, readAt),
    ...(readAt !== null ? { readAt } : {}),
    // Group senders resolve to contact names at MAP time (the resolved
    // name is what gets stored in `relay.db` and React state, so a
    // message rendered from cache already carries its name); an
    // unknown sender keeps the FORMATTED address (the phone's NANP
    // format — a raw "+1267…" under a bubble is the unformatted
    // number showing). 1:1 senders get no name line (the thread
    // header already says who it is). A rename does not rewrite
    // already-stored sender names until those messages re-sync —
    // the participants lists resolve at render time instead, so
    // they pick a rename up immediately.
    ...(incoming && isGroup && address !== ""
      ? {
          senderName:
            directory.lookup(address)?.displayName ??
            formatPhoneNumberForDisplay(address),
        }
      : {}),
    address,
    type: asString(value.type, "sms") === "mms" ? "mms" : "sms",
    ...(asNumberOrNull(value.date_sent) !== null
      ? { dateSent: asNumber(value.date_sent, 0) }
      : {}),
    read,
    starred: asBool(value.starred),
    errorCode: asNumberOrNull(value.error_code),
    replyToMessageId: asStringOrNull(value.reply_to_message_id),
    // E2E (§9.1): omitted by older hubs — `asBool` defaults to false.
    encrypted: asBool(value.encrypted),
    decryptFailed: asBool(value.decrypt_failed),
    // E2E edit/delete: omitted by older hubs / plain messages.
    ...(asString(value.e2e_message_id, "") !== ""
      ? { e2eMessageId: asString(value.e2e_message_id, "") }
      : {}),
    ...(asNumberOrNull(value.edited_at) !== null
      ? { editedAt: asNumberOrNull(value.edited_at), edited: true }
      : {}),
    ...(asNumberOrNull(value.edit_revision) !== null
      ? { editRevision: asNumberOrNull(value.edit_revision) }
      : {}),
    // Slice 3 §2.3: present only on messages this desktop sent — the
    // key that reconciles a live push with its optimistic row.
    ...(asString(value.client_message_id, "") !== ""
      ? { clientMessageId: asString(value.client_message_id, "") }
      : {}),
    ...(asString(value.reaction, "") !== ""
      ? { reaction: asString(value.reaction, "") }
      : {}),
    // Round 54 — the reaction's author, synced from the phone.
    // Absent on older hubs: no `reactionBy` key (unknown owner)
    // and `reactionIsOwn` false (not-mine — the safe default).
    ...(asString(value.reaction_by, "") !== ""
      ? { reactionBy: asString(value.reaction_by, "") }
      : {}),
    reactionIsOwn: asBool(value.reaction_is_own),
    ...(syncAttachments.length > 0 ? { syncAttachments } : {}),
  };
}

// ---------------------------------------------------------------------------
// Round 36: notes — wire mappers (mirror mapWireConversation /
// mapWireMessage; the wire shapes are §4.1 of the notes design)
// ---------------------------------------------------------------------------

function mapWireNoteAttachment(
  value: Record<string, unknown>,
  messageId: string,
): SyncAttachment | null {
  const attachment = mapWireAttachment(value, messageId);
  if (attachment === null) return null;
  // A note attachment: its cached bytes are the AES-256-GCM envelope
  // (§3.3), and its id lives in the note-attachment id space.
  return { ...attachment, isNote: true, thumbBase64: null };
}

/** One NOTE payload (§4.1): the hub's note row, stringified ids. */
function mapWireNote(value: Record<string, unknown>): Note | null {
  const id = asString(value.id, "");
  if (id === "") return null;
  // Category / Vault placement (wire `in_vault` / `category` /
  // `custom_category_id` — see notePlacement.ts). Absent fields
  // stay undefined so a stored placement is never clobbered.
  const placement = parseNotePlacement(value);
  return {
    id,
    title: asString(value.title, ""),
    createdAt: asNumber(value.created_at, 0),
    updatedAt: asNumber(value.updated_at, 0),
    lastMessageAt: asNumberOrNull(value.last_message_at),
    lastMessagePreview: asStringOrNull(value.last_message_preview),
    pinned: asBool(value.pinned),
    archived: asBool(value.archived),
    messageCount: asNumber(value.message_count, 0),
    bubbleColorArgb: asNumberOrNull(value.bubble_color_argb),
    ...(placement !== null
      ? {
          categoryKeys: placement.categoryKeys,
          inVault: placement.inVault,
        }
      : {}),
  };
}

/** One NOTE MESSAGE payload (§4.1): the hub's note-message row. */
function mapWireNoteMessage(value: Record<string, unknown>): NoteMessage | null {
  const id = asString(value.id, "");
  const noteId = asString(value.note_id, "");
  if (id === "" || noteId === "") return null;
  const attachmentsRaw = Array.isArray(value.attachments)
    ? value.attachments
    : [];
  const syncAttachments = attachmentsRaw
    .filter(isRecord)
    .map((a) => mapWireNoteAttachment(a, id))
    .filter((a): a is SyncAttachment => a !== null);
  return {
    id,
    noteId,
    body: asString(value.body, ""),
    timestamp: asNumber(value.date, 0),
    // The phone omits `edited` when false — the flag is present
    // only on entries edited after they were saved.
    ...(asBool(value.edited) ? { edited: true } : {}),
    // Present only on entries this desktop saved — the key that
    // reconciles a live push with its optimistic row.
    ...(asString(value.client_message_id, "") !== ""
      ? { clientMessageId: asString(value.client_message_id, "") }
      : {}),
    // Round 71, item 18 — the quoted entry's id, when this entry
    // is a reply. The snapshot (`replyTo`) is resolved by
    // `resolveNoteQuotes` after mapping; the id is what the cache
    // keeps (like `Message.replyToMessageId`).
    ...(asString(value.reply_to_message_id, "") !== ""
      ? { replyToMessageId: asString(value.reply_to_message_id, "") }
      : {}),
    ...(syncAttachments.length > 0 ? { syncAttachments } : {}),
  };
}

/** One CONTACT payload (§3.3): a name + its normalized numbers. */
interface WireContact {
  displayName: string;
  phones: string[];
  hasPhoto: boolean;
  photoUpdatedAt: number | null;
}

/**
 * Parse a CONTACT payload. Blank names are dropped (a contact with no
 * name is not useful to display — the phone's glue drops them too),
 * as are contacts with no usable numbers. Phones are normalized
 * defensively — the wire contract says normalized, and normalizing an
 * already-normalized number is a no-op. `photo_updated_at` is kept
 * only when `has_photo` is true.
 */
function mapWireContact(value: Record<string, unknown>): WireContact | null {
  const displayName = asString(value.display_name, "").trim();
  if (displayName === "") return null;
  const phones = asStringArray(value.phones)
    .map((phone) => normalizePhone(phone))
    .filter((phone) => phone !== "");
  if (phones.length === 0) return null;
  const hasPhoto = asBool(value.has_photo);
  return {
    displayName,
    phones,
    hasPhoto,
    photoUpdatedAt: hasPhoto ? asNumberOrNull(value.photo_updated_at) : null,
  };
}

/** Fan a CONTACT out to one directory/DB row per number. */
function contactToRows(contact: WireContact): ContactRow[] {
  return contact.phones.map((number) => ({
    number,
    displayName: contact.displayName,
    hasPhoto: contact.hasPhoto,
    photoUpdatedAt: contact.photoUpdatedAt,
    // The wire carries no avatar path — the directory keeps the
    // stored path when the photo version is unchanged.
    avatarLocalPath: null,
  }));
}

// ---------------------------------------------------------------------------
// Slice 4: media sends
// ---------------------------------------------------------------------------

/** One staged item, prepared for upload (budget-checked, bytes in hand). */
interface PreparedStaged {
  /**
   * Upload index: the item's position in the send (0-based, stickers
   * included — the phone keys staging by it). -1 for stickers, which
   * have no upload.
   */
  uploadIndex: number;
  /** Bytes to upload — null for stickers (the phone renders them). */
  bytes: Uint8Array | null;
  sizeBytes: number;
  mimeType: string;
  fileName: string | null;
  width: number;
  height: number;
  /** Blob URL (photos) or remote URL (GIFs) for the optimistic row. */
  previewUrl?: string;
  previewKind: "photo" | "gif" | "sticker" | "file";
  previewTitle?: string;
  /** Round B — the pack file behind a pack sticker's optimistic row. */
  previewPackSticker?: { packId: string; file: string };
}

/** A media send awaiting its ack: the wire array + the prepared bytes. */
interface PendingMediaSend {
  conversationId: string;
  body: string;
  replyToMessageId?: string;
  wire: SendAttachmentWire[];
  items: PreparedStaged[];
}

/** The result of `sendMedia`: a refusal is a composer note, not a row. */
export type SendMediaResult = { ok: true } | { ok: false; message: string };

/** The optimistic row's attachment for a prepared staged item. */
function optimisticAttachment(item: PreparedStaged): MessageAttachment {
  switch (item.previewKind) {
    case "photo":
      return {
        kind: "photo",
        url: item.previewUrl ?? "",
        width: item.width,
        height: item.height,
        title: item.previewTitle,
      };
    case "gif":
      return {
        kind: "gif",
        url: item.previewUrl ?? "",
        width: item.width,
        height: item.height,
        title: item.previewTitle,
      };
    case "sticker":
      return {
        kind: "sticker",
        url: item.previewPackSticker
          ? ""
          : stickerSvgUrl(item.previewTitle ?? ""),
        width: 1,
        height: 1,
        title: item.previewTitle,
        ...(item.previewPackSticker
          ? { packSticker: item.previewPackSticker }
          : {}),
      };
    case "file":
      return {
        kind: "file",
        url: "",
        width: 0,
        height: 0,
        title: item.previewTitle,
      };
  }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

const GAP_FILL_LIMIT = 200;

/**
 * A group create that gets no answer in 20 s fails the dialog instead
 * of hanging forever (the phone answers in well under a second when
 * the round-trip works — a missing answer means the reply was lost,
 * not that the phone is slow).
 */
const CREATE_TIMEOUT_MS = 20_000;

/**
 * Round 50 — repair re-walk: how long a live `conversation_updated`
 * that reports more messages than the cache holds waits before the
 * engine re-checks the counts. An ordinary new message bumps the
 * wire count BEFORE its `message_new` lands (the phone sends the
 * update first), so an immediate re-walk would re-fetch the whole
 * thread on every incoming message — the delay lets the live push
 * close the gap, and only a gap that survives it re-walks.
 * Exported for the node tests (`tests/syncRepairRewalk.test.ts`).
 */
export const REPAIR_RECHECK_DELAY_MS = 4000;

/**
 * Note-attachment refresh: how long after a live note entry lands
 * the engine re-pulls the note's newest page, and how long after
 * that first re-pull it pulls once more. The phone inserts a note
 * entry and its attachments in separate steps (entry first, then
 * one encrypted file + row per attachment — every origin: the
 * phone's own save, a linked tablet's, and this desktop's
 * `save_note_message` all go through that order), and its live
 * push fires off the entry insert, so `note_message_new` can
 * carry no attachments — or only the first of several — for an
 * entry whose files are still being written. Nothing re-pushes
 * the entry when the attachments land (the note row's preview
 * change does not re-send entries, and a captioned entry changes
 * no preview at all), and the desktop cursor has already advanced
 * past the entry, so no delta or gap-fill ever carries it again:
 * without this re-pull a mobile-added .vcf (or photo, voice clip,
 * any file) shows as an empty bubble with a timestamp and never
 * reaches the Files tab. The first delay lets the attachment
 * writes land; the second covers a large file (or several) still
 * encrypting at the first pull. Exported for the node tests.
 */
export const NOTE_ATTACHMENT_REFRESH_DELAY_MS = 2000;
export const NOTE_ATTACHMENT_REFRESH_RETRY_DELAY_MS = 8000;

/**
 * Fill in reply quotes for a batch of messages: the quoted message
 * usually sits in the same batch (checked first, free); otherwise it
 * is looked up in the cache. A missing original gets a placeholder,
 * never a crash. The snapshot lives on the in-memory message only —
 * the cache keeps just the id (`replyToMessageId`), so a restart
 * re-resolves quotes on the next load.
 *
 * The contact-name lookup is a parameter (not the engine's directory)
 * so callers outside the engine — App's backup-restore reload, which
 * loads from the cache directly — can use it with the engine's live
 * resolver. The engine's own `resolveQuotes` delegates here.
 *
 * Round 72 — the quoted sender's display name: 1:1 incoming
 * messages carry no `senderName` at map time (the thread header
 * already says who it is), so a bare `senderName ??` number
 * fallback showed the NUMBER in the quote. Resolve through the
 * contact directory, then the 1:1 conversation title (the other
 * participant's name), before falling back to the number. Group
 * titles are group names, never sender names, so the title
 * fallback only applies to 1:1 conversations.
 */
export async function resolveMessageQuotes(
  batch: Message[],
  lookupContactName: (address: string) => string | null | undefined,
): Promise<void> {
  const byId = new Map(batch.map((m) => [m.id, m]));
  // Lazily-loaded 1:1 conversation titles, fetched once per batch
  // and only when a quote actually needs one.
  let oneToOneTitles: Map<string, string> | null = null;
  const getOneToOneTitle = async (
    conversationId: string,
  ): Promise<string | null> => {
    if (!oneToOneTitles) {
      oneToOneTitles = new Map(
        (await listConversations().catch(() => []))
          .filter((c) => !c.isGroup)
          .map((c) => [c.id, c.title]),
      );
    }
    return oneToOneTitles.get(conversationId) ?? null;
  };
  for (const message of batch) {
    const replyToId = message.replyToMessageId;
    if (!replyToId) continue;
    const quoted =
      byId.get(replyToId) ?? (await getMessageById(replyToId));
    if (quoted) {
      let sender: string;
      if (quoted.isOutgoing) {
        sender = "You";
      } else if (quoted.senderName) {
        sender = quoted.senderName;
      } else if (quoted.address !== undefined && quoted.address !== "") {
        sender =
          lookupContactName(quoted.address) ??
          (await getOneToOneTitle(quoted.conversationId)) ??
          formatPhoneNumberForDisplay(quoted.address);
      } else {
        sender = "";
      }
      message.replyTo = {
        sender,
        body:
          quoted.body.trim().length > 0
            ? quoted.body
            : quoted.syncAttachments?.length
              ? "Attachment"
              : "",
      };
    } else {
      message.replyTo = { sender: "", body: "Message unavailable" };
    }
  }
}

/**
 * Fill in note reply quotes (round 71, item 18): the mirror of
 * `resolveMessageQuotes` for note entries. The quoted entry usually
 * sits in the same batch (checked first, free); otherwise it is
 * looked up in the cache. Every note entry is the user's own, so the
 * sender is always "You". A missing original gets a placeholder,
 * never a crash. The snapshot lives on the in-memory entry only —
 * the cache keeps just the id (`replyToMessageId`), exactly like
 * messages, so a restart re-resolves quotes on the next load. The
 * engine's own `resolveNoteQuotes` delegates here.
 */
export async function resolveNoteMessageQuotes(
  batch: NoteMessage[],
): Promise<void> {
  const byId = new Map(batch.map((m) => [m.id, m]));
  for (const message of batch) {
    const replyToId = message.replyToMessageId;
    if (!replyToId) continue;
    const quoted =
      byId.get(replyToId) ??
      (await notesDb.getNoteMessageById(replyToId).catch(() => null));
    if (quoted) {
      message.replyTo = {
        sender: "You",
        body:
          quoted.body.trim().length > 0
            ? quoted.body
            : quoted.syncAttachments?.length
              ? "Attachment"
              : "",
      };
    } else {
      message.replyTo = { sender: "", body: "Message unavailable" };
    }
  }
}

export class SyncEngine {
  private readonly callbacks: SyncEngineCallbacks;
  private unlisten: (() => void) | null = null;
  private initPromise: Promise<boolean> | null = null;
  /** Serializes frame handling: frames process in arrival order. */
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  private hubId: string | null = null;
  private syncState: SyncState | null = null;
  private phase: SyncPhase = "idle";
  /**
   * True since the last `connected` status, false since the last
   * non-connected one. A same-hub reconnect resumes the delta only
   * on a false → true transition, so a duplicate `connected` event
   * while already connected never re-syncs.
   */
  private connected = false;
  private progress: SyncProgress | null = null;
  private error: SyncErrorInfo | null = null;
  /** Whether the hub app is the phone's default SMS app (`null` = unknown). */
  private isDefaultSms: boolean | null = null;

  // Slice 5 — the contact directory (in-memory Map over the
  // `contact_phones` table) + avatar display URLs. Debug logging must
  // never print contact names or numbers — counts only.
  private readonly directory = new ContactDirectory();
  /** False only after a `contacts_error` (see `SyncUiState`). */
  private contactsAvailable = true;
  private contactsError: SyncErrorInfo | null = null;
  /** Numbers seen in this run's contact snapshot (prune set). */
  private snapshotContactNumbers = new Set<string>();
  /** Stored number → display URL for its cached avatar photo. */
  private avatarUrls = new Map<string, string>();
  /**
   * Avatar URL resolutions in flight, by number — a second caller
   * awaits the SAME promise instead of starting (or skipping) a
   * second resolve (see `resolveAvatarUrl`).
   */
  private avatarUrlPending = new Map<string, Promise<void>>();
  /**
   * Avatar requests that arrived before the engine could serve them
   * (no hub yet, or the number not in the directory — the list rows
   * mount from the cache while still disconnected, so their
   * mount-time requests always land here). Flushed when the hub
   * (re)connects and when the contact snapshot completes, so a
   * request is never silently dropped for the whole session (round
   * 3: the list's avatars never loaded because nothing ever
   * re-asked). Bounded by the distinct addresses the UI asks for;
   * entries leave when they resolve, or at the snapshot-final flush
   * when the complete directory still can't resolve them (a later
   * live delta re-requests directly — see `onContactUpdated`).
   */
  private pendingAvatarRequests = new Set<string>();
  /**
   * Contact numbers with a `set_contact_photo` in flight (the phone
   * hasn't answered yet). The `action_result` carries the address,
   * so the reply attributes to exactly one entry — a refusal fails
   * that contact's pick, never another's. Cleared on disconnect
   * (the reply dies with the socket) and on hub change (a different
   * address book). The local choice is NOT undone when an entry
   * clears without an answer — it stays until the phone's photo
   * version moves (see `setLocalAvatar`).
   */
  private pendingContactPhotos = new Set<string>();

  // Current sync run.
  private runMode: SyncMode = "full";
  /**
   * True when this run resumed with a stored cursor (reconnect /
   * retry): the phone streams only the delta, so a stream batch's
   * `has_more: false` does NOT mean the conversation's history is
   * complete — the gap-fill walk after `sync_complete` is what
   * completes it. A fresh full sync (cursor "0") streams whole
   * threads, so `has_more: false` does complete the walk.
   */
  private runIsDelta = false;
  private imported = 0;
  private total = 0;
  private maxStoredId = "0";
  /** Conversation ids seen in this run's snapshot (prune set). */
  private snapshotIds = new Set<string>();
  private isGroupById = new Map<string, boolean>();
  /**
   * Round 73 — whether the conversation list has been loaded at all
   * (the launch `loadCache`, which fills `isGroupById` from the
   * local cache). A live `presence` frame for an id the engine has
   * never seen cannot be routed reliably — group vs 1:1 is unknowable
   * until the list names it — so `onPresence` drops such a frame
   * instead of misrouting a group member into the 1:1 map (the
   * snapshot on (re)connect and the 20 s heartbeat re-send heal a
   * dropped frame). Set in `loadCache`; cleared when the cache is
   * wiped / the hub goes away (the list is gone with it).
   */
  private conversationsLoaded = false;

  // Round 36: notes — the parallel cursor + snapshot set (note
  // messages live in their own id space, so they need their own
  // cursor, persisted as `note_last_message_id` in `sync_state`).
  private maxStoredNoteId = "0";
  /** Note ids seen in this run's snapshot (prune set). */
  private snapshotNoteIds = new Set<string>();
  /**
   * Raw ids of note attachments (the downloader + progress sets
   * namespace them as `note:<id>` — the note-attachment id space
   * can collide with MMS attachment ids, so the raw id alone is
   * ambiguous there). Populated when a note message carrying
   * attachments is mapped, so chunk frames route before any
   * download starts.
   */
  private noteAttachmentIds = new Set<string>();

  // Gap-fill (runs after sync_complete, silent background work).
  private gapFillQueue: string[] = [];
  private gapFillActive = false;
  // Round 50 — repair re-walk: pending delayed count re-checks, one
  // timer per conversation (see `scheduleRepairRecheck`). Cleared on
  // dispose and when the conversation is deleted.
  private repairRecheckTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  // Round 66 — live typing state: conversation id → sender address
  // → expiry timestamp (receipt time + TYPING_EXPIRY_MS). The hub
  // forwards each peer's typing state; a START adds/refreshes the
  // sender, a STOP removes it, and the sweep below drops senders
  // whose STOP was lost. Hub → desktop only.
  private typingByConversation = new Map<string, Map<string, number>>();
  /** The 1s expiry sweep, running only while any sender is live. */
  private typingSweepTimer: ReturnType<typeof setInterval> | null = null;
  // Round 69, item 3(b) — live presence state: conversation id →
  // epoch-millis of the peer's last VIEWING signal (receipt time on
  // this desktop's clock — the frame's `t` is informational only,
  // like typing's, never used for expiry). The last-seen timestamp
  // itself never expires — the header keeps showing "Last seen X
  // ago" from it until a newer signal arrives — so there is no
  // sweep: "Active now" flips off on the render side, from the
  // 45 s window in `src/lib/presence.ts`. Hub → desktop only.
  private presenceByConversation = new Map<string, number>();
  // Round 72, item 3 — live group-presence state: group conversation
  // id → member address → epoch-millis of that member's last VIEWING
  // signal (receipt time, like the 1:1 map). Round 73 — the phone's
  // presence snapshot carries per-member group entries too, so this
  // fills from the snapshot as well as live `presence` frames, and
  // it is persisted (see `src/lib/presenceLastSeen.ts`) so a group
  // header keeps its last-seen after a restart. It clears on a cache
  // wipe, like the 1:1 map. Entries age naturally (the header
  // re-resolves against now), so there is no sweep.
  private groupPresenceByConversation = new Map<string, Map<string, number>>();
  // Round 69, item 3(a) — the highest "read up to" watermark already
  // sent per conversation: a receipt only goes out when the watermark
  // is higher than the last one sent (mobile's
  // `readReceiptLastSentUpToMs`, per thread there — here per
  // conversation id, since the desktop has no ViewModel per thread).
  // Opening a thread with nothing new to report sends nothing.
  private readReceiptLastSentUpTo = new Map<string, number>();
  // Round 36: the note gap-fill queue — same shape, walked with
  // `note_messages_request` after the conversation queue drains.
  private noteGapFillQueue: string[] = [];
  private noteGapFillActive = false;

  // Fetch-on-open (Fix D): conversations with a walk in flight, and
  // ones already fetched this session. Two sets, not one: a
  // completed fetch must not look like an in-flight one to a later
  // stream batch (its frontier rules differ), and a genuinely empty
  // thread stays empty + complete, so the second set stops a refetch
  // on every open. Both clear on re-sync / hub change; the in-flight
  // set also clears on disconnect (its replies will never arrive).
  private fetchInFlight = new Set<string>();
  private fetchedThisSession = new Set<string>();
  // Attachment requests currently resolving (DB lookup + downloader
  // hand-off), keyed `attachmentId:messageId`: render-time request
  // effects re-fire as chunk bytes land, and each repeat used to
  // cost a SQLite lookup before the downloader's own dedupe saw it
  // — O(chunks²) lookups per HD transfer on thread open.
  private attachmentRequestsInFlight = new Set<string>();
  // Repair re-walks already started this session, conversation id →
  // wire message count at walk start: a count mismatch that
  // survives a full re-walk must not re-walk on every sync /
  // conversation update (an HD thread's walk re-upserts hundreds
  // of chunk rows). A changed wire count allows one new walk.
  private repairWalkTriedAtCount = new Map<string, number>();
  // Round 36: the same two sets for note fetch-on-open.
  private fetchNoteInFlight = new Set<string>();
  private fetchedNotesThisSession = new Set<string>();
  // Note-attachment refresh (see NOTE_ATTACHMENT_REFRESH_DELAY_MS):
  // notes with a newest-page re-pull in flight, mapped to whether
  // its reply schedules the one follow-up pull, and the pending
  // delayed-pull timers (one per note, debounced — a burst of
  // entries coalesces into one pull after the last). The timers
  // clear on dispose / disconnect / hub change / cache wipe, like
  // the repair-recheck timers; the in-flight map clears wherever
  // the fetch in-flight set does (its reply dies with the socket).
  private refreshNoteInFlight = new Map<string, boolean>();
  private noteAttachmentRefreshTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  // Slice 3 — pending outbox (in-memory only, never in relay.db).
  /**
   * Sends awaiting their ack, by client key. The value is the
   * optimistic row itself: it already carries the local id, the
   * conversation, the body as typed (a retry re-sends it verbatim),
   * the reply target, and the quote snapshot for the ack-path
   * reconcile. A failed send KEEPS its entry — the retry reuses the
   * same key, and the phone's dedup re-dispatches instead of
   * double-sending.
   */
  private pendingSends = new Map<string, Message>();
  /**
   * Sends already reconciled, by real message id: the key + the
   * original (unsigned) body, so a message that fails at the radio
   * after its ack can still be retried with the same key. The entry
   * keeps the optimistic body, not the reconciled one — the live push
   * carries the phone's signed body, and re-sending that would double
   * the signature if the key were ever unknown to the phone.
   */
  private reconciledSends = new Map<
    string,
    {
      key: string;
      conversationId: string;
      body: string;
      replyToMessageId?: string;
    }
  >();
  /** Mark-read coalescing: one in flight per conversation. */
  private markReadInFlight = new Set<string>();
  private markAllReadInFlight = false;

  // Slice 4 — attachment transfers (see src/lib/attachments.ts).
  private readonly downloader: AttachmentDownloader;
  private readonly uploader: AttachmentUploader;
  /**
   * Media sends awaiting their ack, by client key: the wire attachments
   * array (a retry re-sends it verbatim) + the prepared bytes (kept
   * until reconcile — ≤ 280 KB per send — so an `upload_expired`
   * retry can re-upload without re-preparing, and the reconcile can
   * link the staged files to the real attachments instead of
   * re-downloading them).
   */
  private pendingMediaSends = new Map<string, PendingMediaSend>();
  /**
   * Media sends reconciled but not yet linked: the real message id →
   * the staged files, waiting for the real row (with its attachment
   * metadata) to arrive via live push or batch.
   */
  private linkingMedia = new Map<
    string,
    { key: string; items: PreparedStaged[] }
  >();
  /** `upload_expired` re-uploads per key — one automatic re-upload, then the row fails. */
  private uploadExpiredRetries = new Map<string, number>();

  // Phase 2 — scheduled messages (text only; the phone sends at sendAt).
  /**
   * Schedules awaiting their `message_scheduled` ack, by client key.
   * The entry keeps the frame's fields so a reconnect can re-send with
   * the SAME key (the phone dedups on it — a lost ack never doubles
   * the schedule). On disconnect the entries stay: the phone may
   * already hold the schedule, so failing them would be a lie — and a
   * fresh schedule with a new key would double-fire.
   */
  private pendingSchedules = new Map<
    string,
    { conversationId: string; body: string; sendAt: number }
  >();

  // New group — one create in flight at most (the dialog disables
  // Create while one runs). The timer is the hang guard: the phone
  // answers `conversation_created` or an `action_result` refusal, and
  // a generic `error` frame also fails it — if none arrives in time,
  // the dialog fails instead of hanging forever.
  private createTimeout: ReturnType<typeof setTimeout> | null = null;
  private createPending = false;
  // Round 36: the same one-create-at-most guard for `create_note`
  // (the phone answers `note_created` or an `action_result`
  // refusal). The note dialog disables Create while one runs.
  private createNoteTimeout: ReturnType<typeof setTimeout> | null = null;
  private createNotePending = false;
  /**
   * Note saves awaiting their ack, by client key. The value is the
   * optimistic row itself: it already carries the local id, the
   * note, and the body as typed (a retry re-sends it verbatim). A
   * failed save KEEPS its entry — the retry reuses the same key,
   * and the phone's dedup re-dispatches instead of double-saving.
   */
  private pendingNoteSaves = new Map<string, NoteMessage>();
  /** `note_message_ids` chunks accumulated per note until the final one. */
  private pendingNoteMessageIds = new Map<string, Set<string>>();
  /**
   * Media saves awaiting their ack, by client key (round 69): the
   * wire array a `saveNoteMedia` retry re-sends with the same key —
   * the uploads already on the phone are keyed by it, so the retry
   * re-uses them instead of re-uploading. Cleared with the pending
   * save (reconcile, drop, disconnect); a text save never has one.
   */
  private pendingNoteMediaSends = new Map<
    string,
    { noteId: string; body: string; wire: SendAttachmentWire[] }
  >();
  /**
   * Schedules the phone confirmed (`message_scheduled`), by client
   * key — waiting for the fired message (`message_new` carrying the
   * key), a failure, or a cancel ack. The phone's scheduled-message
   * row id rides along for display/debug; the cancel frame keys by
   * the client key, not the row id.
   */
  private confirmedSchedules = new Map<
    string,
    { conversationId: string; sendAt: number; messageId: string }
  >();
  /**
   * Schedules with a `cancel_scheduled` frame in flight, by client
   * key. The set exists so `message_failed` can tell a failed CANCEL
   * (keep the entry — the phone still holds the schedule) from a
   * failed schedule (drop the entry). A key is added only once the
   * frame is on the wire, and cleared by the ack, the failure, the
   * fired message, or a hub change. A key can be here without being
   * in either schedule map (a restart dropped the in-memory maps
   * while the localStorage record survived) — the cancel still goes
   * to the phone, and the ack still clears the record.
   */
  private pendingCancels = new Set<string>();
  /**
   * Schedules with a `cancel_scheduled_by_id` frame in flight, by the
   * phone's scheduled-message row id (round 71, item 19). The set
   * exists so `message_failed` can tell a failed by-id CANCEL (keep
   * the entry — the phone still holds the schedule) from any other
   * failure carrying a `message_id`. Added only once the frame is on
   * the wire, and cleared by the ack, the failure, or a hub change.
   * Unlike `pendingCancels`, the `schedule_cancelled` ack for a
   * by-id cancel does NOT need membership here to clear the record —
   * the ack means the schedule is gone whoever asked, so it clears
   * unconditionally (see `onScheduleCancelled`).
   */
  private pendingCancelsById = new Set<string>();

  // E2E edit/delete — optimistic actions awaiting the hub's word,
  // by message id. The value is the pre-action row: an invoke
  // failure or an `action_result` refusal restores it (cache +
  // React via `onActionReverted`), and a delete's attachment files
  // are removed only once the hub confirms. The `action_result`
  // for these actions carries no conversation id, so the map is
  // also how a refusal finds its conversation.
  private pendingEdits = new Map<string, Message>();
  private pendingDeletes = new Map<
    string,
    {
      message: Message;
      attachments: { id: string; localPath: string | null }[];
    }
  >();
  /**
   * Message ids deleted this session (optimistically, or by a
   * `message_deleted` push): a batch / live push / update that was
   * already in flight when the delete landed must never resurrect
   * the row. A refused delete removes its id again. Bounded FIFO —
   * after a restart the hub simply never re-sends the message, so
   * the set only has to cover in-flight frames.
   */
  private deletedMessageIds = new Set<string>();
  /**
   * Client keys of optimistic sends the user deleted before their
   * ack: if the send lands anyway, the real row is deleted-for-me
   * on the hub and never shown (see `dropPendingSend`).
   */
  private droppedSendKeys = new Set<string>();

  constructor(callbacks: SyncEngineCallbacks) {
    this.callbacks = callbacks;
    // Round 36: fill in no-ops for any note callback the caller
    // omitted — older tests construct the engine with a partial
    // callbacks object (they predate notes), and a missing callback
    // must not throw mid-sync. The app always passes the full set.
    const cb = this.callbacks as unknown as Record<string, unknown>;
    for (const key of [
      "onNotes",
      "onNoteMessages",
      "onNoteThreadMessages",
      "onNoteUpsert",
      "onNoteDeleted",
      "onNoteCreated",
      "onNoteCreateFailed",
      "onNoteMessageNew",
      "onNoteMessageUpdated",
      "onNoteMessageDeleted",
      "onOptimisticNoteMessage",
      "onNoteMessageReconciled",
      "onNoteMessageFailed",
      "onNoteActionReverted",
      "onNoteAttachmentReady",
      // Round 42: the same for the E2E callbacks — older tests
      // predate them.
      "onE2eSafetyNumbers",
      "onE2eNotices",
      // Round 57: the same for the maps-provider callback — older
      // tests predate it.
      "onMapsProvider",
      // E2E edit/delete: the same for the delete callback.
      "onMessageDeleted",
    ] as const) {
      if (typeof cb[key] !== "function") cb[key] = () => {};
    }
    this.downloader = new AttachmentDownloader(
      {
        onReady: (attachmentId, messageId, localPath) => {
          // Slice 5: avatar downloads land here too (namespaced id) —
          // they persist to `contact_phones`, not to React attachments.
          if (isAvatarId(attachmentId)) {
            void this.onAvatarReady(
              avatarNumber(attachmentId),
              localPath,
            );
            return;
          }
          // Round 36: note attachments land here with the namespaced
          // id — the `local_path` write goes to `note_attachments`
          // (the downloader skips its own write for them), and the
          // callback carries the RAW id (the attachment object's id
          // in React state). Progress / failed / empty below keep the
          // namespaced id — App's sets key on it.
          if (isNoteAttachmentId(attachmentId)) {
            const rawId = rawNoteAttachmentId(attachmentId);
            void notesDb
              .setNoteAttachmentLocalPath(rawId, localPath)
              .catch(() => {});
            if (localPath !== null) {
              diag("info", `download complete ${attachmentId}`);
            }
            this.callbacks.onNoteAttachmentReady(rawId, messageId, localPath);
            return;
          }
          // TEMP-DIAG: attachment ids are opaque numbers (avatars are
          // filtered above — their ids carry a phone number). A null
          // path is a stale-path clear, not a completion — not logged.
          if (localPath !== null) {
            diag("info", `download complete ${attachmentId}`);
          }
          this.callbacks.onAttachmentReady(attachmentId, messageId, localPath);
        },
        onProgress: (attachmentId, receivedBytes, totalBytes) => {
          // Avatars have no progress UI — a thumbnail is one chunk.
          if (isAvatarId(attachmentId)) return;
          this.callbacks.onAttachmentProgress(
            attachmentId,
            receivedBytes,
            totalBytes,
          );
        },
        onFailed: (attachmentId, messageId) => {
          // A failed avatar degrades to initials — no per-avatar
          // retry UI. A render-time re-request retries it (see
          // `requestAvatarInner`), and a contact update clears the
          // failed state too. TEMP-DIAG: the id carries a phone
          // number, so the line carries no id — it only says a
          // failure happened.
          if (isAvatarId(attachmentId)) {
            diag("warn", "avatar download failed");
            return;
          }
          // TEMP-DIAG: failed for good (avatars filtered above).
          diag("warn", `download failed ${attachmentId}`);
          this.callbacks.onAttachmentFailed(attachmentId, messageId);
        },
        onEmpty: (attachmentId, messageId) => {
          // An empty avatar is just an absent photo — initials, no
          // empty state (avatars have no placeholder UI).
          if (isAvatarId(attachmentId)) return;
          // TEMP-DIAG: confirmed-empty file on the phone.
          diag("info", `download empty ${attachmentId}`);
          this.callbacks.onAttachmentEmpty(attachmentId, messageId);
        },
      },
      (attachmentId, messageId) =>
        isAvatarId(attachmentId)
          ? invokeRequestAvatar(avatarNumber(attachmentId))
          : isNoteAttachmentId(attachmentId)
            ? // The wire carries the PREFIXED ids on BOTH fields:
              // the phone routes on the `note:` prefix (hub
              // note-attachment ids and MMS attachment ids are
              // independent sequences, so bare ids are ambiguous)
              // and strips it there. Chunk frames echo the
              // prefixed id, so the downloader — keyed by the
              // namespaced id — routes them back.
              invokeRequestAttachment(
                attachmentId,
                `${NOTE_ATTACHMENT_ID_PREFIX}${messageId}`,
              )
            : invokeRequestAttachment(attachmentId, messageId),
    );
    this.uploader = new AttachmentUploader({
      start: (clientMessageId, index, mimeType, fileName, sizeBytes, sha256) =>
        uploadAttachmentStart(
          clientMessageId,
          index,
          mimeType,
          fileName,
          sizeBytes,
          sha256,
        ),
      chunk: (clientMessageId, index, offset, dataBase64url, final) =>
        uploadAttachmentChunk(
          clientMessageId,
          index,
          offset,
          dataBase64url,
          final,
        ),
    });
    // Round 71 — last-seen persistence: seed the presence map from
    // the durable copy before the phone's snapshot arrives, so the
    // display shows the last-known "Last seen …" immediately after
    // an update/restart instead of a bare phone number. The emit
    // seeds the app's state with it (the callbacks are already set);
    // an empty store emits nothing, so first launch and tests that
    // never persisted are unchanged.
    const persistedPresence = loadPresenceLastSeen();
    if (persistedPresence.size > 0) {
      for (const [id, ms] of persistedPresence) {
        this.presenceByConversation.set(id, ms);
      }
      this.emitPresenceChanged();
    }
    // Round 73 — the group map seeds the same way, so a group header
    // keeps its last-seen after a restart until the phone's snapshot
    // arrives. An empty store emits nothing, like the 1:1 seed.
    const persistedGroupPresence = loadGroupPresenceLastSeen();
    if (persistedGroupPresence.size > 0) {
      for (const [id, members] of persistedGroupPresence) {
        this.groupPresenceByConversation.set(id, new Map(members));
      }
      this.emitGroupPresenceChanged();
    }
  }

  /**
   * Subscribe to the backend's `sync-message` event. Returns false
   * outside the desktop app (no Tauri bridge) — the engine then stays
   * idle and the app falls back to its preview data.
   */
  async init(): Promise<boolean> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          this.unlisten = await onSyncMessage((payload) =>
            this.enqueue(payload),
          );
          return true;
        } catch {
          return false;
        }
      })();
    }
    return this.initPromise;
  }

  dispose(): void {
    this.disposed = true;
    this.clearCreateTimeout();
    this.clearCreateNoteTimeout();
    for (const timer of this.repairRecheckTimers.values()) {
      clearTimeout(timer);
    }
    this.repairRecheckTimers.clear();
    this.clearNoteAttachmentRefreshTimers();
    this.refreshNoteInFlight.clear();
    this.stopTypingSweep();
    this.typingByConversation.clear();
    this.presenceByConversation.clear();
    this.groupPresenceByConversation.clear();
    this.readReceiptLastSentUpTo.clear();
    this.unlisten?.();
    this.unlisten = null;
  }

  /** Load the cached conversations + threads (launch load, Tauri only). */
  async loadCache(): Promise<void> {
    // The directory loads first: cached names render on an offline
    // launch, and `isContact` derives from it below. Avatar display
    // URLs resolve once per stored path (the render-time request
    // heals a stale path — a file deleted out from under the cache —
    // by re-downloading it).
    const contactRows = await listContactPhones().catch(() => []);
    this.directory.load(contactRows);
    await Promise.all(
      contactRows
        .filter((row) => row.avatarLocalPath !== null)
        .map((row) =>
          this.resolveAvatarUrl(row.number, row.avatarLocalPath as string),
        ),
    );
    const conversations = await listConversations().catch(async () => {
      // One retry: a crash can leave SQLite locked briefly, and
      // a failed launch load otherwise shows an empty list until
      // the next sync (Kristin 2026-12-04).
      await new Promise((resolve) => setTimeout(resolve, 500));
      return listConversations();
    });
    this.isGroupById = new Map(
      conversations.map((c) => [c.id, c.isGroup]),
    );
    // The list is loaded now: live `presence` frames for a known id
    // route on it from here on (see `onPresence`).
    this.conversationsLoaded = true;
    const allMessages = await listAllMessages().catch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return listAllMessages();
    });
    // Round 36: the notes cache loads the same way (the db layer
    // decrypts on read). The note cursor seeds from the stored sync
    // state below, in `handleConnection`'s resume path — the load
    // itself only emits the cached rows.
    const notes = await notesDb.listNotes().catch(() => []);
    const allNoteMessages = await notesDb
      .listAllNoteMessages()
      .catch(() => ({}));
    // Round 42: the E2E cache loads the same way (the safety
    // numbers + notices survive a restart). The `typeof` guard is
    // for the older engine-test stubs, which resolve `./db` to a
    // stub without the E2E functions — a missing export must not
    // take the launch load down (the phone re-sends both full sets
    // on connect anyway).
    const e2ePeers =
      typeof notesDb.listE2ePeers === "function"
        ? await notesDb.listE2ePeers().catch(() => [] as E2ePeer[])
        : ([] as E2ePeer[]);
    const e2eNotices =
      typeof notesDb.listE2eNotices === "function"
        ? await notesDb.listE2eNotices().catch(() => [] as E2eNotice[])
        : ([] as E2eNotice[]);
    for (const list of Object.values(allNoteMessages)) {
      for (const message of list) {
        for (const attachment of message.syncAttachments ?? []) {
          this.noteAttachmentIds.add(attachment.id);
        }
      }
    }
    // Round 35 — the sticky backfill runs on the launch load too, so
    // an upgrade moves already-received spam to Promotional before
    // the first sync (the values then persist in the cache; later
    // loads are a no-op because nothing changes).
    const backfilled = await this.backfillStickyCategories(
      conversations,
      allMessages,
    );
    // `isContact` is derived, never stored — every cache load
    // re-derives it from the directory.
    this.callbacks.onConversations(
      backfilled.map((c) => ({
        ...c,
        isContact: this.directory.isContact(c.addresses ?? []),
      })),
    );
    // The cache keeps only `replyToMessageId` — re-resolve the quote
    // snapshots before handing the lists to the UI, or no quote
    // renders (not even "Message unavailable"). `listAllMessages`
    // returns a per-conversation record; flattening for resolution
    // still mutates the same message objects the record holds.
    await this.resolveQuotes(Object.values(allMessages).flat());
    this.callbacks.onMessages(allMessages);
    this.callbacks.onNotes(applyNotePlacements(notes));
    await this.resolveNoteQuotes(Object.values(allNoteMessages).flat());
    this.callbacks.onNoteMessages(allNoteMessages);
    this.callbacks.onE2eSafetyNumbers(e2ePeers);
    this.callbacks.onE2eNotices(e2eNotices);
    this.notifyContactsChanged();
  }

  /**
   * React to a connection change. On connect: no stored state for this
   * hub → prompt for the sync mode; stored state → auto-start a delta
   * sync with the stored cursor. On disconnect mid-sync → back to idle;
   * otherwise the phase stays (usually `live`). The reconnect re-runs
   * this and resumes the delta from the stored cursor — from `live`
   * too, so a return home catches up on messages received while away.
   */
  async handleConnection(status: ConnectionStatus): Promise<void> {
    if (this.disposed) return;
    if (!(await this.ready())) return;
    if (status.state !== "connected" || !status.hub_id) {
      const wasSyncing = this.phase === "syncing";
      this.connected = false;
      // Disconnected: the phone's status is unknown again, so the
      // banner hides until the next sync reports it.
      const hadStatus = this.isDefaultSms !== null;
      this.isDefaultSms = null;
      // Acks die with the socket: in-flight mark-reads may be retried,
      // and pending sends fail now so the user can retry them (same
      // key — the phone's dedup makes the retry safe even if the
      // message went out before the drop).
      this.markReadInFlight.clear();
      this.markAllReadInFlight = false;
      // A `set_contact_photo` answer dies with the socket too — the
      // reply will never arrive, so the in-flight entry clears. The
      // local choice is NOT undone: it stays until the phone's photo
      // version moves, and the next snapshot converges either way
      // (the phone applied it, or it didn't).
      this.pendingContactPhotos.clear();
      // A fetch-on-open walk dies with the socket too — its replies
      // will never arrive, so the next open must be allowed to retry
      // (completed fetches stay valid: the cache survived the drop).
      this.fetchInFlight.clear();
      // Round 36: the same for note walks, note saves (their acks
      // are lost — the entries stay for retry, same key), and a
      // note create (fail the dialog now, not at the timeout).
      this.fetchNoteInFlight.clear();
      this.refreshNoteInFlight.clear();
      this.clearNoteAttachmentRefreshTimers();
      this.failPendingNoteSaves();
      this.failPendingNoteCreate(
        "disconnected",
        "Couldn't reach your phone — the note wasn't created.",
      );
      // re-queues them) and pending uploads fail at once (their sends
      // fail with them, below — no offline media outbox).
      this.downloader.handleDisconnect();
      this.uploader.failAllPending();
      this.failPendingSends();
      // A group create's answer dies with the socket too — fail the
      // dialog now instead of leaving it on "Creating…" until the
      // timeout (the phone may still have created the group; the
      // next attempt opens the existing one, no duplicate).
      this.failPendingCreate(
        "disconnected",
        "Couldn't reach your phone — the group wasn't created.",
      );
      if (wasSyncing) this.setUi("idle", null, null);
      else if (hadStatus) this.setUi(this.phase, this.progress, this.error);
      return;
    }
    const hubId = status.hub_id;
    // A genuine (re)connect, not a duplicate `connected` event while
    // already connected: the flag flips false on every non-connected
    // status above.
    const justReconnected = !this.connected;
    this.connected = true;
    // Reconnected: re-queue any downloads the drop interrupted (the
    // thread's request-on-render covers the rest on its next pass).
    this.downloader.handleReconnect();
    if (hubId !== this.hubId) {
      // A different hub: its schedules belong to the old phone — they
      // can never ack or fire here, so they fail now (their local
      // records go, with an error dialog) instead of lingering
      // untracked. Skipped on the first connect, when there is no old
      // hub.
      if (this.hubId !== null) this.failTrackedSchedules();
      const firstConnect = this.hubId === null;
      // A different hub is a different message store — and the cache
      // tables hold one hub's rows (no hub_id column). Syncing from
      // this hub into another hub's rows mixes the two phones'
      // messages (both hubs' Room ids start at 1, so ids collide:
      // the new hub's rows upsert over the old hub's same-id rows
      // and the old hub's other rows linger). So when the cache
      // belongs to another hub, wipe it before this hub's sync
      // writes into it — the wipe also drops this hub's sync state,
      // so the run below re-prompts for the mode instead of delta-
      // resuming into an empty cache. The owner is known three ways:
      // an in-session switch (the cache is the old hub's), the
      // recorded owner (see `cacheHub.ts` — `""` means the cache was
      // already wiped, and the wipe below is a no-op except for the
      // sync-state delete, which still matters), and — when the
      // owner was never recorded — this hub's sync state: a hub that
      // never synced cannot own the cache, while a hub that did
      // almost certainly does (an install from before the record
      // existed returning to its one hub), so it adopts the cache.
      const cacheHubId = loadCacheHubId();
      const storedState = await getSyncState(hubId).catch(() => null);
      const cacheIsForeign =
        !firstConnect ||
        (cacheHubId !== null && cacheHubId !== hubId) ||
        (cacheHubId === null && storedState === null);
      if (cacheIsForeign) {
        await wipeCache(hubId);
        saveCacheHubId("");
        this.isGroupById = new Map();
        // The list is gone with the cache — live `presence` frames
        // cannot route until the new hub's list loads.
        this.conversationsLoaded = false;
        this.callbacks.onConversations([]);
        this.callbacks.onMessages({});
        this.callbacks.onNotes([]);
        this.callbacks.onNoteMessages({});
        // Round 42: the wipe took the E2E tables too — the old
        // hub's safety numbers + notices must not linger until the
        // new phone's full sets arrive.
        this.callbacks.onE2eSafetyNumbers([]);
        this.callbacks.onE2eNotices([]);
      }
      this.hubId = hubId;
      // A different hub is a different phone: any live call UI
      // belongs to the old hub, whose call frames will never arrive
      // here. (A plain disconnect does NOT end the call — the HFP
      // session is separate from Wi-Fi and may still control it.)
      remoteEndCall();
      // A different hub: its default-SMS status is unknown until its
      // first sync reports it.
      this.isDefaultSms = null;
      this.syncState = cacheIsForeign ? null : storedState;
      // A different hub is a different address book — but a first
      // connect to a hub this install already synced with keeps its
      // cached directory: the snapshot inside the next `sync_request`
      // upserts over it (the stored avatar path survives when the
      // photo version matches — see `upsertRows`), so cached avatars
      // show from the first paint instead of waiting on a
      // re-download. Only a genuine hub switch, or a hub never
      // synced with (nothing cached for it — and whatever IS cached
      // belongs to another phone), clears. In-flight transfers
      // belong to the old hub either way — they drop with them
      // instead of writing the old hub's bytes into the new hub's
      // cache.
      if (!(firstConnect && this.syncState !== null)) {
        this.directory.clear();
        this.avatarUrls.clear();
        this.avatarUrlPending.clear();
      }
      this.pendingContactPhotos.clear();
      this.snapshotContactNumbers = new Set();
      this.contactsAvailable = true;
      this.contactsError = null;
      this.downloader.reset();
      this.notifyContactsChanged();
      // A different hub is a different message store: fetch-on-open
      // state belongs to the old phone.
      this.fetchInFlight.clear();
      this.fetchedThisSession.clear();
      this.repairWalkTriedAtCount.clear();
      // Round 36: note state belongs to the old phone too — its
      // saves can never ack or reconcile here, so they fail now
      // (their optimistic rows go, with an error each) instead of
      // lingering untracked. A note create in flight fails the same
      // way; the dialog's next attempt opens the existing note, no
      // duplicate.
      this.fetchNoteInFlight.clear();
      this.fetchedNotesThisSession.clear();
      this.refreshNoteInFlight.clear();
      this.clearNoteAttachmentRefreshTimers();
      this.noteAttachmentIds.clear();
      this.failTrackedNoteSaves();
      this.failPendingNoteCreate(
        "hub_changed",
        "The linked phone changed — the note wasn't created.",
      );
      this.resetRun();
      if (!this.syncState) {
        this.setUi("prompting", null, null);
        return;
      }
      await this.startSyncRequest(
        this.syncState.mode,
        this.syncState.globalLastMessageId,
      );
      // The hub is back: re-ask avatar requests that arrived while it
      // was gone (the list mounts disconnected — see `requestAvatar`).
      // Non-final: the snapshot that follows settles what stays
      // unknown. A first connect of the session used to skip this
      // flush (only the same-hub reconnect path below flushed), so
      // the list's mount-time requests waited on the snapshot-final
      // flush to ever re-ask.
      void this.flushPendingAvatars(false);
      return;
    }
    // Same hub, reconnected after a drop or an error: resume the delta.
    // The phase is usually `live` here — a drop leaves it alone (only
    // a drop mid-sync resets it to `idle`) — so `live` must resume
    // too, or a return home never catches up: the socket is back but
    // no sync ever runs and the missed messages never arrive.
    if (
      justReconnected &&
      (this.phase === "idle" ||
        this.phase === "error" ||
        this.phase === "live") &&
      this.syncState
    ) {
      await this.startSyncRequest(
        this.syncState.mode,
        this.syncState.globalLastMessageId,
      );
    }
    // The hub is back: re-ask avatar requests that arrived while it
    // was gone (the list mounts disconnected — see `requestAvatar`).
    // Non-final: the snapshot that follows settles what stays unknown.
    void this.flushPendingAvatars(false);
    // Same hub, reconnected: re-send schedules still awaiting their
    // ack — the phone dedups on the client key, so a schedule it
    // already stored is acked again, never doubled.
    await this.resendPendingSchedules();
  }

  /** The user picked a sync mode in the first-connect prompt. */
  async chooseMode(mode: SyncMode): Promise<void> {
    if (!this.hubId || this.phase !== "prompting") return;
    this.syncState = {
      hubId: this.hubId,
      mode,
      globalLastMessageId: "0",
      initialSyncDone: false,
      lastSyncAt: null,
    };
    await saveSyncState(this.syncState);
    await this.startSyncRequest(mode, "0");
  }

  /** Re-issue the sync request after an error (the dialog's Retry). */
  async retry(): Promise<void> {
    if (!this.syncState || this.phase !== "error") return;
    await this.startSyncRequest(
      this.syncState.mode,
      this.syncState.globalLastMessageId,
    );
  }

  /**
   * "Re-sync messages": wipe the cache, forget the sync state, and
   * re-prompt for the mode. The phone is the source of truth, so the
   * wipe is safe — the next sync rebuilds everything.
   */
  async resync(): Promise<void> {
    if (!this.hubId) return;
    await this.clearCacheState();
    this.setUi("prompting", null, null);
  }

  /**
   * "Forget this phone": wipe the cache, forget the sync state, and
   * drop the hub — the app is unlinked until the user pairs again
   * (QR). The Rust side (`forget_phone`) already disconnected and
   * deleted the hub's TLS pin; this clears the desktop-side state.
   * Unlike `resync` there is no hub to re-prompt for, so the phase
   * goes idle — and the tracked schedules fail now, since their hub
   * is gone and their acks can never arrive.
   */
  async forgetHub(): Promise<void> {
    if (!this.hubId) return;
    this.failTrackedSchedules();
    // The hub is gone — any live call UI belongs to it.
    remoteEndCall();
    await this.clearCacheState();
    this.hubId = null;
    this.setUi("idle", null, null);
  }

  /**
   * The shared cache wipe behind `resync` and `forgetHub`: drop the
   * rows, the sync state, and every in-memory + UI reference to them.
   * Scheduled messages are NOT cleared: their local records live in
   * App state (not the cache) — `resync` keeps them (their acks and
   * fired messages still resolve them), and `forgetHub` fails them
   * itself before calling this.
   */
  private async clearCacheState(): Promise<void> {
    if (!this.hubId) return;
    this.resetRun();
    await wipeCache(this.hubId);
    saveCacheHubId("");
    this.syncState = null;
    this.isGroupById = new Map();
    // The list is gone with the cache — live `presence` frames
    // cannot route until the new hub's list loads.
    this.conversationsLoaded = false;
    this.isDefaultSms = null;
    // Contacts go with the messages: the directory + avatar URLs
    // clear now (the next sync's snapshot rebuilds them). The rows
    // went with `wipeCache`; the avatar dir goes in SettingsView (the
    // same split as the attachments dir).
    this.directory.clear();
    this.avatarUrls.clear();
    this.avatarUrlPending.clear();
    this.snapshotContactNumbers = new Set();
    this.contactsAvailable = true;
    this.contactsError = null;
    this.notifyContactsChanged();
    // The wipe drops the optimistic rows from React state too, so
    // their pending entries (and any retry) go with them.
    this.pendingSends.clear();
    // E2E edit/delete state is keyed by the old hub's message ids.
    this.pendingEdits.clear();
    this.pendingDeletes.clear();
    this.deletedMessageIds.clear();
    this.droppedSendKeys.clear();
    this.reconciledSends.clear();
    this.pendingMediaSends.clear();
    this.linkingMedia.clear();
    this.uploadExpiredRetries.clear();
    this.downloader.reset();
    this.uploader.failAllPending();
    this.markReadInFlight.clear();
    this.markAllReadInFlight = false;
    // Round 69 — the cache is gone: presence keys are hub
    // conversation ids, so they go with it (a new hub's ids are a
    // different namespace), and the read-receipt watermarks with
    // them (the new hub's threads have nothing sent yet). Round 71
    // — the persisted last-seen copy goes with them for the same
    // reason: stale ids from the old hub must not resurface.
    // Round 72 — the group-presence map goes with them for the
    // same reason (its keys are the old hub's group ids). Round 73
    // — the persisted group copy goes with it too.
    this.presenceByConversation.clear();
    this.groupPresenceByConversation.clear();
    clearPresenceLastSeen();
    clearGroupPresenceLastSeen();
    clearNotePlacements();
    this.readReceiptLastSentUpTo.clear();
    // The cache is gone: fetch-on-open state goes with it, so the
    // next open re-fetches instead of trusting a wiped cache.
    this.fetchInFlight.clear();
    this.fetchedThisSession.clear();
    this.repairWalkTriedAtCount.clear();
    // Round 36: the notes cache went with it too — the note rows,
    // the pending saves (their optimistic rows are gone), and the
    // note-attachment id set.
    this.fetchNoteInFlight.clear();
    this.fetchedNotesThisSession.clear();
    this.refreshNoteInFlight.clear();
    this.clearNoteAttachmentRefreshTimers();
    this.noteAttachmentIds.clear();
    this.pendingNoteSaves.clear();
    this.pendingNoteMediaSends.clear();
    this.callbacks.onConversations([]);
    this.callbacks.onMessages({});
    this.callbacks.onNotes([]);
    this.callbacks.onNoteMessages({});
  }

  // -------------------------------------------------------------------------
  // Slice 3: send + write-back
  // -------------------------------------------------------------------------

  /**
   * Send a text message: build the optimistic row (id `local-<key>`,
   * status `sending`, body as typed — the phone appends the signature,
   * never the desktop), hand it to React, record the pending entry,
   * and invoke `send_message`. A blank body (after trim) is refused
   * here and never sent. If the invoke itself fails (session dropped
   * between the check and the send), the row fails immediately — the
   * user retries explicitly, with the same key.
   */
  async send(
    conversationId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
    // Round 48 — the conversation's encrypted flag (App looks it
    // up): stamped on the optimistic row so a message sent in an
    // encrypted thread renders blue with its lock at once, instead
    // of flashing green until the phone's echo reconciles it.
    encrypted = false,
  ): Promise<void> {
    const trimmed = body.trim();
    if (trimmed === "") return;
    const key = uuidV4();
    const optimistic: Message = {
      id: `local-${key}`,
      conversationId,
      body: trimmed,
      isOutgoing: true,
      timestamp: Date.now(),
      status: "sending",
      clientMessageId: key,
      ...(encrypted ? { encrypted: true } : {}),
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
    };
    this.pendingSends.set(key, optimistic);
    this.callbacks.onOptimisticMessage(optimistic);
    try {
      await sendMessage(conversationId, trimmed, key, replyToMessageId);
    } catch (err) {
      this.callbacks.onSendFailed({
        messageId: optimistic.id,
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  // -------------------------------------------------------------------------
  // Live audio calling: dial
  // -------------------------------------------------------------------------

  /**
   * Dial a number: the outgoing popup goes up at once, and the dial
   * goes over Wi-Fi first (`dial_request` — the phone places the
   * call, answers with `dial_result`, and reports the connect via
   * `call_state`). If the Wi-Fi send fails (not connected to the
   * hub) and HFP is connected, the HFP dial (ATD) is the fallback.
   * If both paths fail, the popup ends and the app reports the
   * failure (`onCallDialFailed`). A no-op while another call is
   * live — the store drops the second call anyway.
   *
   * A dial the phone never answers (no `dial_result`, no
   * `call_state`) leaves the popup on "Calling" until hangup — the
   * phone answers every dial it receives, so a missing answer means
   * the reply was lost, not that the phone is slow.
   */
  async dialCall(party: CallParty): Promise<void> {
    const state = callStore.getSnapshot().state;
    if (state !== "idle" && state !== "ended") return;
    startOutgoingCall(party);
    try {
      await invokeDialRequest(party.phoneNumber);
      // TEMP-DIAG: the request left over Wi-Fi — the phone's
      // answer comes as `dial_result` (see `onDialResult`).
      diag("info", "dial: request sent over Wi-Fi");
      return;
    } catch {
      // The Wi-Fi send failed — fall through to the HFP dial.
      // TEMP-DIAG: the fallback only runs when no session is live.
      diag("info", "dial: Wi-Fi send failed — trying Bluetooth dial");
    }
    if (await dialViaHfp(party.phoneNumber)) {
      // TEMP-DIAG: the Bluetooth gateway accepted the dial — the
      // connect confirmation comes via `call_state` / HFP.
      diag("info", "dial: Bluetooth dial accepted");
      return;
    }
    diag("info", "dial: Bluetooth dial failed");
    hangupCall();
    this.callbacks.onCallDialFailed({
      message:
        "Couldn't place the call — your phone isn't reachable. Check the connection and try again.",
    });
  }

  // -------------------------------------------------------------------------
  // New group
  // -------------------------------------------------------------------------

  /**
   * Create a conversation with the given addresses (the New Group
   * flow): invoke `create_conversation` and let the phone answer
   * asynchronously — `conversation_created` (the full conversation,
   * existing or new) opens it via `onConversationCreated`, and an
   * `action_result` refusal surfaces via
   * `onConversationCreateFailed`. The returned `{ok}` only says
   * whether the frame LEFT: an invoke failure (the session dropped
   * between the check and the send) returns `{ok: false}` and the
   * caller shows the error — offline, refuse, don't queue (Slice 3's
   * rule). There is no optimistic conversation: the phone is the
   * source of truth for the new thread's id, so the list only changes
   * when the phone answers. A blank name is sent as no name at all —
   * the phone shows member names for an unnamed group.
   */
  async createConversation(
    addresses: string[],
    customName?: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (addresses.length === 0) {
      return { ok: false, message: "Pick at least one person first." };
    }
    const name = customName?.trim();
    try {
      await invokeCreateConversation(
        addresses,
        name !== undefined && name !== "" ? name : undefined,
      );
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    // The frame left — the answer arrives later, or never. The timer
    // is the hang guard: without it a lost reply leaves the dialog on
    // "Creating…" forever.
    this.createPending = true;
    // TEMP-DIAG: the create frame left (member count only).
    diag("info", `create sent (${addresses.length} members)`);
    this.createTimeout = setTimeout(() => {
      this.createTimeout = null;
      this.createPending = false;
      // TEMP-DIAG: no answer in time.
      diag("error", "create timed out (no answer from phone)");
      this.callbacks.onConversationCreateFailed({
        code: "timeout",
        message: "Couldn't reach your phone — the group wasn't created.",
      });
    }, CREATE_TIMEOUT_MS);
    return { ok: true };
  }

  /** Clear the create timer (an answer arrived, or the engine went away). */
  private clearCreateTimeout(): void {
    if (this.createTimeout !== null) {
      clearTimeout(this.createTimeout);
      this.createTimeout = null;
    }
    this.createPending = false;
  }

  /** Fail the in-flight create, if any (disconnect, generic error). */
  private failPendingCreate(code: string, message: string): void {
    if (!this.createPending) return;
    this.clearCreateTimeout();
    // TEMP-DIAG: the create failed (code only).
    diag("error", `create failed (${code})`);
    this.callbacks.onConversationCreateFailed({ code, message });
  }

  // -------------------------------------------------------------------------
  // Round 36: notes — create, save, edit, actions
  // -------------------------------------------------------------------------

  /**
   * Create a note (the New Note flow): invoke `create_note` and let
   * the phone answer asynchronously — `note_created` (the full note)
   * opens it via `onNoteCreated`, and an `action_result` refusal
   * surfaces via `onNoteCreateFailed`. The returned `{ok}` only says
   * whether the frame LEFT: an invoke failure returns `{ok: false}`
   * and the caller shows the error — offline, refuse, don't queue
   * (Slice 3's rule). There is no optimistic note: the phone is the
   * source of truth for the new note's id, so the list only changes
   * when the phone answers. The name is required (a note with no
   * title has no identity in the list) — a blank name is refused
   * here, never sent.
   */
  async createNote(
    title: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const name = title.trim();
    if (name === "") {
      return { ok: false, message: "Give your note a name first." };
    }
    const clientNoteId = uuidV4();
    try {
      await invokeCreateNote(clientNoteId, name);
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    // The frame left — the answer arrives later, or never. The timer
    // is the hang guard: without it a lost reply leaves the dialog on
    // "Creating…" forever.
    this.createNotePending = true;
    diag("info", "note create sent");
    this.createNoteTimeout = setTimeout(() => {
      this.createNoteTimeout = null;
      this.createNotePending = false;
      diag("error", "note create timed out (no answer from phone)");
      this.callbacks.onNoteCreateFailed({
        code: "timeout",
        message: "Couldn't reach your phone — the note wasn't created.",
      });
    }, CREATE_TIMEOUT_MS);
    return { ok: true };
  }

  /** Clear the note-create timer (an answer arrived, or the engine went away). */
  private clearCreateNoteTimeout(): void {
    if (this.createNoteTimeout !== null) {
      clearTimeout(this.createNoteTimeout);
      this.createNoteTimeout = null;
    }
    this.createNotePending = false;
  }

  /** Fail the in-flight note create, if any (disconnect, hub change, generic error). */
  private failPendingNoteCreate(code: string, message: string): void {
    if (!this.createNotePending) return;
    this.clearCreateNoteTimeout();
    diag("error", `note create failed (${code})`);
    this.callbacks.onNoteCreateFailed({ code, message });
  }

  /**
   * Save an entry in a note: build the optimistic row (id
   * `local-<key>`, body as typed), hand it to React, record the
   * pending entry, and invoke `save_note_message`. A blank body
   * (after trim) is refused here and never sent. If the invoke
   * itself fails (session dropped between the check and the send),
   * the row fails immediately — the user retries explicitly, with
   * the same key. Text only: attachments go through
   * `saveNoteMedia` below (a note entry saved on the phone with
   * photos or files syncs down with them). Round 71, item 18 — a
   * reply carries the quoted entry's id to the phone and the
   * snapshot on the optimistic row, so the quote renders at once.
   */
  async saveNoteMessage(
    noteId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: NoteMessage["replyTo"],
  ): Promise<void> {
    const trimmed = body.trim();
    if (trimmed === "") return;
    const key = uuidV4();
    const optimistic: NoteMessage = {
      id: `local-${key}`,
      noteId,
      body: trimmed,
      timestamp: Date.now(),
      clientMessageId: key,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
    };
    this.pendingNoteSaves.set(key, optimistic);
    this.callbacks.onOptimisticNoteMessage(optimistic);
    try {
      await invokeSaveNoteMessage(key, noteId, trimmed, undefined, replyToMessageId);
    } catch (err) {
      this.callbacks.onNoteMessageFailed({
        messageId: optimistic.id,
        noteId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Save a note entry WITH attachments (round 69, item 1): the note
   * twin of `sendMedia`. The staged items prepare against the same
   * 280 KB budget (`prepareStaged` — photos recompress, files and
   * voice clips count as-is), upload through the same uploader (the
   * uploads must already be on the phone when the save frame
   * arrives), and the save carries the same wire array
   * (`save_note_message` accepts `attachments` — the phone stores
   * them as note attachments, encrypted with the note key like a
   * phone-saved entry, and the live push brings them back down).
   * The optimistic row carries the first staged item as its
   * preview `attachment` (like `sendMedia`), so a pasted image
   * shows at once and survives the ack until the synced
   * attachment lands. A voice-only entry has an
   * empty body, so the blank-body refusal does not apply when
   * anything is staged. An upload failure fails the row at once
   * (the retry reuses the same key and the same wire — the uploads
   * already on the phone are keyed by it, so they are not
   * re-uploaded). A budget refusal returns `{ok: false}` and sends
   * nothing — the composer keeps the staged items. Round 71, item
   * 18 — a reply carries the quoted entry's id to the phone and the
   * snapshot on the optimistic row, like `saveNoteMessage`.
   */
  async saveNoteMedia(
    noteId: string,
    body: string,
    staged: StagedItem[],
    replyToMessageId?: string,
    replyTo?: NoteMessage["replyTo"],
  ): Promise<SendMediaResult> {
    if (staged.length === 0) {
      return { ok: false, message: "Nothing to send." };
    }
    const trimmed = body.trim();
    // Notes keep a pack sticker's original bytes (encrypted at
    // rest, no MMS conversion) — prepare as encrypted.
    const prepared = await this.prepareStaged(staged, trimmed, true);
    if (!prepared.ok) return prepared;
    const key = uuidV4();
    const optimistic: NoteMessage = {
      id: `local-${key}`,
      noteId,
      body: trimmed,
      timestamp: Date.now(),
      clientMessageId: key,
      attachment: optimisticAttachment(prepared.items[0]),
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
    };
    this.pendingNoteSaves.set(key, optimistic);
    this.pendingNoteMediaSends.set(key, {
      noteId,
      body: trimmed,
      wire: prepared.wire,
    });
    this.callbacks.onOptimisticNoteMessage(optimistic);
    try {
      for (const item of prepared.items) {
        if (item.bytes === null || item.uploadIndex < 0) continue;
        await this.uploader.upload(
          key,
          item.uploadIndex,
          item.bytes,
          item.mimeType,
          item.fileName,
        );
      }
    } catch (err) {
      this.callbacks.onNoteMessageFailed({
        messageId: optimistic.id,
        noteId,
        code: err instanceof UploadError ? err.code : "internal",
        message:
          err instanceof Error ? err.message : "Couldn't reach your phone.",
      });
      return { ok: true };
    }
    try {
      await invokeSaveNoteMessage(
        key,
        noteId,
        trimmed,
        prepared.wire,
        replyToMessageId,
      );
    } catch (err) {
      this.callbacks.onNoteMessageFailed({
        messageId: optimistic.id,
        noteId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
    return { ok: true };
  }

  /**
   * Retry a failed note save with the SAME key — the phone's dedup
   * makes the retry safe even if the entry went through before the
   * drop. A no-op when the key is unknown (already reconciled, or
   * from another session). A media save retries with its wire array
   * (the uploads already on the phone are keyed by the same key, so
   * they are not re-uploaded) — without it the retry would save a
   * text-only entry and silently drop the attachments. A reply
   * retry carries the quoted id again (round 71, item 18).
   */
  async retryNoteSave(messageId: string): Promise<void> {
    for (const [key, pending] of this.pendingNoteSaves) {
      if (pending.id !== messageId) continue;
      const media = this.pendingNoteMediaSends.get(key);
      try {
        await invokeSaveNoteMessage(
          key,
          pending.noteId,
          pending.body,
          media?.wire,
          pending.replyToMessageId ?? undefined,
        );
      } catch (err) {
        this.callbacks.onNoteMessageFailed({
          messageId: pending.id,
          noteId: pending.noteId,
          code: "not_connected",
          message:
            err instanceof Error
              ? err.message
              : "Couldn't reach your phone.",
        });
      }
      return;
    }
  }

  /**
   * Drop a pending note save without telling the phone — deleting an
   * optimistic (`local-`) entry, which the phone never stored. A
   * no-op for unknown ids (already reconciled, or from another
   * session). Any ack that still arrives is a no-op too (the key is
   * gone) — the row is already gone from React state.
   */
  dropPendingNoteSave(messageId: string): void {
    for (const [key, pending] of this.pendingNoteSaves) {
      if (pending.id === messageId) {
        this.pendingNoteSaves.delete(key);
        this.pendingNoteMediaSends.delete(key);
        return;
      }
    }
  }

  /**
   * Edit a note entry's text: invoke `edit_note_message` and let the
   * phone answer with `note_message_updated` (the full updated
   * entry) or an `action_result` refusal. No optimistic edit — the
   * phone is the source of truth for the entry's text, so the row
   * only changes when the phone answers. The returned `{ok}` only
   * says whether the frame LEFT. A blank body is refused here.
   */
  async editNoteMessage(
    noteId: string,
    messageId: string,
    body: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const trimmed = body.trim();
    if (trimmed === "") {
      return { ok: false, message: "Write something first." };
    }
    try {
      await invokeEditNoteMessage(noteId, messageId, trimmed);
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    return { ok: true };
  }

  /**
   * Rename a note: invoke `rename_note` — the live `note_updated`
   * push confirms it, an `action_result` refusal reverts the
   * optimistic rename via `onNoteActionReverted`. The returned
   * `{ok}` only says whether the frame LEFT. A blank title is
   * refused here.
   */
  async renameNote(
    noteId: string,
    title: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const name = title.trim();
    if (name === "") {
      return { ok: false, message: "Give your note a name first." };
    }
    try {
      await invokeRenameNote(noteId, name);
    } catch (err) {
      this.callbacks.onNoteActionReverted({
        action: "rename_note",
        noteId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    return { ok: true };
  }

  /**
   * Delete a note (with all its entries): invoke `delete_note` —
   * the live `note_deleted` push confirms it, an `action_result`
   * refusal restores the row via `onNoteActionReverted`. The
   * returned `{ok}` only says whether the frame LEFT.
   */
  async deleteNote(
    noteId: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    try {
      await invokeDeleteNote(noteId);
    } catch (err) {
      this.callbacks.onNoteActionReverted({
        action: "delete_note",
        noteId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    return { ok: true };
  }

  /**
   * Delete one entry from a note: invoke `delete_note_message` —
   * the live `note_message_deleted` push confirms it, an
   * `action_result` refusal restores the row via
   * `onNoteActionReverted`. The returned `{ok}` only says whether
   * the frame LEFT.
   */
  async deleteNoteMessage(
    noteId: string,
    messageId: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    try {
      await invokeDeleteNoteMessage(noteId, messageId);
    } catch (err) {
      this.callbacks.onNoteActionReverted({
        action: "delete_note_message",
        noteId,
        messageId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    return { ok: true };
  }

  /**
   * Set one flag on one note (pin / archive): invoke the note action
   * — the live `note_updated` push confirms it, an `action_result`
   * refusal reverts the optimistic toggle via
   * `onNoteActionReverted`. An invoke failure reverts the same way.
   */
  async setNoteFlag(
    action: NoteFlagAction,
    noteId: string,
    value: boolean,
  ): Promise<void> {
    try {
      await invokeNoteAction(action, noteId, value);
    } catch (err) {
      this.callbacks.onNoteActionReverted({
        action,
        noteId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Fail every pending note save (the socket dropped, so their acks
   * are lost). The entries stay for retry; the app marks the rows
   * failed. Idempotent — the app re-marks the same rows on a
   * repeated call.
   */
  private failPendingNoteSaves(): void {
    for (const optimistic of this.pendingNoteSaves.values()) {
      this.callbacks.onNoteMessageFailed({
        messageId: optimistic.id,
        noteId: optimistic.noteId,
        code: "not_connected",
        message: "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Fail every pending note save (the hub changed — these belong to
   * the old phone and can never ack or reconcile here). The entries
   * go with them: a retry against the new phone would save into a
   * note that may not exist there.
   */
  private failTrackedNoteSaves(): void {
    const pending = [...this.pendingNoteSaves.values()];
    this.pendingNoteSaves.clear();
    this.pendingNoteMediaSends.clear();
    for (const optimistic of pending) {
      this.callbacks.onNoteMessageFailed({
        messageId: optimistic.id,
        noteId: optimistic.noteId,
        code: "hub_changed",
        message:
          "The linked phone changed — this note entry is no longer tracked on this device.",
      });
    }
  }

  // -------------------------------------------------------------------------
  // Phase 2: scheduled messages
  // -------------------------------------------------------------------------

  /**
   * Restore the in-memory schedule maps from the persisted list
   * (App's localStorage records) after a restart — the maps are
   * session-only, so without this a schedule created before the
   * restart can never match its fired message (neither the live push
   * nor the batch check knows the key). A record with an acked
   * `messageId` restores as confirmed, otherwise as pending. Records
   * without a client key (legacy local-only entries) have nothing to
   * match on and are skipped; keys already tracked (a live
   * `scheduleMessage` this session) are left alone.
   *
   * Then REAP: a restored schedule whose send time is already past
   * may have fired while the desktop was away — and the fired
   * message may already sit in the cache, so no future batch will
   * carry it. For each past-due restored schedule, the cache is
   * checked for a matching outgoing message (same conversation, same
   * body, sent within 24h of the send time — WorkManager fires are
   * inexact under doze and can be hours late); a match clears the
   * record via `onScheduleFired`, like a live fire. A false positive
   * needs the same body sent to the same conversation within 24h of
   * the send time while the schedule is still pending — the cost is
   * only a lost desktop cancel (the phone still sends on time), so
   * the window favours clearing the stale entry. Fail-soft per
   * schedule: a DB error leaves that record for the batch check.
   * (A proper `list_scheduled` protocol reconciliation would replace
   * the reap; until then this is the interim answer.)
   */
  async restoreSchedules(records: ScheduledMessage[]): Promise<void> {
    const now = Date.now();
    const reap: {
      key: string;
      conversationId: string;
      body: string;
      sendAt: number;
    }[] = [];
    for (const record of records) {
      const key = record.clientMessageId;
      if (!key) continue;
      if (
        this.pendingSchedules.has(key) ||
        this.confirmedSchedules.has(key)
      ) {
        continue;
      }
      if (record.messageId !== undefined) {
        this.confirmedSchedules.set(key, {
          conversationId: record.conversationId,
          sendAt: record.sendAt,
          messageId: record.messageId,
        });
      } else {
        this.pendingSchedules.set(key, {
          conversationId: record.conversationId,
          body: record.body,
          sendAt: record.sendAt,
        });
      }
      if (record.sendAt <= now) {
        reap.push({
          key,
          conversationId: record.conversationId,
          body: record.body,
          sendAt: record.sendAt,
        });
      }
    }
    for (const item of reap) {
      let fired = false;
      try {
        fired = await hasOutgoingMessage(
          item.conversationId,
          item.body,
          item.sendAt,
          item.sendAt + 24 * 60 * 60 * 1000,
        );
      } catch {
        // The batch check still covers this schedule if its fired
        // message arrives later; a DB error just skips the reap.
      }
      if (!fired) continue;
      this.pendingSchedules.delete(item.key);
      this.confirmedSchedules.delete(item.key);
      this.pendingCancels.delete(item.key);
      this.callbacks.onScheduleFired(item.key);
    }
  }

  /**
   * Schedule a text message through the hub phone: generate the UUID
   * v4 client key, record the pending entry, and invoke
   * `schedule_message`. The key returns to the caller so the local
   * Scheduled-view record can be keyed by it (the ack, a failure, and
   * the fired message all match by key). An invoke failure (the
   * session dropped between the check and the send) drops the pending
   * entry and returns `{ok: false}` — the caller shows the error and
   * creates no record. A retry after a lost ack reuses the SAME key
   * (see `resendPendingSchedules`) — never generate a second key for
   * the same schedule. Text only: scheduled media is out of this
   * phase.
   */
  async scheduleMessage(
    conversationId: string,
    body: string,
    sendAt: number,
  ): Promise<{ ok: true; key: string } | { ok: false; message: string }> {
    const trimmed = body.trim();
    if (trimmed === "") {
      return { ok: false, message: "Write a message first." };
    }
    const key = uuidV4();
    this.pendingSchedules.set(key, {
      conversationId,
      body: trimmed,
      sendAt,
    });
    try {
      await invokeScheduleMessage(conversationId, trimmed, key, sendAt);
    } catch (err) {
      this.pendingSchedules.delete(key);
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    return { ok: true, key };
  }

  /**
   * Cancel a scheduled message through the hub phone: invoke
   * `cancel_scheduled` with the schedule's client key. The entry
   * clears only when the `schedule_cancelled` ack arrives (see
   * `onScheduleCancelled`) — the phone acks idempotently, even for a
   * key it never held, so a cancel of a pending (unacked) schedule or
   * of a record that survived a restart is safe. An invoke failure
   * (the session dropped) returns `{ok: false}` and the caller shows
   * the error and KEEPS the local record — offline, refuse, don't
   * queue: the schedule stays on the phone. A `message_failed`
   * answering the cancel is handled the same way (see
   * `onMessageFailed`): the entry stays, with an error dialog.
   */
  async cancelSchedule(
    clientMessageId: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (clientMessageId === "") {
      return { ok: false, message: "This schedule has no phone record." };
    }
    try {
      await invokeCancelScheduled(clientMessageId);
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    this.pendingCancels.add(clientMessageId);
    return { ok: true };
  }

  /**
   * Cancel a phone-originated scheduled message through the hub phone
   * (round 71, item 19): invoke `cancel_scheduled_by_id` with the
   * phone's scheduled-message row id. The entry clears only when the
   * `schedule_cancelled` ack arrives (see `onScheduleCancelled`) —
   * the phone acks idempotently, even for a row id it never held, so
   * a cancel of a record that survived a restart is safe. An invoke
   * failure (the session dropped) returns `{ok: false}` and the
   * caller shows the error and KEEPS the local record — offline,
   * refuse, don't queue: the schedule stays on the phone. A
   * `message_failed` answering the cancel is handled the same way
   * (see `onMessageFailed`): the entry stays, with an error dialog.
   */
  async cancelScheduleById(
    messageId: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (messageId === "") {
      return { ok: false, message: "This schedule has no phone record." };
    }
    try {
      await invokeCancelScheduledById(messageId);
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    this.pendingCancelsById.add(messageId);
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Slice 4: media sends + attachment requests
  // -------------------------------------------------------------------------

  /**
   * Send a message with media: prepare every staged item against the
   * phone's budget (photos recompressed, GIFs rendition-walked, files
   * as-is, stickers byte-free), build the optimistic row, upload each
   * file in turn, then invoke the extended `send_message`.
   *
   * A budget/prep refusal returns `{ok: false}` BEFORE any optimistic
   * row exists — the composer shows the refusal (the phone's exact
   * words) and the staged items stay put. Once the row exists, every
   * later failure (upload refused, session dropped, send refused)
   * fails the row instead, and the return is `{ok: true}`.
   */
  async sendMedia(
    conversationId: string,
    body: string,
    staged: StagedItem[],
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
    // Round 48 — the conversation's encrypted flag (App looks it
    // up): stamped on the optimistic row so media sent in an
    // encrypted thread renders blue at once (see `send`).
    encrypted = false,
  ): Promise<SendMediaResult> {
    if (staged.length === 0) {
      return { ok: false, message: "Nothing to send." };
    }
    const trimmed = body.trim();
    const prepared = await this.prepareStaged(staged, trimmed, encrypted);
    if (!prepared.ok) return prepared;
    const key = uuidV4();
    // The optimistic row renders the FIRST staged item only (a Message
    // carries one `attachment`) — the reconcile replaces the row with
    // the real message and its full attachment list moments later.
    const optimistic: Message = {
      id: `local-${key}`,
      conversationId,
      body: trimmed,
      isOutgoing: true,
      timestamp: Date.now(),
      status: "sending",
      clientMessageId: key,
      attachment: optimisticAttachment(prepared.items[0]),
      ...(encrypted ? { encrypted: true } : {}),
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
    };
    this.pendingSends.set(key, optimistic);
    this.pendingMediaSends.set(key, {
      conversationId,
      body: trimmed,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      wire: prepared.wire,
      items: prepared.items,
    });
    this.callbacks.onOptimisticMessage(optimistic);
    try {
      for (const item of prepared.items) {
        if (item.bytes === null || item.uploadIndex < 0) continue;
        await this.uploader.upload(
          key,
          item.uploadIndex,
          item.bytes,
          item.mimeType,
          item.fileName,
        );
      }
    } catch (err) {
      const code = err instanceof UploadError ? err.code : "internal";
      this.callbacks.onSendFailed({
        messageId: optimistic.id,
        conversationId,
        code,
        message:
          err instanceof Error ? err.message : "Couldn't reach your phone.",
      });
      return { ok: true };
    }
    try {
      await sendMessage(
        conversationId,
        trimmed,
        key,
        replyToMessageId,
        prepared.wire,
      );
    } catch (err) {
      this.callbacks.onSendFailed({
        messageId: optimistic.id,
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
    return { ok: true };
  }

  /**
   * Prepare every staged item against the phone's budget. The budget
   * runs at send time, not staging time: the per-image share depends
   * on the final text + the full staged set, neither of which is known
   * while staging. (Staging refuses only the always-unfittable case —
   * a non-compressible file over the cap on its own.) GIF sizes are
   * unknown until download, so their check is send-time by necessity.
   */
  private async prepareStaged(
    staged: StagedItem[],
    body: string,
    encrypted = false,
  ): Promise<
    | { ok: true; items: PreparedStaged[]; wire: SendAttachmentWire[] }
    | { ok: false; message: string }
  > {
    const textBytes = utf8ByteLength(body);
    let otherBytes = 0;
    let imageCount = 0;
    // Round B — pack stickers prepare up front: the plain-MMS
    // first-frame conversion decides their send size, and they are
    // non-compressible (never JPEG — transparency), so they take
    // budget like files, not a photo share.
    const preparedPackStickers = new Map<
      number,
      Awaited<ReturnType<typeof preparePackSticker>>
    >();
    for (let i = 0; i < staged.length; i++) {
      const item = staged[i];
      if (item.kind === "sticker" && item.pack) {
        const prepared = await preparePackSticker(item.pack, encrypted);
        if (!prepared.ok) return prepared;
        preparedPackStickers.set(i, prepared);
        otherBytes += prepared.bytes.length;
      }
    }
    for (const item of staged) {
      if (item.kind === "file" || item.kind === "voice") {
        // Non-compressible: served first, never recompressed — a
        // voice clip is AMR in 3GP, already far under the cap.
        otherBytes += item.file.size;
      } else if (item.kind === "sticker") {
        // Built-in stickers carry no bytes and take no budget
        // share; pack stickers were counted above.
      } else imageCount += 1;
    }
    const share =
      imageCount > 0 ? partParImage(textBytes, otherBytes, imageCount) : 0;
    if (imageCount > 0 && share < MIN_IMAGE_BYTES) {
      return { ok: false, message: MMS_CAP_MESSAGE };
    }
    if (imageCount === 0 && textBytes + otherBytes > MMS_PAYLOAD_CAP_BYTES) {
      return { ok: false, message: MMS_CAP_MESSAGE };
    }
    const items: PreparedStaged[] = [];
    const wire: SendAttachmentWire[] = [];
    for (let i = 0; i < staged.length; i++) {
      const item = staged[i];
      if (item.kind === "sticker") {
        if (item.pack) {
          // Round B — a pack sticker uploads its prepared bytes
          // like a photo, plus the pack markers so the phone can
          // apply its sticker send plan (see link.ts). The upload
          // index is the staged position, like every other upload.
          const prepared = preparedPackStickers.get(i);
          if (!prepared || !prepared.ok) {
            return { ok: false, message: MMS_CAP_MESSAGE };
          }
          items.push({
            uploadIndex: i,
            bytes: prepared.bytes,
            sizeBytes: prepared.bytes.length,
            mimeType: prepared.mimeType,
            fileName: prepared.fileName,
            width: prepared.width,
            height: prepared.height,
            previewKind: "sticker",
            previewTitle: item.emoji,
            previewPackSticker: {
              packId: item.pack.packId,
              file: item.pack.file,
            },
          });
          wire.push({
            upload_index: i,
            mime_type: prepared.mimeType,
            file_name: prepared.fileName,
            width: prepared.width,
            height: prepared.height,
            sticker_emoji: item.emoji,
            sticker_pack_id: item.pack.packId,
            sticker_file: item.pack.file,
          });
          continue;
        }
        items.push({
          uploadIndex: -1,
          bytes: null,
          sizeBytes: 0,
          mimeType: "image/png",
          fileName: null,
          width: 512,
          height: 512,
          previewKind: "sticker",
          previewTitle: item.emoji,
        });
        wire.push({ sticker_emoji: item.emoji });
        continue;
      }
      if (item.kind === "file") {
        const bytes = new Uint8Array(await item.file.arrayBuffer());
        const mimeType = item.file.type || "application/octet-stream";
        items.push({
          uploadIndex: i,
          bytes,
          sizeBytes: bytes.length,
          mimeType,
          fileName: item.file.name,
          width: 0,
          height: 0,
          previewKind: "file",
          previewTitle: item.file.name,
        });
        wire.push({
          upload_index: i,
          mime_type: mimeType,
          file_name: item.file.name,
        });
        continue;
      }
      if (item.kind === "voice") {
        // A recorded voice clip: uploads like a file, but the wire
        // carries `duration_ms` so the phone renders a voice bubble
        // (with its duration) instead of a file row — the same
        // metadata the phone's own recordings carry.
        const bytes = new Uint8Array(await item.file.arrayBuffer());
        const mimeType = item.file.type || "audio/3gpp";
        items.push({
          uploadIndex: i,
          bytes,
          sizeBytes: bytes.length,
          mimeType,
          fileName: item.file.name,
          width: 0,
          height: 0,
          previewKind: "file",
          previewTitle: voiceLabel(item.durationMs),
        });
        wire.push({
          upload_index: i,
          mime_type: mimeType,
          file_name: item.file.name,
          duration_ms: item.durationMs,
        });
        continue;
      }
      if (item.kind === "photo") {
        const result = await preparePhoto(item.file, share);
        if (!result.ok) return result;
        const bytes = new Uint8Array(
          await result.photo.blob.arrayBuffer(),
        );
        items.push({
          uploadIndex: i,
          bytes,
          sizeBytes: bytes.length,
          mimeType: result.photo.mimeType,
          fileName: item.file.name,
          width: result.photo.width,
          height: result.photo.height,
          previewUrl: URL.createObjectURL(result.photo.blob),
          previewKind: "photo",
          previewTitle: item.file.name,
        });
        wire.push({
          upload_index: i,
          mime_type: result.photo.mimeType,
          file_name: item.file.name,
          ...(result.photo.width > 0 ? { width: result.photo.width } : {}),
          ...(result.photo.height > 0
            ? { height: result.photo.height }
            : {}),
        });
        continue;
      }
      const result = await prepareGif(item.gif, share);
      if (!result.ok) return result;
      items.push({
        uploadIndex: i,
        bytes: result.gif.bytes,
        sizeBytes: result.gif.bytes.length,
        mimeType: "image/gif",
        fileName: result.gif.fileName,
        width: result.gif.width,
        height: result.gif.height,
        previewUrl: item.gif.downloadUrl,
        previewKind: "gif",
        previewTitle: item.gif.title,
      });
      wire.push({
        upload_index: i,
        mime_type: "image/gif",
        file_name: result.gif.fileName,
        ...(result.gif.width > 0 ? { width: result.gif.width } : {}),
        ...(result.gif.height > 0 ? { height: result.gif.height } : {}),
      });
    }
    // Safety net: the share math should guarantee the total, but a
    // prepared item is trusted only after this check.
    const total =
      textBytes + items.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (total > MMS_PAYLOAD_CAP_BYTES) {
      return { ok: false, message: MMS_CAP_MESSAGE };
    }
    return { ok: true, items, wire };
  }

  /**
   * Request one attachment's bytes (the thread's request-on-render).
   * The metadata comes from the cache; the download manager dedupes
   * and checks the cache before anything goes on the wire. Note
   * attachments resolve from the note cache instead, and download
   * under the namespaced id with encryption at rest (see
   * `noteAttachmentId`).
   */
  async requestAttachment(
    attachmentId: string,
    messageId: string,
    isNote = false,
  ): Promise<void> {
    if (!this.hubId) return;
    const requestKey = `${attachmentId}:${messageId}:${isNote ? "note" : "mms"}`;
    if (this.attachmentRequestsInFlight.has(requestKey)) return;
    this.attachmentRequestsInFlight.add(requestKey);
    try {
      await this.requestAttachmentInner(attachmentId, messageId, isNote);
    } finally {
      this.attachmentRequestsInFlight.delete(requestKey);
    }
  }

  private async requestAttachmentInner(
    attachmentId: string,
    messageId: string,
    isNote = false,
  ): Promise<void> {
    if (!this.hubId) return;
    // Note attachments resolve from the note cache FIRST when the
    // caller knows it is a note: the MMS and note id spaces
    // collide, so an MMS-first lookup can download the wrong
    // file (or nothing) for a note entry whose ids match an MMS
    // row. The download runs under the namespaced id with
    // encryption at rest (see `noteAttachmentId`).
    if (isNote) {
      const noteMessage = await notesDb
        .getNoteMessageById(messageId)
        .catch(() => null);
      const noteAttachment = noteMessage?.syncAttachments?.find(
        (a) => a.id === attachmentId,
      );
      if (!noteAttachment) return;
      this.noteAttachmentIds.add(attachmentId);
      await this.downloader.request(
        this.hubId,
        { ...noteAttachment, id: noteAttachmentId(attachmentId) },
        { note: true },
      );
      return;
    }
    const message = await getMessageById(messageId).catch(() => null);
    const attachment = message?.syncAttachments?.find(
      (a) => a.id === attachmentId,
    );
    if (attachment) {
      await this.downloader.request(this.hubId, attachment);
      return;
    }
    // Not an MMS attachment — try the note cache (callers that
    // cannot tell, e.g. a stale tap, still resolve).
    const noteMessage = await notesDb
      .getNoteMessageById(messageId)
      .catch(() => null);
    const noteAttachment = noteMessage?.syncAttachments?.find(
      (a) => a.id === attachmentId,
    );
    if (!noteAttachment) return;
    this.noteAttachmentIds.add(attachmentId);
    await this.downloader.request(
      this.hubId,
      { ...noteAttachment, id: noteAttachmentId(attachmentId) },
      { note: true },
    );
  }

  /** Tap-to-retry a failed download. */
  retryAttachment(attachmentId: string): void {
    this.downloader.retry(attachmentId);
  }

  /**
   * Fetch-on-open for a note: when a note opens with no cached
   * entries, or an unfinished history, walk its history from the
   * phone (`note_messages_request`) instead of showing an empty
   * thread forever. The fetched entries reach React state through
   * `onNoteThreadMessages` when the walk finishes. A
   * complete-but-empty note walks once per session, a second open
   * mid-walk is a no-op, and offline the request rejects and the
   * fetch stops quietly — the next open retries.
   *
   * A complete note WITH cached entries re-pulls its newest page
   * instead of no-oping (the note-attachment refresh — see
   * `NOTE_ATTACHMENT_REFRESH_DELAY_MS`): the live push can land
   * before an entry's attachments exist on the phone and nothing
   * ever re-sends them, so the cached copy of a recent entry can
   * be missing its files for good — an empty bubble in the thread
   * and nothing in the Files tab. The re-pull heals that on open,
   * whatever device added the attachment and whatever its type;
   * the delayed refresh after a live entry covers the same gap
   * without waiting for a re-open.
   */
  async fetchNoteMessages(noteId: string): Promise<void> {
    if (this.fetchNoteInFlight.has(noteId)) return;
    if (this.refreshNoteInFlight.has(noteId)) return;
    const note = await notesDb.getNote(noteId).catch(() => null);
    if (!note) return;
    if (note.historyComplete) {
      const cached = await notesDb.countNoteMessages(noteId).catch(() => 0);
      if (cached > 0) {
        await this.refreshNoteAttachments(noteId, false);
        return;
      }
    }
    if (this.fetchedNotesThisSession.has(noteId)) return;
    this.fetchNoteInFlight.add(noteId);
    await this.requestFetchNotePage(noteId, note.minSyncedId ?? "0");
  }

  /**
   * Schedule the delayed newest-page re-pull after a live note
   * entry (see `NOTE_ATTACHMENT_REFRESH_DELAY_MS`): the entry's
   * attachments may not exist on the phone yet when its push
   * lands, and the push is the only frame that ever names the
   * entry — the re-pull is how their metadata (every type, every
   * origin device) reaches the thread and the Files tab.
   * Debounced per note: a burst of entries coalesces into one
   * pull after the last, and its reply schedules the one
   * follow-up pull for attachments still being written then.
   */
  private scheduleNoteAttachmentRefresh(noteId: string): void {
    this.clearNoteAttachmentRefreshTimer(noteId);
    const timer = setTimeout(() => {
      this.noteAttachmentRefreshTimers.delete(noteId);
      void this.refreshNoteAttachments(noteId, true);
    }, NOTE_ATTACHMENT_REFRESH_DELAY_MS);
    this.noteAttachmentRefreshTimers.set(noteId, timer);
  }

  /** The follow-up pull, once, for attachments still landing. */
  private scheduleNoteAttachmentRefreshRetry(noteId: string): void {
    this.clearNoteAttachmentRefreshTimer(noteId);
    const timer = setTimeout(() => {
      this.noteAttachmentRefreshTimers.delete(noteId);
      void this.refreshNoteAttachments(noteId, false);
    }, NOTE_ATTACHMENT_REFRESH_RETRY_DELAY_MS);
    this.noteAttachmentRefreshTimers.set(noteId, timer);
  }

  private clearNoteAttachmentRefreshTimer(noteId: string): void {
    const timer = this.noteAttachmentRefreshTimers.get(noteId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.noteAttachmentRefreshTimers.delete(noteId);
    }
  }

  private clearNoteAttachmentRefreshTimers(): void {
    for (const timer of this.noteAttachmentRefreshTimers.values()) {
      clearTimeout(timer);
    }
    this.noteAttachmentRefreshTimers.clear();
  }

  /**
   * Re-pull one note's newest page (`note_messages_request` from
   * the top): the reply batch upserts over the cache — attachment
   * rows included — and pushes the thread into React state (see
   * `onNoteMessagesBatch`). The walk frontier never moves for a
   * refresh: the page is the NEWEST entries, so its minimum says
   * nothing about how far the history walk got. Offline (or
   * mid-sync, when the stream batches own the note) the pull is
   * skipped quietly — the next open re-pulls. `followUp` asks the
   * reply to schedule the one retry pull.
   */
  private async refreshNoteAttachments(
    noteId: string,
    followUp: boolean,
  ): Promise<void> {
    if (this.disposed || !this.connected || this.phase !== "live") return;
    if (this.refreshNoteInFlight.has(noteId)) return;
    this.refreshNoteInFlight.set(noteId, followUp);
    try {
      await invokeRequestNoteMessages(noteId, "0", GAP_FILL_LIMIT);
    } catch {
      // The session dropped before the frame left — the next open
      // re-pulls, so nothing is stranded.
      this.refreshNoteInFlight.delete(noteId);
    }
  }

  /**
   * Fetch-on-open (Fix D): when a thread opens with no cached
   * messages, or an unfinished history, walk its history from the
   * phone (`messages_request`, the gap-fill machinery) instead of
   * showing an empty thread forever. The fetched messages reach
   * React state through `onThreadMessages` when the walk finishes.
   *
   * Only fetches when the thread needs it: a complete thread with
   * cached messages is a no-op, and a complete-but-empty thread
   * (genuinely empty on the phone, or poisoned by an older build's
   * `new_only` marking) fetches once per session. A second open
   * mid-walk is a no-op too. Offline, the request rejects and the
   * fetch stops quietly — no queueing, no error spam; the next open
   * retries.
   */
  async fetchThread(conversationId: string): Promise<void> {
    if (this.fetchInFlight.has(conversationId)) return;
    if (this.fetchedThisSession.has(conversationId)) return;
    const conversations = await listConversations().catch(() => []);
    const conversation = conversations.find(
      (c) => c.id === conversationId,
    );
    if (!conversation) return;
    if (conversation.historyComplete) {
      const cached = await countMessages(conversationId).catch(() => 0);
      // A complete thread whose wire count exceeds the cache is
      // missing messages (e.g. decrypted after an E2E rescue
      // while this desktop was away): the preview updates from
      // the conversation row, but the thread never re-walked.
      // Repair like the round-50 re-walk instead of no-oping.
      if (cached > 0 && (conversation.messageCount ?? 0) <= cached) return;
      if ((conversation.messageCount ?? 0) > cached) {
        if (
          this.repairWalkAlreadyTried(
            conversationId,
            conversation.messageCount ?? 0,
          )
        ) {
          return;
        }
        await setConversationFrontier(conversationId, null, false);
        this.fetchInFlight.add(conversationId);
        await this.requestFetchPage(conversationId, "0");
        return;
      }
    }
    this.fetchInFlight.add(conversationId);
    await this.requestFetchPage(
      conversationId,
      conversation.minSyncedId ?? "0",
    );
  }

  // -------------------------------------------------------------------------
  // Slice 5: contacts (names + avatars)
  // -------------------------------------------------------------------------

  /**
   * Every directory row (one per number), sorted by display name —
   * the group picker's list. A fresh array each call, so the picker
   * can filter it freely; the `onContactsChanged` bump re-renders the
   * app when the directory changes, so the list stays fresh.
   */
  listContacts(): ContactRow[] {
    return this.directory.listAll();
  }

  /**
   * Resolve an address to its contact name, or null (render-time
   * lookup for the participants lists — the detail pane, the thread
   * subtitle). The phone's conversation title stays authoritative
   * for the list + thread header; names resolve only where the phone
   * sends raw addresses.
   */
  resolveContactName(address: string): string | null {
    return this.directory.lookup(address)?.displayName ?? null;
  }

  /**
   * Whether a conversation id is a group, from live frame state
   * (set by `conversation_updated` / `conversation_created`, cleared
   * by `conversation_deleted`). False when unknown — the notification
   * fallback treats an unknown thread as 1:1, which degrades to the
   * sender's name as the title instead of the group name.
   */
  isGroupConversation(conversationId: string): boolean {
    return this.isGroupById.get(conversationId) ?? false;
  }

  /**
   * A contact's avatar as the UI renders it: the cached display URL +
   * the relative path (the Blob-URL fallback). Null when the address
   * has no contact, no photo, or no downloaded file yet — the avatar
   * falls back to initials. The display URL is resolved once per
   * path (on load, or when the download lands).
   */
  avatarFor(address: string): AvatarSource | null {
    const number = this.directory.lookupNumber(address);
    if (number === null) return null;
    const entry = this.directory.get(number);
    if (entry === null || !entry.hasPhoto || entry.avatarLocalPath === null) {
      return null;
    }
    return {
      src: this.avatarUrls.get(number) ?? null,
      path: entry.avatarLocalPath,
      version: entry.photoUpdatedAt,
    };
  }

  /**
   * Request one contact photo (the list / thread / detail
   * request-on-render). A cached photo serves from the local file at
   * once — no hub needed, nothing on the wire — so the list's
   * mount-time requests show cached avatars on app open, before the
   * phone connects. Otherwise (no cached file yet) the request needs
   * the hub: no-op when unknown or photo-less, and a request that
   * arrives before the engine can serve it (no hub yet, or the
   * number not in the directory — the list mounts from the cache
   * while still disconnected) is REMEMBERED, not dropped:
   * `flushPendingAvatars` re-asks it when the hub connects and when
   * the contact snapshot completes. The row effects never re-fire on
   * their own (their deps don't change when the hub connects), so
   * without this the list's avatars would never load in a session
   * (round 3). The download manager dedupes and checks the cache
   * before anything goes on the wire, so a render pass over a long
   * list is safe.
   */
  async requestAvatar(address: string): Promise<void> {
    await this.requestAvatarInner(address, false);
  }

  /**
   * Re-ask every remembered avatar request (see `requestAvatar`).
   * `final` (the snapshot-final flush, against the complete
   * directory) drops addresses the directory still can't resolve
   * and resolved contacts that still have no photo — a later live
   * delta re-requests directly (see `onContactUpdated`), so nothing
   * is lost. A non-final flush (a (re)connect, before the snapshot)
   * keeps unresolvable addresses pending for the snapshot to settle.
   * A flush is also a fresh start for a refused avatar: the failed
   * state clears first, so this flush can actually re-ask — once per
   * connect/snapshot, never per render.
   */
  private async flushPendingAvatars(final: boolean): Promise<void> {
    // TEMP-DIAG: the pending set holds addresses (phone numbers) —
    // counts only, never an address.
    diag(
      "info",
      `avatar flush (${final ? "final" : "reconnect"}): ${this.pendingAvatarRequests.size} pending`,
    );
    if (this.pendingAvatarRequests.size === 0) return;
    for (const address of [...this.pendingAvatarRequests]) {
      const number = this.directory.lookupNumber(address);
      if (number !== null) {
        this.downloader.clearFailed(`${AVATAR_ID_PREFIX}${number}`);
      }
      await this.requestAvatarInner(address, final);
    }
    diag(
      "info",
      `avatar flush done: ${this.pendingAvatarRequests.size} still pending`,
    );
  }

  /**
   * Serve one cached avatar from the local file — no hub needed.
   * `served` when the file is here and the display URL is ready
   * (resolved here when missing, with a re-render so the photo
   * shows at once): a render-time request for a cached photo must
   * not depend on `loadCache` having resolved the URL — a missed
   * resolve there used to leave the photo unrenderable, because the
   * downloader's cache check returns silently, so no later request
   * or flush could ever produce the URL and only a fresh download
   * could. `no-file` when the file is gone or empty (a stale path —
   * the caller falls through to the download path, which clears it
   * and re-downloads when connected). `no-url` when the file is
   * here but its display URL still couldn't resolve — the caller
   * must NOT fall through to the downloader (its own cache check
   * short-circuits silently on the cached file, dropping the
   * request with no notify and no retry — the detail pane's big
   * avatar stayed blank until a navigation re-requested it); the
   * request stays remembered for the next flush to retry instead.
   * One stat per call, the same cost the downloader's cache check
   * already pays on every request.
   */
  private async serveCachedAvatar(
    number: string,
    localPath: string,
  ): Promise<"served" | "no-file" | "no-url"> {
    if (!(await cachedAvatarOk(localPath))) return "no-file";
    if (!this.avatarUrls.has(number)) {
      await this.resolveAvatarUrl(number, localPath);
      if (!this.avatarUrls.has(number)) {
        // TEMP-DIAG: the strand — a cached file whose display URL
        // didn't resolve (the resolve failed, or the path moved
        // mid-resolve). No number, no path in the line.
        diag(
          "info",
          "serveCachedAvatar: cached file but no display URL after resolve — request remembered for the next flush",
        );
        return "no-url";
      }
      this.notifyContactsChanged();
    }
    return "served";
  }

  /** The `requestAvatar` core: serve from the cache, then ask the downloader. */
  private async requestAvatarInner(
    address: string,
    final: boolean,
  ): Promise<void> {
    const number = this.directory.lookupNumber(address);
    // Cache first, before the hub check: a photo already on disk
    // needs no phone, so the list's mount-time requests (which land
    // while still disconnected) show cached avatars on app open
    // instead of waiting on a connect + flush.
    if (number !== null) {
      const cachedEntry = this.directory.get(number);
      if (
        cachedEntry !== null &&
        cachedEntry.hasPhoto &&
        cachedEntry.avatarLocalPath !== null
      ) {
        const served = await this.serveCachedAvatar(
          number,
          cachedEntry.avatarLocalPath,
        );
        if (served === "served") {
          this.pendingAvatarRequests.delete(address);
          return;
        }
        if (served === "no-url") {
          // The file is cached but its display URL didn't resolve —
          // the downloader would silent-return on the cached file
          // (no onReady, no notify), dropping the request with no
          // retry, so the photo stays blank until something
          // re-requests it. Keep it remembered instead: the next
          // flush re-asks it (and the TEMP-DIAG line in
          // serveCachedAvatar says it happened).
          this.pendingAvatarRequests.add(address);
          return;
        }
        // "no-file" (a stale path): fall through to the download
        // path below, which clears it and re-downloads.
      }
    }
    if (!this.hubId) {
      this.pendingAvatarRequests.add(address);
      return;
    }
    if (number === null) {
      if (final) this.pendingAvatarRequests.delete(address);
      else this.pendingAvatarRequests.add(address);
      return;
    }
    const entry = this.directory.get(number);
    if (entry === null || !entry.hasPhoto) {
      if (final) this.pendingAvatarRequests.delete(address);
      else this.pendingAvatarRequests.add(address);
      return;
    }
    this.pendingAvatarRequests.delete(address);
    // A failed download is sticky in the downloader (it refuses to
    // re-ask a failed id) — and this request just deleted the
    // address from the pending set, so no flush would clear it
    // either. A render-time re-request is a fresh attempt: clear
    // the failed state so the retry actually goes out. No storm
    // risk: a failure fires no notify, so no effect re-fires
    // without a navigation or a re-mount — one attempt per user
    // action.
    this.downloader.clearFailed(`${AVATAR_ID_PREFIX}${number}`);
    await this.downloader.requestAvatar(
      this.hubId,
      number,
      entry.avatarLocalPath,
    );
  }

  /**
   * Set one contact's photo from a photo picked here (the detail
   * pane's camera badge): `photoBytes` is the prepared 512 px JPEG
   * (`prepareContactPhoto`). The photo applies LOCALLY first —
   * written to the avatar cache as the contact's local override and
   * shown everywhere at once (detail pane, list, thread header all
   * read the live directory) — and then goes to the phone in one
   * `set_contact_photo` frame, which writes it to the contact. The
   * phone's reply arrives later via `action_result`: success clears
   * any earlier failure for the address, and the phone's photo sync
   * brings the same image back (the version moves, the override
   * clears, no visible change); a refusal keeps the local choice
   * and shows the reason (`onContactPhotoFailed`).
   *
   * Refuses (via the same callback, no local apply) when the address
   * isn't a known contact — there is nothing to attach the photo to
   * — and when the local write fails. A failed invoke (not
   * connected) still keeps the local choice: the phone simply never
   * got the photo, and the user can pick again once reconnected.
   */
  async setContactPhoto(
    address: string,
    photoBytes: Uint8Array,
  ): Promise<void> {
    const number = this.directory.lookupNumber(address);
    if (number === null) {
      this.callbacks.onContactPhotoFailed({
        address,
        code: "unknown_contact",
        message:
          "This number isn't in your contacts on the phone, so there's no contact photo to change.",
      });
      return;
    }
    const entry = this.directory.get(number);
    if (entry === null) {
      this.callbacks.onContactPhotoFailed({
        address,
        code: "unknown_contact",
        message:
          "This number isn't in your contacts on the phone, so there's no contact photo to change.",
      });
      return;
    }
    // The baseline is the phone's photo version at pick time — the
    // stored version already IS the baseline while an override
    // stands, so picking twice keeps the original one.
    const baseline = entry.photoUpdatedAt;
    const hubId = this.hubId;
    if (hubId === null) {
      // No hub yet (never connected this session): the local cache
      // path hangs off the hub id, so there is nowhere to write the
      // photo — and no phone to send it to. The picker stays usable
      // once a hub is known.
      this.callbacks.onContactPhotoFailed({
        address,
        code: "not_connected",
        message:
          "Your phone isn't connected right now — connect it first, then pick the photo again.",
      });
      return;
    }
    let localPath: string;
    try {
      localPath = await localAvatarRelativePath(hubId, number);
      await writeVerifiedFile(localPath, photoBytes);
    } catch {
      this.callbacks.onContactPhotoFailed({
        address,
        code: "internal",
        message: "Couldn't save the photo on this computer — try again.",
      });
      return;
    }
    // Local first: the override + the cached file + the display URL,
    // then one re-render everywhere.
    this.directory.setLocalAvatar(number, localPath, baseline);
    await setContactAvatarPath(number, localPath).catch(() => {});
    await setLocalAvatar(number, baseline).catch(() => {});
    await this.resolveAvatarUrl(number, localPath);
    this.notifyContactsChanged();
    // Then the phone round-trip. A failed invoke (the socket dropped
    // between the pick and the send) keeps the local choice — the
    // failure only explains why the phone doesn't have it yet.
    this.pendingContactPhotos.add(number);
    try {
      await invokeSetContactPhoto(number, base64urlEncode(photoBytes));
    } catch (err) {
      this.pendingContactPhotos.delete(number);
      this.callbacks.onContactPhotoFailed({
        address,
        code: "not_connected",
        message:
          err instanceof Error && err.message !== "not connected"
            ? `Couldn't save the photo on the phone — ${err.message}`
            : "Couldn't save the photo on the phone — your phone isn't connected right now.",
      });
    }
  }

  /**
   * Re-fetch the full contact snapshot without touching messages
   * (Settings retry, or the repair path after a `contacts_error`).
   * A failed invoke (no session) leaves `contactsAvailable` false —
   * the note + Retry stay until a snapshot succeeds, and the next
   * connect's snapshot (inside `sync_request`) repairs it anyway.
   */
  async requestContacts(): Promise<void> {
    this.snapshotContactNumbers = new Set();
    try {
      await invokeRequestContacts();
    } catch {
      // No session — the note stays.
    }
  }

  /**
   * Retry a failed send with the SAME key — the phone's dedup
   * re-dispatches the existing row instead of creating a new one (§3).
   * Works for an optimistic row (still pending) and for a reconciled
   * row (acked, then failed at the radio). Returns false when this
   * session has no key for the message (a phone-sent failure, or a
   * send from before the last restart) — there is nothing safe to
   * retry with. The caller flips the row back to `sending`
   * optimistically; a failed invoke re-marks it failed via
   * `onSendFailed`.
   */
  async retrySend(messageId: string): Promise<boolean> {
    for (const [key, optimistic] of this.pendingSends) {
      if (optimistic.id === messageId) {
        // A media retry re-sends the wire attachments array with the
        // same key: the phone finds its staged upload (or answers
        // `upload_expired`, and the engine re-uploads — see
        // `onMessageFailed`).
        const media = this.pendingMediaSends.get(key);
        return this.reinvoke(
          key,
          messageId,
          optimistic.conversationId,
          optimistic.body,
          optimistic.replyToMessageId ?? undefined,
          media?.wire,
        );
      }
    }
    const reconciled = this.reconciledSends.get(messageId);
    if (reconciled) {
      return this.reinvoke(
        reconciled.key,
        messageId,
        reconciled.conversationId,
        reconciled.body,
        reconciled.replyToMessageId,
      );
    }
    return false;
  }

  private async reinvoke(
    key: string,
    messageId: string,
    conversationId: string,
    body: string,
    replyToMessageId?: string,
    attachments?: SendAttachmentWire[],
  ): Promise<boolean> {
    try {
      await sendMessage(
        conversationId,
        body,
        key,
        replyToMessageId,
        attachments,
      );
      return true;
    } catch (err) {
      this.callbacks.onSendFailed({
        messageId,
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
      return false;
    }
  }

  /**
   * Mark one conversation read on the phone. Coalesced to one in
   * flight per conversation (the phone's markRead is idempotent, so
   * duplicates would be harmless anyway). An invoke failure just
   * clears the flag — the local state stays optimistic and the next
   * sync (or the app's reconnect re-mark of the open thread) corrects
   * it; there is no revert, because the user IS reading the thread.
   */
  async markRead(conversationId: string): Promise<void> {
    if (this.markReadInFlight.has(conversationId)) return;
    this.markReadInFlight.add(conversationId);
    try {
      await invokeMarkRead(conversationId);
    } catch {
      this.markReadInFlight.delete(conversationId);
    }
  }

  /** Mark every conversation read on the phone (same no-revert rule). */
  async markAllRead(): Promise<void> {
    if (this.markAllReadInFlight) return;
    this.markAllReadInFlight = true;
    try {
      await invokeMarkAllRead();
    } catch {
      this.markAllReadInFlight = false;
    }
  }

  /**
   * Round 69, item 3(a) — ask the hub to send one read receipt to
   * this conversation's peer: "everything dated at or before
   * [readUpToMs] has been read" (mobile round 68, the 0x07 data SMS).
   * The phone owns the gating — its own read-receipt toggle, 1:1
   * only, live E2E session — so the desktop sends whenever it marks
   * a 1:1 encrypted thread read (see `App.markThreadRead`), and the
   * phone drops the frame when the gates fail. Best-effort, like
   * `markRead`: a failed invoke leaves the watermark unrecorded, so
   * the next mark-read retries with a newer one. A receipt only goes
   * out when the watermark is higher than the last one sent — opening
   * a thread with nothing new to report sends nothing.
   */
  async sendReadReceipt(
    conversationId: string,
    readUpToMs: number,
  ): Promise<void> {
    const lastSent = this.readReceiptLastSentUpTo.get(conversationId) ?? 0;
    if (readUpToMs <= lastSent) return;
    try {
      await invokeSendReadReceipt(conversationId, readUpToMs);
      this.readReceiptLastSentUpTo.set(conversationId, readUpToMs);
    } catch {
      // Best-effort: the watermark stays unrecorded, so the next
      // mark-read retries with a newer one.
    }
  }

  /**
   * Gap 4b — the group half of `sendReadReceipt`: ask the hub to
   * send one group read receipt to this conversation's members:
   * "everything dated at or before [readUpToMs] has been read"
   * (the phone sends the 0x08 group frame, wave 1). Same
   * watermark dedup as the 1:1 path, on the SAME per-conversation
   * map — a conversation is either 1:1 or a group, never both,
   * so the two sends can never collide on one id, and
   * `getReadReceiptLastSentUpTo` then reflects group sends too.
   * Best-effort, like `sendReadReceipt`: a failed invoke leaves
   * the watermark unrecorded, so the next mark-read retries with
   * a newer one. A receipt only goes out when the watermark is
   * higher than the last one sent — opening a thread with nothing
   * new to report sends nothing.
   */
  async sendGroupReadReceipt(
    conversationId: string,
    readUpToMs: number,
  ): Promise<void> {
    const lastSent = this.readReceiptLastSentUpTo.get(conversationId) ?? 0;
    if (readUpToMs <= lastSent) return;
    try {
      await invokeSendGroupReadReceipt(conversationId, readUpToMs);
      this.readReceiptLastSentUpTo.set(conversationId, readUpToMs);
    } catch {
      // Best-effort: the watermark stays unrecorded, so the next
      // mark-read retries with a newer one.
    }
  }

  /**
   * Gap 13 — the last read-receipt watermark sent for one
   * conversation (0 when none was sent yet). The leave-time
   * receipt gate (`hasNewIncomingSince` in
   * `src/lib/readReceipts.ts`) reads this: a leave receipt only
   * goes out when the thread holds an incoming message newer than
   * the last receipt.
   */
  getReadReceiptLastSentUpTo(conversationId: string): number {
    return this.readReceiptLastSentUpTo.get(conversationId) ?? 0;
  }

  /**
   * Round 70 — send one typing indication to the hub
   * (`typing: true` starts it, `false` stops it; the phone
   * forwards it to the peer as the 0x04/0x05 data SMS). The
   * caller is `TypingSender` (`src/lib/typingSend.ts`), which
   * owns the debounce — this method sends exactly one frame,
   * best-effort like `sendReadReceipt`: a failed invoke is
   * swallowed, and the next heartbeat (START) or idle STOP
   * repairs it. The phone owns the gating (its own toggle,
   * encrypted peer), so the desktop sends whenever the composer
   * holds text on an encrypted thread.
   */
  async sendTyping(conversationId: string, typing: boolean): Promise<void> {
    try {
      await invokeSendTyping(conversationId, typing);
    } catch {
      // Best-effort: a lost START is repaired by the heartbeat, a
      // lost STOP by the next idle STOP — and the peer expires a
      // sender on its own 10s clock anyway.
    }
  }

  /**
   * Gap 2 — send one presence indication to the hub
   * (`viewing: true` while this desktop has the thread open,
   * `false` when it leaves; the phone forwards it to the peer as
   * the 0x06 presence packet / group variant). The caller is
   * `PresenceSender` (`src/lib/presenceSend.ts`), which owns the
   * 20 s heartbeat — this method sends exactly one frame,
   * best-effort like `sendTyping`: a failed invoke is swallowed,
   * and the next heartbeat (VIEWING) or leave STOP repairs it. The
   * phone owns the gating (its own toggle, encrypted peer), so the
   * desktop sends whenever a thread is open, for 1:1 and groups
   * alike — the hub routes by conversation.
   */
  async sendPresence(
    conversationId: string,
    viewing: boolean,
  ): Promise<void> {
    try {
      await invokeSendPresence(conversationId, viewing);
    } catch {
      // Best-effort: a lost VIEWING is repaired by the heartbeat,
      // a lost STOP by the next leave STOP — and the peer expires
      // a viewer on its own 45 s clock anyway.
    }
  }

  /**
   * Set one flag (pin / archive / mute / block) on the phone. The caller
   * toggles optimistically first; if the frame never leaves (no
   * session), the revert fires at once — the phone never saw it, so
   * no ack is coming to revert it.
   */
  async setFlag(
    action: ConversationFlagAction,
    conversationId: string,
    value: boolean,
  ): Promise<void> {
    try {
      await conversationAction(action, conversationId, value);
    } catch (err) {
      this.callbacks.onActionReverted({
        action,
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
    // Round 62, item 14 — archiving marks the conversation read:
    // an archived conversation shows no unread badge anywhere. The
    // phone marks read when it applies the archive (its repository
    // funnel), so this frame is belt-and-braces: it makes the read
    // land even if the archive itself is refused (the conversation
    // then stays read but unarchived, which is the consistent
    // state), and the phone's markRead is idempotent. Unarchiving
    // never touches read state. `markRead` coalesces per
    // conversation, so archiving an open (already-read) thread
    // sends nothing extra.
    if (action === "set_archived" && value) {
      void this.markRead(conversationId);
    }
  }

  /**
   * Round 62 — ask the phone to set one conversation's per-chat
   * accent. The pick is an accent VALUE (a solid `#RRGGBB`, a
   * `gradient:<id>`, or null to clear it back to the default
   * accent) — it is split into the frame's mutually exclusive
   * `color` / `gradient` fields (a gradient sends `color: null`).
   * Same immediate-revert rule as `setFlag`: when the frame never
   * leaves (invoke failure / not connected) the optimistic pick
   * reverts at once instead of waiting for an `action_result`
   * that never comes. A refusal from the phone reverts through
   * `onActionResult`. The applied accent rides back to every
   * session on the `conversation_updated` the row change emits.
   */
  async setChatColor(
    conversationId: string,
    value: string | null,
  ): Promise<void> {
    // Split the accent value into the frame's two fields. An
    // invalid value sends both null (clear) — the same fail-soft
    // rule as the local store, so a corrupt pick can never wedge
    // the sync.
    const parsed = value === null ? null : parseAccentValue(value);
    const color = parsed?.kind === "solid" ? parsed.hex : null;
    const gradient = parsed?.kind === "gradient" ? parsed.id : null;
    try {
      await invokeSetChatColor(conversationId, color, gradient);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_chat_color",
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Round 72 — background sync: send this desktop's background pick
   * to the hub (`set_chat_background` frame). The hub applies it and
   * forwards it to the other linked devices; it answers nothing, and
   * the applied background rides back on the hub's
   * `set_chat_background` echo. Unlike `setChatColor` there is NO
   * revert on failure: the local pick already applied and stays —
   * a background picked while offline stays local-only until
   * re-picked (there is no reconnect re-send, which could clobber a
   * newer phone-side pick). An image pick carries its downscaled
   * bytes; a brightness-only change carries no bytes and the local
   * file is re-read here, so the hub still gets the full frame.
   * A missing image file sends nothing (the local background is
   * broken too — there is nothing to sync).
   */
  async setChatBackground(
    conversationId: string,
    pick: ChatBackgroundPick,
  ): Promise<void> {
    try {
      let color: string | null = null;
      let imageB64: string | null = null;
      let brightness: number | null = null;
      if (pick.kind === "color") {
        color = pick.color;
      } else if (pick.kind === "image") {
        brightness = pick.brightness ?? null;
        let bytes = pick.bytes;
        if (bytes === undefined) {
          try {
            bytes = await readCachedFile(
              chatBackgroundRelativePath(conversationId),
            );
          } catch {
            bytes = undefined;
          }
        }
        if (bytes === undefined) return;
        imageB64 = base64Encode(bytes);
      }
      await invokeSetChatBackground(
        conversationId,
        pick.kind,
        color,
        imageB64,
        brightness,
      );
    } catch {
      // Not connected (or the file read failed): the local pick
      // stays, per the doc above — no revert, no error.
    }
  }

  /**
   * Round 71, group UI — ask the phone to rename a group. The wire
   * field is `custom_name` (see SYNC_PROTOCOL.md). No optimistic
   * change: the new name rides back on the phone's
   * `conversation_updated` echo (and to every linked device), and
   * the hub answers NOTHING either way — so there is no
   * `action_result` to wait for. A blank name is refused here.
   * When the frame never leaves (invoke failure / not connected)
   * the refusal reports at once via `onActionReverted` instead of
   * waiting for an answer that never comes.
   */
  async renameConversation(
    conversationId: string,
    name: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const trimmed = name.trim();
    if (trimmed === "") {
      return { ok: false, message: "Give the group a name first." };
    }
    try {
      await invokeRenameConversation(conversationId, trimmed);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "rename_conversation",
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    return { ok: true };
  }

  /**
   * Ask the phone to mute or unmute a whole category. Same
   * immediate-revert rule as `setFlag`: when the frame never leaves
   * (invoke failure / not connected) the optimistic toggle reverts at
   * once instead of waiting for an `action_result` that never comes.
   * A refusal from the phone reverts through `onActionResult`.
   */
  async setCategoryMuted(
    category: MessageCategory,
    muted: boolean,
  ): Promise<void> {
    try {
      await invokeSetCategoryMuted(category, muted);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_category_muted",
        category,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Ask the phone to set the maps provider, carrying the write
   * marker. Unlike `setCategoryMuted`, a frame that never leaves
   * (invoke failure / not connected) does NOT revert at once: the
   * pick stays pending locally, and the next `maps_provider`
   * frame — which arrives after every sync — resolves it by the
   * markers (`resolveMapsProviderSync` returns "push" while the
   * local marker is newer), so a pick made offline propagates on
   * reconnect instead of being lost. A refusal from the phone
   * reverts through `onActionResult`, like any other write-back.
   */
  async setMapsProvider(
    provider: MapsProvider,
    updatedAt: number,
  ): Promise<void> {
    try {
      await invokeSetMapsProvider(provider, updatedAt);
    } catch (err) {
      // No revert: the local value + marker stay pending (see
      // above). The failure is still logged, so a broken invoke
      // does not go silently unnoticed.
      diag(
        "warn",
        `set_maps_provider failed to send: ${err instanceof Error ? err.message : "not connected"}`,
      );
    }
  }

  /**
   * Mark a 1:1 peer's safety number verified (or clear the
   * verification) on the phone. Same immediate-revert rule as
   * `setFlag`: when the frame never leaves (invoke failure / not
   * connected) the optimistic toggle reverts at once instead of
   * waiting for an `action_result` that never comes. A refusal
   * from the phone reverts through `onActionResult`.
   */
  async setE2eVerified(address: string, verified: boolean): Promise<void> {
    try {
      await invokeSetE2eVerified(address, verified);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_e2e_verified",
        address,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * GAP 12-desktop — ask the phone to flip one Encryption-settings
   * toggle (`set_encryption_setting`, answered with `action_result`
   * and confirmed by the hub re-sending the full
   * `encryption_settings` frame). `setting` is one of the four
   * snapshot field names; `value` is the new state. Same
   * immediate-revert rule as `setE2eVerified`: when the frame never
   * leaves (invoke failure / not connected) the optimistic toggle
   * reverts at once instead of waiting for an `action_result` that
   * never comes. A refusal from the phone (including
   * `unknown_setting`) reverts through `onActionResult`. This gap
   * is the surface only — it does NOT gate the desktop's own
   * senders on these toggles.
   */
  async setEncryptionSetting(
    setting: EncryptionSettingKey,
    value: boolean,
  ): Promise<void> {
    try {
      await invokeSetEncryptionSetting(setting, value);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_encryption_setting",
        setting,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Round 73 follow-up — ask the phone to change one
   * Display-settings value (`set_display_setting`, answered with
   * `action_result` and confirmed by the hub re-sending the full
   * `display_settings` frame). `setting` is one of the three
   * snapshot field names; `value` is the new state — a boolean for
   * the two toggles, `1 | 2` for `preview_lines`. Same
   * immediate-revert rule as `setEncryptionSetting`: when the frame
   * never leaves (invoke failure / not connected) the optimistic
   * change reverts at once instead of waiting for an
   * `action_result` that never comes. A refusal from the phone
   * (including `unknown_setting`) reverts through `onActionResult`.
   * One setting, one in-flight write at most.
   */
  async setDisplaySetting(
    setting: DisplaySettingKey,
    value: boolean | 1 | 2,
  ): Promise<void> {
    try {
      await invokeSetDisplaySetting(setting, value);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_display_setting",
        setting,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Round 74 — profile sync: ask the hub to change the phone's
   * OWN profile (the desktop Settings screen's display-name
   * edit or avatar pick): the display name (≤ 50 chars, null
   * clears it) + the 96 px thumbnail as base64, or null to
   * leave the avatar unchanged. Same immediate-revert rule as
   * `setDisplaySetting`: when the frame never leaves (invoke
   * failure / not connected) the optimistic change reverts at
   * once instead of waiting for an `action_result` that never
   * comes. A refusal from the phone reverts through
   * `onActionResult`. There is no "clear avatar" in this frame
   * — the desktop's remove-avatar writes through the phone's
   * Settings today.
   */
  async setProfile(
    displayName: string | null,
    avatarBase64: string | null,
  ): Promise<void> {
    try {
      await invokeSetProfile(displayName, avatarBase64);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_profile",
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Ask the phone to re-probe a 1:1 peer for Relay E2E (the desktop
   * can't send SMS — the probe is the phone's job). No optimistic
   * change to revert, but a frame that never leaves still reports
   * through `onActionReverted`, so the app can say so instead of
   * leaving the tap silent. A refusal from the phone reports the
   * same way, through `onActionResult`. `method` is the box's
   * popup choice (standard = data-SMS probe, alternate = regular-
   * SMS RLYH: probe); an older phone build ignores it and runs a
   * standard probe.
   */
  async retryE2eProbe(
    address: string,
    method: E2eProbeMethod = "standard",
  ): Promise<void> {
    try {
      await invokeRetryE2eProbe(address, method);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "retry_e2e_probe",
        address,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * React to a message on the phone (`emoji: null` removes the
   * reaction). Same immediate-revert rule as `setFlag`.
   */
  async setReaction(
    conversationId: string,
    messageId: string,
    emoji: string | null,
  ): Promise<void> {
    try {
      await invokeSetReaction(conversationId, messageId, emoji);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_reaction",
        conversationId,
        messageId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Pin a message in its thread on the phone (`messageId: null`
   * unpins). Same immediate-revert rule as `setFlag`.
   */
  async setPinnedMessage(
    conversationId: string,
    messageId: string | null,
  ): Promise<void> {
    try {
      await invokeSetPinnedMessage(conversationId, messageId);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_pinned_message",
        conversationId,
        ...(messageId !== null ? { messageId } : {}),
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Drop an optimistic (`local-`) send the user deleted before its
   * ack — no frame yet (the hub may never have stored it). If the
   * ack / live push / batch still brings the real row, it is
   * deleted-for-me on the hub and never shown, so the delete does
   * not resurrect. A no-op for unknown ids.
   */
  dropPendingSend(messageId: string): void {
    for (const [key, pending] of this.pendingSends) {
      if (pending.id !== messageId) continue;
      this.pendingSends.delete(key);
      this.pendingMediaSends.delete(key);
      this.droppedSendKeys.add(key);
      while (this.droppedSendKeys.size > 200) {
        const oldest = this.droppedSendKeys.values().next().value;
        if (oldest === undefined) break;
        this.droppedSendKeys.delete(oldest);
      }
      return;
    }
  }

  /** A dropped send landed anyway: delete it for me, never show it. */
  private async discardDroppedSend(message: Message): Promise<void> {
    if (message.clientMessageId !== undefined) {
      this.droppedSendKeys.delete(message.clientMessageId);
    }
    this.tombstoneMessage(message.id);
    await invokeDeleteMessage(message.id, "me").catch(() => {});
  }

  /**
   * Edit one of the user's own encrypted text messages. Optimistic
   * in the cache (new body + Edited marker at once, revision bumped
   * so a stale batch cannot overwrite it); the hub confirms with
   * `message_updated` (authoritative body / `edited_at` /
   * `edit_revision`) or refuses with `action_result`, which
   * restores the backup here and reverts React via
   * `onActionReverted`. An invoke failure (frame never left)
   * restores the cache and returns `{ok: false}` instead — the
   * caller reverts React and keeps the composer open, like a note
   * edit. The returned `{ok}` only says whether the frame LEFT.
   */
  async editMessage(
    message: Message,
    body: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const trimmed = body.trim();
    if (trimmed === "") {
      return { ok: false, message: "Write something first." };
    }
    if (!this.pendingEdits.has(message.id)) {
      this.pendingEdits.set(message.id, message);
    }
    await updateMessageFields(message.id, {
      body: trimmed,
      editedAt: Date.now(),
      editRevision: (message.editRevision ?? 0) + 1,
    }).catch(() => {});
    await this.refreshPreviewAfterChange(message.conversationId, {
      timestamp: message.timestamp,
      previousBody: message.body,
    });
    try {
      await invokeEditMessage(message.id, trimmed);
    } catch (err) {
      await this.restorePendingEdit(message.id);
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    return { ok: true };
  }

  /**
   * Delete one message (`me`: the user's own devices only;
   * `everyone`: also the peer — own encrypted text only, the hub
   * validates). Optimistic: the cache row goes at once and the id
   * is tombstoned, so an in-flight batch/push cannot resurrect it;
   * the attachment FILES stay until the hub confirms
   * (`message_deleted` / `action_result` ok), so a refusal can
   * restore the row with its media intact. A refusal restores the
   * cache here and reverts React via `onActionReverted`; an invoke
   * failure restores and returns `{ok: false}` for the caller.
   */
  async deleteMessage(
    message: Message,
    scope: DeleteMessageScope,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (this.pendingDeletes.has(message.id)) return { ok: true };
    this.tombstoneMessage(message.id);
    const dbAttachments = await deleteMessageRow(message.id).catch(() => []);
    // Merge the in-memory attachment paths too — a row the cache
    // never held still has files to clean up on confirmation.
    const attachments = [...dbAttachments];
    for (const attachment of message.syncAttachments ?? []) {
      if (!attachments.some((a) => a.id === attachment.id)) {
        attachments.push({ id: attachment.id, localPath: attachment.localPath });
      }
    }
    this.pendingDeletes.set(message.id, { message, attachments });
    for (const attachment of message.syncAttachments ?? []) {
      this.downloader.cancelDownload(attachment.id);
    }
    await this.refreshPreviewAfterChange(message.conversationId, {
      timestamp: message.timestamp,
      previousBody: message.body,
    });
    try {
      await invokeDeleteMessage(message.id, scope);
    } catch (err) {
      await this.restorePendingDelete(message.id);
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      };
    }
    return { ok: true };
  }

  /** Tombstone a deleted id (bounded FIFO — see the field comment). */
  private tombstoneMessage(messageId: string): void {
    this.deletedMessageIds.add(messageId);
    while (this.deletedMessageIds.size > 2000) {
      const oldest = this.deletedMessageIds.values().next().value;
      if (oldest === undefined) break;
      this.deletedMessageIds.delete(oldest);
    }
  }

  /** Restore an optimistic edit's cache row from its backup. */
  private async restorePendingEdit(messageId: string): Promise<void> {
    const backup = this.pendingEdits.get(messageId);
    this.pendingEdits.delete(messageId);
    if (backup === undefined) return;
    await updateMessageFields(messageId, {
      body: backup.body,
      editedAt: backup.editedAt ?? null,
      editRevision: backup.editRevision ?? null,
      e2eMessageId: backup.e2eMessageId ?? null,
    }).catch(() => {});
    await this.refreshPreviewAfterChange(backup.conversationId, {
      timestamp: backup.timestamp,
      previousBody: "",
    });
  }

  /** Restore an optimistic delete's cache row from its backup. */
  private async restorePendingDelete(messageId: string): Promise<void> {
    const pending = this.pendingDeletes.get(messageId);
    this.pendingDeletes.delete(messageId);
    this.deletedMessageIds.delete(messageId);
    if (pending === undefined) return;
    const pathById = new Map(
      pending.attachments.map((a) => [a.id, a.localPath]),
    );
    const restored: Message = {
      ...pending.message,
      ...(pending.message.syncAttachments !== undefined
        ? {
            syncAttachments: pending.message.syncAttachments.map((a) => ({
              ...a,
              localPath: pathById.get(a.id) ?? a.localPath,
            })),
          }
        : {}),
    };
    await upsertMessages([restored]).catch(() => {});
    await this.refreshPreviewAfterChange(restored.conversationId, {
      timestamp: restored.timestamp,
      previousBody: "",
    });
  }

  /**
   * The hub confirmed a delete this desktop asked for: the cached
   * attachment files (and their thumbnails) go now, and React
   * drops the row (idempotent — it already left optimistically).
   * False when nothing was pending (the `message_deleted` push
   * confirmed it first).
   */
  private async confirmPendingDelete(messageId: string): Promise<boolean> {
    const pending = this.pendingDeletes.get(messageId);
    if (pending === undefined) return false;
    this.pendingDeletes.delete(messageId);
    await this.deleteCachedAttachmentFiles(
      pending.attachments
        .map((a) => a.localPath)
        .filter((path): path is string => path !== null && path !== ""),
    );
    this.callbacks.onMessageDeleted(
      pending.message.conversationId,
      messageId,
      (pending.message.syncAttachments ?? []).map((a) => a.id),
    );
    return true;
  }

  /** Remove cached attachment bytes + their persistent thumbnails. */
  private async deleteCachedAttachmentFiles(paths: string[]): Promise<void> {
    for (const path of paths) {
      await deleteAttachmentFile(path).catch(() => {});
      await deleteAttachmentFile(thumbnailPathFor(path)).catch(() => {});
    }
  }

  /**
   * Recompute the stored conversation preview after its latest
   * message was edited/deleted (see `previewAfterMessageChange`).
   * The hub's `conversation_updated` echo overwrites this with its
   * own preview whenever it lands.
   */
  private async refreshPreviewAfterChange(
    conversationId: string,
    changed: { timestamp: number; previousBody: string },
  ): Promise<void> {
    const conversation = await getConversation(conversationId).catch(
      () => null,
    );
    if (conversation === null) return;
    const messages = await listMessages(conversationId).catch(() => []);
    const preview = previewAfterMessageChange(
      messages,
      changed,
      conversation.lastMessage,
      conversation.lastMessageAt,
    );
    if (preview !== null) {
      await updateConversationPreview(
        conversationId,
        preview.lastMessage,
        preview.lastMessageAt,
      ).catch(() => {});
    }
  }

  private async ready(): Promise<boolean> {
    if (!this.initPromise) return false;
    return this.initPromise;
  }

  private resetRun(): void {
    this.imported = 0;
    this.total = 0;
    this.maxStoredId = this.syncState?.globalLastMessageId ?? "0";
    this.maxStoredNoteId = this.syncState?.noteLastMessageId ?? "0";
    this.snapshotIds = new Set();
    this.snapshotNoteIds = new Set();
    this.snapshotContactNumbers = new Set();
    this.gapFillQueue = [];
    this.gapFillActive = false;
    this.noteGapFillQueue = [];
    this.noteGapFillActive = false;
  }

  private setUi(
    phase: SyncPhase,
    progress: SyncProgress | null,
    error: SyncErrorInfo | null,
  ): void {
    this.phase = phase;
    this.progress = progress;
    this.error = error;
    this.callbacks.onSyncUi({
      phase,
      progress,
      error,
      hubId: this.hubId,
      isDefaultSms: this.isDefaultSms,
      contactsAvailable: this.contactsAvailable,
      contactsError: this.contactsError,
      isDelta: this.runIsDelta,
    });
  }

  private setProgress(imported: number, total: number): void {
    this.imported = imported;
    this.total = total;
    this.progress = { imported, total };
    this.callbacks.onSyncUi({
      phase: this.phase,
      progress: this.progress,
      error: this.error,
      hubId: this.hubId,
      isDefaultSms: this.isDefaultSms,
      contactsAvailable: this.contactsAvailable,
      contactsError: this.contactsError,
      isDelta: this.runIsDelta,
    });
  }

  private async startSyncRequest(
    mode: SyncMode,
    sinceMessageId: string,
  ): Promise<void> {
    this.runMode = mode;
    this.runIsDelta = sinceMessageId !== "0";
    this.resetRun();
    this.setUi("syncing", { imported: 0, total: 0 }, null);
    try {
      // Round 36: the note cursor rides along — note messages live
      // in their own id space, so the hub needs their own cursor
      // for the delta path. The stored state is the authority (a
      // first sync has none — "0").
      await startSync(
        mode,
        sinceMessageId,
        this.syncState?.noteLastMessageId ?? "0",
      );
      // The request is out: from here the cache is being written by
      // this hub — record it as the owner, so a later connect to
      // another hub wipes instead of mixing (see `handleConnection`).
      // Only on success: a refused request writes nothing.
      if (this.hubId) saveCacheHubId(this.hubId);
    } catch (err) {
      // The session dropped between the connected event and the
      // request; the reconnect re-triggers the sync, and Retry works
      // too. Stay in `error` so the dialog says so instead of hanging.
      this.setUi("error", null, {
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone. It will retry when the connection comes back.",
      });
    }
  }

  private enqueue(payload: unknown): void {
    // Chain onto the queue so frames process strictly in arrival order
    // — a later batch must never overwrite an earlier batch's frontier.
    this.queue = this.queue.then(() => this.dispatch(payload));
  }

  private async dispatch(payload: unknown): Promise<void> {
    if (this.disposed || !isRecord(payload)) return;
    const type = asString(payload.type, "");
    try {
      switch (type) {
        case "sync_started":
          await this.onSyncStarted(payload);
          break;
        case "conversations":
          await this.onConversations(payload);
          break;
        case "messages_batch":
          await this.onMessagesBatch(payload);
          break;
        case "sync_complete":
          await this.onSyncComplete();
          break;
        case "message_new":
          await this.onMessageNew(payload);
          break;
        case "message_updated":
          await this.onMessageUpdated(payload);
          break;
        case "message_deleted":
          await this.onMessageDeleted(payload);
          break;
        case "conversation_updated":
          await this.onConversationUpdated(payload);
          break;
        case "conversation_deleted":
          await this.onConversationDeleted(payload);
          break;
        case "conversation_created":
          await this.onConversationCreated(payload);
          break;
        case "notes":
          await this.onNotes(payload);
          break;
        case "note_messages_batch":
          await this.onNoteMessagesBatch(payload);
          break;
        case "note_message_ids":
          await this.onNoteMessageIds(payload);
          break;
        case "note_new":
          await this.onNoteNew(payload);
          break;
        case "note_updated":
          await this.onNoteUpdated(payload);
          break;
        case "note_deleted":
          await this.onNoteDeleted(payload);
          break;
        case "note_message_new":
          await this.onNoteMessageNew(payload);
          break;
        case "note_message_deleted":
          await this.onNoteMessageDeleted(payload);
          break;
        case "note_message_updated":
          await this.onNoteMessageUpdated(payload);
          break;
        case "note_created":
          await this.onNoteCreated(payload);
          break;
        case "note_message_saved":
          await this.onNoteMessageSaved(payload);
          break;
        case "note_message_failed":
          await this.onNoteMessageFailed(payload);
          break;
        case "category_mutes":
          this.onCategoryMutes(payload);
          break;
        case "custom_categories":
          this.onCustomCategoriesFrame(payload);
          break;
        case "maps_provider":
          this.onMapsProviderFrame(payload);
          break;
        case "e2e_safety_numbers":
          await this.onE2eSafetyNumbers(payload);
          break;
        case "e2e_notices":
          await this.onE2eNotices(payload);
          break;
        case "sync_error":
          this.onSyncError(payload);
          break;
        case "hub_status":
          this.onHubStatus(payload);
          break;
        case "contacts":
          await this.onContacts(payload);
          break;
        case "contact_updated":
          await this.onContactUpdated(payload);
          break;
        case "contact_deleted":
          await this.onContactDeleted(payload);
          break;
        case "contacts_error":
          this.onContactsError(payload);
          break;
        case "message_sent":
          await this.onMessageSent(payload);
          break;
        case "message_failed":
          await this.onMessageFailed(payload);
          break;
        case "message_scheduled":
          this.onMessageScheduled(payload);
          break;
        case "schedule_cancelled":
          this.onScheduleCancelled(payload);
          break;
        case "action_result":
          await this.onActionResult(payload);
          break;
        case "attachment_chunk":
          await this.onAttachmentChunk(payload);
          break;
        case "attachment_error":
          this.onAttachmentError(payload);
          break;
        case "attachment_upload_ready":
          this.onUploadReady(payload);
          break;
        case "attachment_upload_done":
          this.onUploadDone(payload);
          break;
        case "attachment_upload_error":
          this.onUploadError(payload);
          break;
        case "incoming_call":
          this.onIncomingCall(payload);
          break;
        case "call_state":
          this.onCallState(payload);
          break;
        case "typing":
          this.onTyping(payload);
          break;
        case "presence":
          this.onPresence(payload);
          break;
        case "presence_snapshot":
          this.onPresenceSnapshot(payload);
          break;
        case "encryption_settings":
          this.onEncryptionSettings(payload);
          break;
        case "display_settings":
          this.onDisplaySettings(payload);
          break;
        case "vault_pin":
          this.onVaultPinSettings(payload);
          break;
        case "own_profile":
          this.onOwnProfile(payload);
          break;
        case "peer_profiles":
          this.onPeerProfiles(payload);
          break;
        case "sticker_packs":
          await this.onStickerPacks(payload);
          break;
        case "sticker_pack_file_chunk":
          await this.onStickerPackFileChunk(payload);
          break;
        case "sticker_pack_file_error":
          // A pack file the phone could not serve: the sticker
          // keeps its emoji placeholder; the next snapshot
          // re-requests it. Nothing user-facing to do.
          break;
        case "scheduled_messages":
          this.onPhoneSchedulesSnapshot(payload);
          break;
        case "scheduled_message_new":
          this.onPhoneScheduleNew(payload);
          break;
        case "scheduled_message_cancelled":
          this.onPhoneScheduleCancelledLive(payload);
          break;
        case "set_chat_background":
          await this.onChatBackground(payload);
          break;
        case "dial_result":
          this.onDialResult(payload);
          break;
        case "end_call_result":
          this.onEndCallResult(payload);
          break;
        case "error":
          // The phone's generic error frame (Rust forwards it) — an
          // older phone answers `create_conversation` with "unknown
          // message type". Fails an in-flight create; anything else
          // ignores it (it is not a sync error — the sync UI stays).
          this.onHubError(payload);
          break;
        default:
          // Unknown future type: ignore.
          break;
      }
    } catch (err) {
      // TEMP-DIAG: log the real failure. Before this the catch had
      // no diag line at all, so a mid-run throw was invisible except
      // for the dialog it flashed — the thrown value (a string for
      // Tauri invoke rejections, which carry no Error message) was
      // swallowed entirely.
      diag(
        "error",
        `sync dispatch failed (${type}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      // A failed batch must not kill the engine — but while a sync
      // run is in progress, a failed mid-run frame is not a failed
      // run: the run continues (later frames still land, and
      // `sync_complete` still finishes it), and a failed messages
      // batch is re-requested by gap-fill (its frontier never
      // advanced past the durable write). Surfacing the error dialog
      // here flashes it until `sync_complete` clears it a moment
      // later — so mid-run, only a failure OF the completion itself
      // is terminal and shows. Outside a run (a live push, gap-fill)
      // the error shows as before.
      if (this.phase === "syncing" && type !== "sync_complete") return;
      this.setUi("error", null, {
        code: "internal",
        message:
          err instanceof Error
            ? err.message
            : "Something went wrong while saving the synced messages.",
      });
    }
  }

  private async onSyncStarted(payload: Record<string, unknown>): Promise<void> {
    const mode = asString(payload.mode, this.runMode);
    this.runMode = mode === "new_only" ? "new_only" : "full";
    // Every sync reports whether the hub app is the phone's default
    // SMS app. A missing field (an older phone build) leaves the
    // status unknown — never a false banner.
    if (typeof payload.hub_is_default_sms === "boolean") {
      this.isDefaultSms = payload.hub_is_default_sms;
    }
    // Every sync also reports the phone's tunnel address, when its
    // tunnel is up — the backend stores it, so the phone stays
    // reachable when it is out and no scan can find it. A missing
    // field (an older phone build, or no tunnel right now) reports
    // nothing: the stored address is never cleared on absent.
    if (
      typeof payload.hub_tunnel_ip === "string" &&
      payload.hub_tunnel_ip !== ""
    ) {
      this.noteTunnelIp(payload.hub_tunnel_ip);
    }
    // Full mode counts messages; `new_only` streams no messages, so it
    // counts conversations instead (else the dialog would sit at
    // "0 of N messages" and then complete).
    this.total =
      this.runMode === "new_only"
        ? asNumber(payload.total_conversations, 0)
        : asNumber(payload.total_messages, 0);
    this.setProgress(0, this.total);
    if (this.runMode === "new_only" && this.syncState) {
      // The "now" cursor: everything up to the server's current max id
      // is history we chose not to pull.
      this.syncState = {
        ...this.syncState,
        globalLastMessageId: asString(payload.cursor_message_id, "0"),
        // Round 36: the note "now" cursor — same rule, own id space.
        noteLastMessageId: asString(payload.cursor_note_message_id, "0"),
      };
      this.maxStoredId = this.syncState.globalLastMessageId;
      this.maxStoredNoteId = this.syncState.noteLastMessageId ?? "0";
      await saveSyncState(this.syncState);
    }
  }

  private async onConversations(payload: Record<string, unknown>): Promise<void> {
    const raw = Array.isArray(payload.conversations)
      ? payload.conversations
      : [];
    const batch = raw
      .filter(isRecord)
      .map((c) => mapWireConversation(c, this.directory))
      .filter((c): c is Conversation => c !== null);
    if (batch.length > 0) {
      await upsertConversations(batch);
      for (const c of batch) {
        this.snapshotIds.add(c.id);
        this.isGroupById.set(c.id, c.isGroup);
      }
      // The list is known now even if loadCache hasn't run:
      // live presence frames route on it (Kristin 2026-12-04).
      this.conversationsLoaded = true;
      if (this.runMode === "new_only") {
        this.setProgress(this.imported + batch.length, this.total);
      }
    }
    if (!asBool(payload.has_more)) {
      // Snapshot complete: drop local conversations the phone no
      // longer has, then refresh the list from the cache. New rows
      // stay incomplete (`history_complete` defaults to 0): a
      // `new_only` run streams no messages, so marking them complete
      // would strand never-walked threads empty forever — gap-fill
      // only queues incomplete conversations, and the next FULL run's
      // gap-fill is what walks them.
      // An empty snapshot never prunes a non-empty cache: a
      // malformed/partial run after a crash must not wipe the
      // list (Kristin 2026-12-04: reopened to no conversations).
      if (this.snapshotIds.size > 0) {
        await pruneConversations([...this.snapshotIds]);
      }
      this.callbacks.onConversations(await listConversations());
    }
  }

  // -------------------------------------------------------------------------
  // Round 36: notes — snapshot + batch handlers (mirror onConversations /
  // onMessagesBatch; the note snapshot streams after `conversations`,
  // before `messages_batch`)
  // -------------------------------------------------------------------------

  private async onNotes(payload: Record<string, unknown>): Promise<void> {
    const raw = Array.isArray(payload.notes) ? payload.notes : [];
    const batch = raw
      .filter(isRecord)
      .map((n) => mapWireNote(n))
      .filter((n): n is Note => n !== null);
    if (batch.length > 0) {
      await notesDb.upsertNotes(batch);
      recordNotePlacements(batch);
      for (const n of batch) this.snapshotNoteIds.add(n.id);
    }
    if (!asBool(payload.has_more)) {
      // Snapshot complete: drop local notes the phone no longer has,
      // then refresh the list from the cache. New rows stay
      // incomplete (`history_complete` defaults to 0) — same rule as
      // conversations: a `new_only` run streams no note messages, so
      // gap-fill on the next FULL run is what walks them.
      if (this.snapshotNoteIds.size > 0) {
        await notesDb.pruneNotes([...this.snapshotNoteIds]);
        pruneNotePlacements(this.snapshotNoteIds);
      }
      // Round 50 backups: a synced note claims its restored twin
      // (same title + created-at) — the phone is the source of
      // truth, so the restored copy goes (rows + files) and the
      // phone's row + gap-fill supply the content.
      await this.mergeRestoredNoteTwins();
      this.callbacks.onNotes(
        applyNotePlacements(await notesDb.listNotes()),
      );
    }
  }

  /**
   * Round 50 backups — drop restored notes the phone's snapshot
   * just claimed by twin (same title + created-at; see
   * `findRestoredNoteTwins`). The phone's row is the source of
   * truth; the restored copy's rows go with its cached attachment
   * files (a plain `deleteNote` would orphan them). No-op when
   * nothing was restored — the common case costs one list read per
   * snapshot.
   */
  private async mergeRestoredNoteTwins(): Promise<void> {
    const cached = await notesDb.listNotes();
    const restored = cached.filter((n) => n.restored === true);
    if (restored.length === 0) return;
    const synced = cached.filter((n) => n.restored !== true);
    const twins = findRestoredNoteTwins(synced, restored);
    for (const twin of twins) {
      const paths = await notesDb
        .getNoteAttachmentPaths(twin.id)
        .catch(() => []);
      await notesDb.deleteNote(twin.id);
      for (const path of paths) {
        await deleteAttachmentFile(path).catch(() => {});
      }
    }
  }

  private async onNoteMessagesBatch(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const noteId = asString(payload.note_id, "");
    if (noteId === "") return;
    const raw = Array.isArray(payload.messages) ? payload.messages : [];
    const batch = raw
      .filter(isRecord)
      .map((m) => mapWireNoteMessage(m))
      .filter((m): m is NoteMessage => m !== null);
    // Every mapped attachment id joins the note-attachment set, so
    // chunk frames route before any download starts.
    for (const m of batch) {
      for (const a of m.syncAttachments ?? []) {
        this.noteAttachmentIds.add(a.id);
      }
    }
    const hasMore = asBool(payload.has_more);
    const isGapFillReply =
      this.noteGapFillActive && this.noteGapFillQueue[0] === noteId;
    const isFetchReply = this.fetchNoteInFlight.has(noteId);
    // A newest-page attachment refresh (see
    // `refreshNoteAttachments`): its batch upserts like any other
    // — attachments included — then pushes the thread into React
    // state so the healed entries render (and reach the Files
    // tab) without a re-open. It never moves the walk frontier
    // (the newest page says nothing about the history walk), and
    // the first delayed pull's reply schedules the one follow-up.
    const refreshFollowUp = this.refreshNoteInFlight.get(noteId);
    const isRefreshReply = refreshFollowUp !== undefined;
    if (isRefreshReply) this.refreshNoteInFlight.delete(noteId);
    if (batch.length > 0) {
      // Round 71, item 18 — resolve reply quotes before the durable
      // write, like `resolveQuotes` in `onMessagesBatch`: the snapshot
      // rides the in-memory rows to React; the cache keeps the id.
      await this.resolveNoteQuotes(batch);
      await notesDb.upsertNoteMessages(batch);
      // The cursor advances only after the durable write (§7).
      for (const m of batch) {
        this.maxStoredNoteId = maxId(this.maxStoredNoteId, m.id);
      }
      const minId = batch.reduce(
        (min, m) => (compareIds(m.id, min) < 0 ? m.id : min),
        batch[0].id,
      );
      // A stream batch only advances the walk when it is a gap-fill
      // reply, a fetch-on-open reply, or the run is a fresh full sync
      // — same rule as `onMessagesBatch`: in a delta run the phone
      // sends only new entries with `has_more: false`, and neither
      // the frontier nor the complete flag may move. A refresh
      // reply never advances it either (see above) — unless a walk
      // for the same note is genuinely in flight alongside it, in
      // which case the walk's own rules below still run.
      if (
        (isGapFillReply || isFetchReply || !this.runIsDelta) &&
        !(isRefreshReply && !isGapFillReply && !isFetchReply)
      ) {
        await notesDb.setNoteFrontier(noteId, minId, !hasMore);
      }
      if (isGapFillReply) {
        if (hasMore) {
          const nextBefore = asString(payload.next_before_id, minId);
          await this.requestNotePage(noteId, nextBefore);
        } else {
          this.noteGapFillQueue.shift();
          await this.pumpNoteGapFill();
        }
      }
      if (isFetchReply) {
        if (hasMore) {
          if (!isGapFillReply) {
            const nextBefore = asString(payload.next_before_id, minId);
            await this.requestFetchNotePage(noteId, nextBefore);
          }
        } else {
          this.fetchNoteInFlight.delete(noteId);
          this.fetchedNotesThisSession.add(noteId);
          await this.pushNoteThread(noteId);
        }
      }
      if (isRefreshReply) {
        await this.pushNoteThread(noteId);
        if (refreshFollowUp) {
          this.scheduleNoteAttachmentRefreshRetry(noteId);
        }
      }
    } else {
      // An empty page means there is nothing more to walk for this
      // note — treat it as complete even if `has_more` is set. Except
      // in a delta run, where an empty stream batch says nothing
      // about the unfinished walk — leave the frontier alone and let
      // gap-fill finish it. An empty fetch-on-open reply IS the end
      // of the walk, so it completes the note even in a delta run.
      // An empty refresh reply says nothing about the walk either
      // (the note may simply have no entries yet) — frontier alone.
      if (
        (isGapFillReply || isFetchReply || !this.runIsDelta) &&
        !(isRefreshReply && !isGapFillReply && !isFetchReply)
      ) {
        await notesDb.setNoteFrontier(noteId, null, true);
      }
      if (isGapFillReply) {
        this.noteGapFillQueue.shift();
        await this.pumpNoteGapFill();
      }
      if (isFetchReply) {
        this.fetchNoteInFlight.delete(noteId);
        this.fetchedNotesThisSession.add(noteId);
        await this.pushNoteThread(noteId);
      }
    }
  }

  private async onMessagesBatch(payload: Record<string, unknown>): Promise<void> {
    const conversationId = asString(payload.conversation_id, "");
    if (conversationId === "") return;
    const raw = Array.isArray(payload.messages) ? payload.messages : [];
    const isGroup = this.isGroupById.get(conversationId) ?? false;
    const batch = raw
      .filter(isRecord)
      .map((m) => mapWireMessage(m, isGroup, this.directory))
      .filter((m): m is Message => m !== null);
    // A page fetched before a delete landed can still carry the
    // deleted row — it must never resurrect. The cursor/frontier
    // below still advance over the whole page.
    const storedBatch = batch.filter(
      (m) =>
        !this.deletedMessageIds.has(m.id) &&
        (m.clientMessageId === undefined ||
          !this.droppedSendKeys.has(m.clientMessageId)),
    );
    for (const m of batch) {
      if (
        m.clientMessageId !== undefined &&
        this.droppedSendKeys.has(m.clientMessageId)
      ) {
        await this.discardDroppedSend(m);
      }
    }
    if (batch.length > 0) {
      await this.resolveQuotes(storedBatch);
      await upsertMessages(storedBatch);
      // A batch can carry a fired scheduled message (the schedule
      // fired while the desktop was away): clear its local record
      // like the live push does.
      this.noteFiredSchedules(storedBatch);
      // A batch can carry the real row for an own-sent media message
      // (the sync refresh after a send): link its staged files instead
      // of re-downloading them.
      for (const m of storedBatch) await this.linkStagedFiles(m);
      // The cursor advances only after the durable write (§7).
      for (const m of batch) {
        this.maxStoredId = maxId(this.maxStoredId, m.id);
      }
      const minId = batch.reduce(
        (min, m) => (compareIds(m.id, min) < 0 ? m.id : min),
        batch[0].id,
      );
      const hasMore = asBool(payload.has_more);
      const isGapFillReply =
        this.gapFillActive && this.gapFillQueue[0] === conversationId;
      const isFetchReply = this.fetchInFlight.has(conversationId);
      // Round 35 — sticky: a stream batch (a delta run's new
      // messages, or a fresh full sync's pages) folds its messages
      // through the receive-time rule, oldest first — a batch is one
      // page, so its own order is newest-first and the fold must
      // sort. Gap-fill / fetch-on-open pages skip the fold (their
      // pages arrive oldest-last, so the fold would mis-order); the
      // walk-complete backfill below is their authority, and
      // `sync_complete` re-checks everything.
      if (!isGapFillReply && !isFetchReply) {
        const chronological = [...storedBatch].sort(
          (a, b) =>
            a.timestamp - b.timestamp || compareIds(a.id, b.id),
        );
        await this.applyStickyForMessages(conversationId, chronological);
      }
      // A stream batch only advances the walk when it is a gap-fill
      // reply, a fetch-on-open reply, or the run is a fresh full sync.
      // In a delta run the phone sends only new messages with
      // `has_more: false` — neither the frontier nor the complete flag
      // may move, or an unfinished history would be marked complete
      // (and a finished one needlessly re-walked). Gap-fill finishes
      // unfinished walks after `sync_complete`. A fetch-on-open reply
      // is an explicit walk from the stored frontier, so it always
      // advances — even in a delta run.
      if (isGapFillReply || isFetchReply || !this.runIsDelta) {
        await setConversationFrontier(conversationId, minId, !hasMore);
      }
      if (this.runMode !== "new_only") {
        this.setProgress(this.imported + batch.length, this.total);
      }
      // Gap-fill walks one conversation at a time, oldest page first.
      if (isGapFillReply) {
        if (hasMore) {
          const nextBefore = asString(payload.next_before_id, minId);
          await this.requestPage(conversationId, nextBefore);
        } else {
          this.gapFillQueue.shift();
          // Round 35 — the walk is complete: older history may have
          // filled the backfill window, so recompute this
          // conversation's sticky value from its cached messages.
          await this.backfillStickyCategory(conversationId);
          // Render the repaired thread without a restart:
          // gap-fill upserts used to fix SQLite while the
          // open thread stayed stale.
          await this.pushThread(conversationId);
          await this.pumpGapFill();
        }
      }
      // Fetch-on-open walks the same way, but never shares gap-fill's
      // queue (unshifting would strand the in-flight page's reply —
      // it would no longer match the queue head). When gap-fill is
      // already walking this conversation its branch requests the
      // next page; the fetch just waits for the final page and then
      // pushes the thread into React state.
      if (isFetchReply) {
        if (hasMore) {
          if (!isGapFillReply) {
            const nextBefore = asString(payload.next_before_id, minId);
            await this.requestFetchPage(conversationId, nextBefore);
          }
        } else {
          this.fetchInFlight.delete(conversationId);
          this.fetchedThisSession.add(conversationId);
          // Round 35 — the walk is complete: older history may have
          // filled the backfill window, so recompute this
          // conversation's sticky value from its cached messages.
          await this.backfillStickyCategory(conversationId);
          await this.pushThread(conversationId);
        }
      }
    } else {
      // An empty page means there is nothing more to walk for this
      // conversation — treat it as complete even if `has_more` is set
      // (a page with rows would have carried them). Except in a delta
      // run, where an empty stream batch says nothing about the
      // unfinished walk — leave the frontier alone and let gap-fill
      // finish it. An empty fetch-on-open reply IS the end of the
      // walk (the phone had nothing before the frontier), so it
      // completes the conversation even in a delta run.
      const isGapFillReply =
        this.gapFillActive && this.gapFillQueue[0] === conversationId;
      const isFetchReply = this.fetchInFlight.has(conversationId);
      if (isGapFillReply || isFetchReply || !this.runIsDelta) {
        await setConversationFrontier(conversationId, null, true);
      }
      if (isGapFillReply) {
        this.gapFillQueue.shift();
        await this.pumpGapFill();
      }
      if (isFetchReply) {
        this.fetchInFlight.delete(conversationId);
        this.fetchedThisSession.add(conversationId);
        await this.pushThread(conversationId);
      }
    }
  }

  /**
   * Round 50 — repair re-walk, sync-run half: after a sync run, a
   * COMPLETE conversation whose wire `message_count` exceeds its
   * cached messages is missing messages the desktop never received
   * — the phone re-filed them here from another conversation (a
   * group repair re-parents old ids, below the walk frontier, so no
   * live push or delta ever carries them and gap-fill skips the
   * complete thread). Reset the frontier to "0" (a FULL re-walk:
   * reparented ids interleave anywhere in the id range) so the
   * gap-fill below re-walks the thread; the upserts move the
   * messages. A wire count BELOW the cached count is a phone-side
   * deletion, never a trigger. `new_only` runs never reach here
   * (their snapshot rows stay incomplete by design).
   */
  /**
   * Whether a repair re-walk for this conversation at this wire
   * count already ran (or is running) this session. Records the
   * attempt when it returns false. A mismatch that survives a
   * full walk — the wire count includes rows this cache never
   * holds — would otherwise re-walk the whole thread on every
   * sync and conversation update; an HD thread's walk re-upserts
   * hundreds of chunk rows and froze the desktop. A changed wire
   * count is new evidence and allows one more walk.
   */
  private repairWalkAlreadyTried(
    conversationId: string,
    wireCount: number,
  ): boolean {
    if (this.repairWalkTriedAtCount.get(conversationId) === wireCount) {
      return true;
    }
    this.repairWalkTriedAtCount.set(conversationId, wireCount);
    return false;
  }

  private async resetRepairMismatches(
    conversations: Conversation[],
    allMessages: Record<string, Message[]>,
  ): Promise<void> {
    for (const conversation of conversations) {
      if (!conversation.historyComplete) continue;
      const cached = allMessages[conversation.id]?.length ?? 0;
      if (
        (conversation.messageCount ?? 0) > cached &&
        !this.repairWalkAlreadyTried(
          conversation.id,
          conversation.messageCount ?? 0,
        )
      ) {
        await setConversationFrontier(conversation.id, null, false);
      }
    }
  }

  private async onSyncComplete(): Promise<void> {
    if (this.syncState) {
      this.syncState = {
        ...this.syncState,
        globalLastMessageId: this.maxStoredId,
        noteLastMessageId: this.maxStoredNoteId,
        initialSyncDone: true,
        lastSyncAt: Date.now(),
      };
      await saveSyncState(this.syncState);
    }
    this.setUi("live", null, null);
    // Full refresh from the cache, then fill any incomplete history.
    // Round 35 — the sticky backfill runs BEFORE the refresh, so the
    // emitted list already carries the recomputed values.
    const conversations = await listConversations().catch(async () => {
      // One retry: a crash can leave SQLite locked briefly, and
      // a failed launch load otherwise shows an empty list until
      // the next sync (Kristin 2026-12-04).
      await new Promise((resolve) => setTimeout(resolve, 500));
      return listConversations();
    });
    const allMessages = await listAllMessages().catch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return listAllMessages();
    });
    this.callbacks.onConversations(
      await this.backfillStickyCategories(conversations, allMessages),
    );
    // The cache keeps only `replyToMessageId` — re-resolve the quote
    // snapshots before handing the list to the UI, or no quote
    // renders (not even "Message unavailable"). `listAllMessages`
    // returns a per-conversation record; flattening for resolution
    // still mutates the same message objects the record holds.
    await this.resolveQuotes(Object.values(allMessages).flat());
    this.callbacks.onMessages(allMessages);
    // Round 36: the notes refresh rides the same completion — the
    // snapshot + batches already landed, so the cache is the truth.
    this.callbacks.onNotes(
      applyNotePlacements(await notesDb.listNotes()),
    );
    const allNoteMessages = await notesDb.listAllNoteMessages();
    await this.resolveNoteQuotes(Object.values(allNoteMessages).flat());
    this.callbacks.onNoteMessages(allNoteMessages);
    // `new_only` fetches no history by choice — there is nothing to
    // gap-fill. Its snapshot rows stay incomplete, so a later FULL
    // run's gap-fill walks them then.
    if (this.runMode !== "new_only") {
      await this.resetRepairMismatches(conversations, allMessages);
      await this.startGapFill();
      await this.startNoteGapFill();
    }
  }

  /**
   * A fired scheduled message clears its local Scheduled-view record:
   * the message now lives in the thread. Matches on the client key
   * the phone stamps on the produced message (`clientMessageId`).
   * Shared by the live `message_new` path and the batch path, so a
   * schedule that fires while the desktop is away clears when the
   * sync batch lands — not only when the live push arrives.
   */
  private noteFiredSchedules(messages: Message[]): void {
    for (const message of messages) {
      if (
        message.clientMessageId !== undefined &&
        (this.pendingSchedules.has(message.clientMessageId) ||
          this.confirmedSchedules.has(message.clientMessageId))
      ) {
        this.pendingSchedules.delete(message.clientMessageId);
        this.confirmedSchedules.delete(message.clientMessageId);
        // The schedule fired, so a cancel in flight for it is moot —
        // a late `message_failed` must not surface as a cancel error.
        this.pendingCancels.delete(message.clientMessageId);
        this.callbacks.onScheduleFired(message.clientMessageId);
      }
    }
  }

  /**
   * Round 35 — sticky category, receive-time update. Folds `messages`
   * (chronological, oldest first — the caller sorts) through the
   * receive-time rule for one conversation: an incoming message
   * classifies its FULL body and updates the stored value; an
   * outgoing message clears it (the user replied — the conversation
   * un-sticks). Contacts and groups never store a value. A changed
   * value is persisted and pushed to React state, so the tab list
   * re-files at once. No-op when the conversation row is missing
   * (the `sync_complete` backfill covers it once the row lands).
   */
  private async applyStickyForMessages(
    conversationId: string,
    messages: Message[],
  ): Promise<void> {
    const row = await getConversation(conversationId).catch(() => null);
    if (!row || row.isGroup) return;
    if (this.directory.isContact(row.addresses ?? [])) return;
    const sender = row.phoneNumber ?? row.addresses?.[0] ?? null;
    let stored = row.stickyCategory ?? null;
    let changed = false;
    for (const message of messages) {
      if (message.isOutgoing) {
        if (stored !== null) {
          stored = null;
          changed = true;
        }
        continue;
      }
      const fresh = classifyMessage(message.body, sender, false, false);
      const next = updateStickyCategory(stored, fresh);
      if (next !== stored) {
        stored = next;
        changed = true;
      }
    }
    if (!changed) return;
    await setStickyCategory(conversationId, stored);
    const updated = await getConversation(conversationId).catch(() => null);
    if (!updated) return;
    this.callbacks.onConversationUpsert({
      ...updated,
      isContact: this.directory.isContact(updated.addresses ?? []),
    });
  }

  /**
   * Round 35 — sticky backfill over the cached conversations: each
   * stranger 1:1's sticky value is recomputed from its cached
   * messages (see `computeStickyCategory`) and persisted when it
   * differs. Returns the list with the new values applied, so the
   * caller can emit it directly. Runs on `sync_complete` (the safety
   * net for everything in the cache — delta batches and history
   * pages arrive newest-first, so the receive-time fold cannot be
   * trusted across pages) and on the launch load. Idempotent: after
   * the first run nothing changes and no writes happen. A
   * conversation whose sender is now a contact heals here too:
   * `computeStickyCategory` returns null for contacts, clearing a
   * value stored while the directory was empty.
   */
  private async backfillStickyCategories(
    conversations: Conversation[],
    allMessages: Record<string, Message[]>,
  ): Promise<Conversation[]> {
    const next = [...conversations];
    for (let i = 0; i < next.length; i++) {
      const conversation = next[i];
      if (conversation.isGroup) continue;
      const isContact = this.directory.isContact(
        conversation.addresses ?? [],
      );
      const sender =
        conversation.phoneNumber ?? conversation.addresses?.[0] ?? null;
      const computed = computeStickyCategory(
        allMessages[conversation.id] ?? [],
        sender,
        isContact,
        false,
      );
      if (computed === (conversation.stickyCategory ?? null)) continue;
      await setStickyCategory(conversation.id, computed);
      next[i] = { ...conversation, stickyCategory: computed };
    }
    return next;
  }

  /**
   * Round 35 — sticky backfill for one conversation, after a
   * gap-fill / fetch-on-open walk completes: older history can fill
   * the backfill window (a promo more than 10 cached incoming
   * messages back), and the walk's own pages never touch the sticky
   * value (their pages arrive oldest-last, so the receive-time fold
   * would mis-order). A changed value is persisted and pushed to
   * React state.
   */
  private async backfillStickyCategory(
    conversationId: string,
  ): Promise<void> {
    const row = await getConversation(conversationId).catch(() => null);
    if (!row || row.isGroup) return;
    const isContact = this.directory.isContact(row.addresses ?? []);
    const sender = row.phoneNumber ?? row.addresses?.[0] ?? null;
    const computed = computeStickyCategory(
      await listMessages(conversationId),
      sender,
      isContact,
      false,
    );
    if (computed === (row.stickyCategory ?? null)) return;
    await setStickyCategory(conversationId, computed);
    this.callbacks.onConversationUpsert({
      ...row,
      stickyCategory: computed,
      isContact,
    });
  }

  private async onMessageNew(payload: Record<string, unknown>): Promise<void> {
    if (!isRecord(payload.message)) return;
    const conversationId = asString(payload.message.conversation_id, "");
    const isGroup = this.isGroupById.get(conversationId) ?? false;
    const message = mapWireMessage(payload.message, isGroup, this.directory);
    if (!message) return;
    if (this.deletedMessageIds.has(message.id)) {
      // Deleted before this push landed — never resurrect it. The
      // cursor still advances past it.
      this.maxStoredId = maxId(this.maxStoredId, message.id);
      await this.persistCursor();
      // A send reconcile for the deleted row drops its optimistic
      // row instead of stranding it as "sending".
      if (
        message.clientMessageId !== undefined &&
        this.pendingSends.has(message.clientMessageId)
      ) {
        const optimistic = this.pendingSends.get(message.clientMessageId);
        this.pendingSends.delete(message.clientMessageId);
        this.pendingMediaSends.delete(message.clientMessageId);
        if (optimistic !== undefined) {
          this.callbacks.onMessageDeleted(
            optimistic.conversationId,
            optimistic.id,
            [],
          );
        }
      }
      return;
    }
    if (
      message.clientMessageId !== undefined &&
      this.droppedSendKeys.has(message.clientMessageId)
    ) {
      await this.discardDroppedSend(message);
      this.maxStoredId = maxId(this.maxStoredId, message.id);
      await this.persistCursor();
      return;
    }
    await this.resolveQuotes([message]);
    // A fired scheduled message: clear the local Scheduled-view
    // record — the message now lives in the thread. Unlike a send
    // reconcile there is no optimistic row to replace, so the message
    // continues down the normal path below (cache + live push).
    this.noteFiredSchedules([message]);
    // A live push for a message this desktop sent: reconcile the
    // optimistic row instead of appending a second row. The reconcile
    // delivers the full row (signed body, server date) via
    // `onSendReconciled`, so the `onMessageNew` callback is skipped —
    // the row is already in React state.
    if (
      message.clientMessageId !== undefined &&
      this.pendingSends.has(message.clientMessageId)
    ) {
      await this.reconcileSend(message.clientMessageId, message);
      return;
    }
    await upsertMessages([message]);
    this.maxStoredId = maxId(this.maxStoredId, message.id);
    await this.persistCursor();
    // Round 35 — sticky: the live message's full body updates the
    // conversation's stored category (an outgoing message clears
    // it), so the tab list re-files without waiting for a sync. A
    // live push for this desktop's own send takes the reconcile
    // path above and never reaches here — `reconcileSend` clears
    // the sticky value there instead.
    await this.applyStickyForMessages(message.conversationId, [message]);
    // A live push can carry the real row for an own-sent media message
    // whose ack already reconciled: link its staged files before React
    // renders it, so the row shows the local media at once.
    await this.linkStagedFiles(message);
    this.bumpLastSeenFromMessage(message, isGroup);
    this.callbacks.onMessageNew(message);
  }

  /**
   * An incoming live message bumps the sender's last-seen to the
   * message timestamp, forward-only (`bumpLastSeenForward`): the
   * sender was plainly active then, even if no VIEWING heartbeat
   * reached this desktop. 1:1 keys on the conversation, a group
   * on the member (canonical sender, like the presence frames).
   * Outgoing messages never bump — our own send says nothing
   * about the peer. Display stays gated on the conversation
   * being encrypted (ThreadView header); the stored value is
   * kept either way so it is there if the thread encrypts.
   */
  private bumpLastSeenFromMessage(message: Message, isGroup: boolean): void {
    if (message.isOutgoing) return;
    if (isGroup) {
      const sender = message.address ?? "";
      if (sender === "") return;
      let members = this.groupPresenceByConversation.get(
        message.conversationId,
      );
      if (members === undefined) {
        members = new Map<string, number>();
        this.groupPresenceByConversation.set(message.conversationId, members);
      }
      if (
        bumpLastSeenForward(
          members,
          canonicalSender(sender),
          message.timestamp,
        )
      ) {
        this.persistPresence();
        this.emitGroupPresenceChanged();
      }
      return;
    }
    if (
      bumpLastSeenForward(
        this.presenceByConversation,
        message.conversationId,
        message.timestamp,
      )
    ) {
      this.persistPresence();
      this.emitPresenceChanged();
    }
  }

  private async onMessageUpdated(payload: Record<string, unknown>): Promise<void> {
    const messageId = asString(payload.message_id, "");
    const conversationId = asString(payload.conversation_id, "");
    if (messageId === "" || conversationId === "") return;
    // A deleted message stays deleted — a late update for it (an
    // edit that raced the delete) must not resurrect the row.
    if (this.deletedMessageIds.has(messageId)) return;
    const patch: MessageFieldPatch & {
      reaction?: string | null;
    } = {};
    if (typeof payload.status === "string") {
      patch.status = STATUS_MAP[payload.status] ?? "sent";
    }
    // The phone omits a null `reaction` on encode, so a removal is
    // signalled by its own flag — `reaction_removed: true` clears the
    // reaction (null → the column is cleared by updateMessageFields).
    // Round 54 — the author rides with the reaction: a set carries
    // the hub's author (absent = the hub user's own or unknown — both
    // read as the frame says), a removal clears the author with the
    // emoji. An author-only frame (no reaction change) cannot occur —
    // the hub only sends the author when the reaction changes — but
    // if one ever arrives, the stored author is left alone.
    if (payload.reaction_removed === true) {
      patch.reaction = null;
      patch.reactionBy = null;
      patch.reactionIsOwn = false;
    } else if ("reaction" in payload) {
      patch.reaction = asStringOrNull(payload.reaction);
      patch.reactionBy = asStringOrNull(payload.reaction_by);
      patch.reactionIsOwn = payload.reaction_is_own === true;
    }
    // Round 69, item 3(a) — the phone stamps `read_at` on a message
    // when its first receipt lands (mobile round 68): the bubble's
    // status becomes Read with the first-read time. The phone sends
    // this on `message_updated` — the `read` flag alone never meant
    // "peer read it" for an outgoing message, so `read_at` is the
    // signal, not `read`. Only the first receipt is kept: the phone
    // never rewrites an earlier `read_at`, and neither does this
    // patch (a later frame carries the same value).
    if (typeof payload.read_at === "number") {
      patch.readAt = payload.read_at;
      patch.status = "read";
    } else if (
      patch.status === "sending" ||
      patch.status === "sent" ||
      patch.status === "delivered"
    ) {
      // Read is monotonic: a late carrier "delivered" frame can
      // land after the read receipt (peer already reacted, mobile
      // shows Read) and must not demote the stored status back.
      const existing = await getMessageById(messageId).catch(() => null);
      if (
        existing !== null &&
        existing.isOutgoing &&
        (existing.status === "read" ||
          (existing.readAt !== undefined && existing.readAt !== null))
      ) {
        patch.status = "read";
        if (existing.readAt !== undefined && existing.readAt !== null) {
          patch.readAt = existing.readAt;
        }
      }
    }
    if (typeof payload.read === "boolean") patch.read = payload.read;
    if (typeof payload.starred === "boolean") patch.starred = payload.starred;
    // E2E edit: the frame may carry the new body / edited_at /
    // edit_revision / e2e_message_id (an edit from the peer, the
    // phone, another linked device — or the confirmation of this
    // desktop's own edit). A lower revision than the stored one is
    // stale and its edit fields are dropped, unless it confirms an
    // edit this desktop has in flight (the optimistic revision was
    // a guess; the hub's word wins).
    const existingBeforeEdit =
      typeof payload.body === "string" ||
      typeof payload.edited_at === "number" ||
      typeof payload.edit_revision === "number" ||
      typeof payload.e2e_message_id === "string"
        ? await getMessageById(messageId).catch(() => null)
        : null;
    const incomingRevision =
      typeof payload.edit_revision === "number"
        ? payload.edit_revision
        : null;
    const staleEdit =
      incomingRevision !== null &&
      existingBeforeEdit !== null &&
      existingBeforeEdit.editRevision !== undefined &&
      existingBeforeEdit.editRevision !== null &&
      incomingRevision < existingBeforeEdit.editRevision &&
      !this.pendingEdits.has(messageId);
    if (!staleEdit) {
      if (typeof payload.body === "string") patch.body = payload.body;
      if (typeof payload.edited_at === "number") {
        patch.editedAt = payload.edited_at;
      }
      if (incomingRevision !== null) patch.editRevision = incomingRevision;
      if (
        typeof payload.e2e_message_id === "string" &&
        payload.e2e_message_id !== ""
      ) {
        patch.e2eMessageId = payload.e2e_message_id;
      }
    }
    if (Object.keys(patch).length === 0) return;
    await updateMessageFields(messageId, patch);
    if (patch.body !== undefined || patch.editedAt !== undefined) {
      // This desktop's own edit is confirmed (or superseded by a
      // newer one) — the backup has done its job.
      this.pendingEdits.delete(messageId);
      if (existingBeforeEdit !== null) {
        await this.refreshPreviewAfterChange(conversationId, {
          timestamp: existingBeforeEdit.timestamp,
          previousBody: existingBeforeEdit.body,
        });
      }
    }
    this.callbacks.onMessageUpdated(conversationId, messageId, {
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.readAt !== undefined ? { readAt: patch.readAt } : {}),
      ...(patch.reaction !== undefined
        ? {
            reaction: patch.reaction ?? undefined,
            reactionBy: patch.reactionBy ?? undefined,
            reactionIsOwn: patch.reactionIsOwn,
          }
        : {}),
      ...(patch.read !== undefined ? { read: patch.read } : {}),
      ...(patch.starred !== undefined ? { starred: patch.starred } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
      ...(patch.editedAt !== undefined
        ? { editedAt: patch.editedAt, edited: patch.editedAt !== null }
        : {}),
      ...(patch.editRevision !== undefined
        ? { editRevision: patch.editRevision }
        : {}),
      ...(patch.e2eMessageId !== undefined
        ? { e2eMessageId: patch.e2eMessageId }
        : {}),
    });
  }

  /**
   * A message was deleted on the hub (`message_deleted` — delete
   * for me from another of the user's devices, delete for everyone
   * by either side). The cache row, its attachment rows + files,
   * and any in-flight download go; the id is tombstoned so an
   * in-flight batch/push cannot resurrect it; React drops the row
   * via `onMessageDeleted`. Idempotent: the echo of this desktop's
   * own delete finds the row already gone and only cleans up.
   */
  private async onMessageDeleted(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const messageId = asString(payload.message_id, "");
    const conversationId = asString(payload.conversation_id, "");
    if (messageId === "" || conversationId === "") return;
    this.tombstoneMessage(messageId);
    this.pendingEdits.delete(messageId);
    const existing = await getMessageById(messageId).catch(() => null);
    const attachments = await deleteMessageRow(messageId).catch(() => []);
    const pending = this.pendingDeletes.get(messageId);
    this.pendingDeletes.delete(messageId);
    const attachmentIds = [
      ...new Set([
        ...attachments.map((a) => a.id),
        ...(existing?.syncAttachments ?? []).map((a) => a.id),
        ...(pending?.message.syncAttachments ?? []).map((a) => a.id),
      ]),
    ];
    for (const attachmentId of attachmentIds) {
      this.downloader.cancelDownload(attachmentId);
    }
    await this.deleteCachedAttachmentFiles(
      [
        ...attachments.map((a) => a.localPath),
        ...(pending?.attachments.map((a) => a.localPath) ?? []),
      ].filter(
        (path): path is string => path !== null && path !== "",
      ),
    );
    const changed = existing ?? pending?.message;
    if (changed !== undefined && changed !== null) {
      await this.refreshPreviewAfterChange(conversationId, {
        timestamp: changed.timestamp,
        previousBody: changed.body,
      });
    }
    this.callbacks.onMessageDeleted(
      conversationId,
      messageId,
      attachmentIds,
    );
  }

  private async onConversationUpdated(
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!isRecord(payload.conversation)) return;
    const conversation = mapWireConversation(payload.conversation, this.directory);
    if (!conversation) return;
    await upsertConversations([conversation]);
    this.isGroupById.set(conversation.id, conversation.isGroup);
    this.callbacks.onConversationUpsert(conversation);
    // `unread: 0` IS the read-state signal: the phone marked the whole
    // conversation read, so the desktop marks its cached messages read.
    if (conversation.unread === 0) {
      await markConversationRead(conversation.id);
      this.callbacks.onConversationRead(conversation.id);
    }
    // Round 50 — repair re-walk, live half: the same count mismatch
    // as the sync-run scan, but it must NOT fire at once — an
    // ordinary new message bumps the wire count before its
    // `message_new` lands, so the check is debounced (see
    // `scheduleRepairRecheck`). Mid-run the `sync_complete` scan
    // covers it, so this only schedules in the live phase.
    if (this.phase === "live") {
      const cached = await countMessages(conversation.id).catch(() => 0);
      if ((conversation.messageCount ?? 0) > cached) {
        this.scheduleRepairRecheck(conversation.id);
      }
    }
  }

  /**
   * Round 50 — repair re-walk, live half: schedule (or reschedule)
   * the delayed count re-check for one conversation. The timer
   * exists so an ordinary `conversation_updated`-then-`message_new`
   * pair never re-walks: by the time it fires, the live push has
   * landed and the counts agree.
   */
  private scheduleRepairRecheck(conversationId: string): void {
    this.clearRepairRecheck(conversationId);
    const timer = setTimeout(() => {
      this.repairRecheckTimers.delete(conversationId);
      void this.recheckRepair(conversationId);
    }, REPAIR_RECHECK_DELAY_MS);
    this.repairRecheckTimers.set(conversationId, timer);
  }

  private clearRepairRecheck(conversationId: string): void {
    const timer = this.repairRecheckTimers.get(conversationId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.repairRecheckTimers.delete(conversationId);
    }
  }

  /**
   * Round 50 — repair re-walk, live half: the debounced re-check.
   * Only a gap that SURVIVED the delay re-walks — a live push that
   * landed in the meantime closed it. The walk joins gap-fill's
   * queue when a fill is already running (the post-sync fill runs
   * in the live phase too) instead of re-pumping, so no duplicate
   * page request goes out for the conversation in flight.
   */
  private async recheckRepair(conversationId: string): Promise<void> {
    if (this.disposed || this.phase !== "live") return;
    const conversation = await getConversation(conversationId).catch(
      () => null,
    );
    if (!conversation || !conversation.historyComplete) return;
    const cached = await countMessages(conversationId).catch(() => 0);
    if ((conversation.messageCount ?? 0) <= cached) return;
    if (
      this.repairWalkAlreadyTried(
        conversationId,
        conversation.messageCount ?? 0,
      )
    ) {
      return;
    }
    await setConversationFrontier(conversationId, null, false);
    if (this.gapFillActive) {
      if (!this.gapFillQueue.includes(conversationId)) {
        this.gapFillQueue.push(conversationId);
      }
    } else {
      await this.startGapFill();
    }
  }

  /**
   * The phone's full set of muted categories — the phone is the
   * source of truth, so the set replaces the desktop's list outright
   * (no merge, no cache write: the app persists it like any other
   * muted-categories change).
   */
  private onCategoryMutes(payload: Record<string, unknown>): void {
    this.callbacks.onCategoryMutes(parseCategoryMutes(payload));
  }

  /**
   * Round 67 item 14 — the phone's full custom-category state:
   * the phone is the source of truth, so the state replaces the
   * desktop's outright (an empty state clears the tabs). The
   * parser never throws — a bad frame yields an empty state, so
   * a malformed frame clears rather than killing the engine
   * (the same rule as the category mutes).
   */
  private onCustomCategoriesFrame(payload: Record<string, unknown>): void {
    // Malformed frame (no categories array) keeps last-known
    // categories instead of replacing them with empty.
    if (!Array.isArray(payload["categories"])) return;
    this.callbacks.onCustomCategories?.(parseCustomCategories(payload));
  }

  /**
   * The phone's maps-provider choice + marker — last-write-wins,
   * so this only forwards a well-formed frame; the app resolves it
   * against its local state (adopt / push / keep). A malformed
   * frame is dropped, never a throw (a bad frame must not kill the
   * engine) and never an adopt: an unknown provider must not
   * silently become "system" on this desktop.
   */
  private onMapsProviderFrame(payload: Record<string, unknown>): void {
    const state = parseMapsProviderFrame(payload);
    if (state !== null) this.callbacks.onMapsProvider(state);
  }

  /**
   * Round 66 — a peer's typing frame from the hub:
   * `{"type":"typing","conversation_id":"123","sender":"+14845551234",
   * "typing":true,"t":1732800000000}`. Hub → desktop only — this
   * handler is the display half. The send half is round 70:
   * `sendTyping` + `TypingSender` (`src/lib/typingSend.ts`),
   * which sends a `send_typing` frame (a different wire type).
   *
   * START (`typing: true`) adds the sender — or refreshes its
   * expiry when it is already live (the hub re-sends START every
   * few seconds as a heartbeat while the peer keeps typing). STOP
   * removes the sender. A malformed frame (missing conversation
   * id or sender, or a non-boolean `typing`) is dropped silently,
   * never a throw — a bad frame must not kill the engine.
   *
   * Expiry runs on this desktop's OWN clock, from receipt time
   * (`Date.now() + TYPING_EXPIRY_MS`); the frame's `t` (the hub's
   * receipt time) is informational only and never read here
   * (clock skew). The snapshot only emits when its keys change —
   * a heartbeat refresh moves no name, so it emits nothing.
   */
  private onTyping(payload: Record<string, unknown>): void {
    const conversationId = asString(payload.conversation_id, "");
    const sender = asString(payload.sender, "");
    if (conversationId === "" || sender === "") return;
    if (typeof payload.typing !== "boolean") return;
    // `t` is informational only — expiry is receipt time + window.
    if (payload.typing) {
      let senders = this.typingByConversation.get(conversationId);
      const isNew = senders === undefined || !senders.has(sender);
      if (senders === undefined) {
        senders = new Map<string, number>();
        this.typingByConversation.set(conversationId, senders);
      }
      // Re-setting an existing key refreshes its expiry without
      // moving it: Map keeps insertion order, so the snapshot stays
      // in first-seen order across heartbeats.
      senders.set(sender, Date.now() + TYPING_EXPIRY_MS);
      this.startTypingSweep();
      if (isNew) this.emitTypingChanged();
      return;
    }
    const senders = this.typingByConversation.get(conversationId);
    if (senders === undefined || !senders.delete(sender)) return;
    if (senders.size === 0) {
      this.typingByConversation.delete(conversationId);
    }
    if (this.typingByConversation.size === 0) this.stopTypingSweep();
    this.emitTypingChanged();
  }

  /**
   * The live typing snapshot for the app shell: conversation id →
   * sender addresses currently typing there, in first-seen order.
   * Only conversations with at least one live typist appear — a
   * plain object, so React state can hold it as-is.
   */
  private typingSnapshot(): TypingSendersByConversation {
    const snapshot: TypingSendersByConversation = {};
    for (const [conversationId, senders] of this.typingByConversation) {
      if (senders.size > 0) snapshot[conversationId] = [...senders.keys()];
    }
    return snapshot;
  }

  private emitTypingChanged(): void {
    this.callbacks.onTypingChanged?.(this.typingSnapshot());
  }

  /** Start the 1s expiry sweep (no-op while one is already running). */
  private startTypingSweep(): void {
    if (this.typingSweepTimer !== null) return;
    this.typingSweepTimer = setInterval(() => this.sweepTyping(), 1000);
  }

  /** Stop the expiry sweep (no-op when none is running). */
  private stopTypingSweep(): void {
    if (this.typingSweepTimer === null) return;
    clearInterval(this.typingSweepTimer);
    this.typingSweepTimer = null;
  }

  /**
   * Drop senders whose STOP was lost (expiry passed on this
   * desktop's clock) and emit only when one actually dropped — a
   * quiet tick re-renders nothing. The sweep stops itself once
   * nobody is live, so no timer runs idle.
   */
  private sweepTyping(): void {
    const now = Date.now();
    let dropped = false;
    for (const [conversationId, senders] of this.typingByConversation) {
      for (const [sender, expiry] of senders) {
        if (expiry <= now) {
          senders.delete(sender);
          dropped = true;
        }
      }
      if (senders.size === 0) this.typingByConversation.delete(conversationId);
    }
    if (this.typingByConversation.size === 0) this.stopTypingSweep();
    if (dropped) this.emitTypingChanged();
  }

  /**
   * Round 69, item 3(b) — a peer's presence frame from the hub:
   * `{"type":"presence","conversation_id":"123","sender":"+14845551234",
   * "viewing":true,"t":1732800000000}`. Received from the hub (the
   * desktop also sends presence — see `sendPresence`). The phone
   * forwards it (a `PresenceSyncForwarder` on the hub, round 69) and sends the full
   * last-seen set on (re)connect (the presence snapshot, round 71).
   * The frame mirrors `typing` exactly (same fields, same
   * decimal-string conversation id, same `t` semantics), fed by the
   * presence receive path (`PresencePacket` 0x06 VIEWING / STOP).
   *
   * VIEWING (`viewing: true`) records receipt time as the peer's
   * last-seen time — the hub re-sends VIEWING every 20 s as a
   * heartbeat while the peer keeps viewing (mobile's
   * `PresencePolicy.HEARTBEAT_MS`), so a live viewer always
   * refreshes inside the 45 s active window. STOP (`false`) records
   * nothing: the last-seen timestamp is the last VIEWING, and the
   * header ages from it ("Last seen …") — a STOP only means the
   * peer left, not that the timestamp is gone. A malformed frame
   * (missing conversation id or sender, or a non-boolean `viewing`)
   * is dropped silently, never a throw — a bad frame must not kill
   * the engine. For a group conversation (round 72, item 3) the
   * frame carries the viewing MEMBER as `sender`, and the signal is
   * stored per-member in the group map (the 1:1 map is per
   * conversation, so a group entry there would be meaningless).
   *
   * Expiry runs on this desktop's OWN clock, from receipt time; the
   * frame's `t` (the hub's receipt time) is informational only and
   * never read here (clock skew). The snapshot emits on every
   * VIEWING — a heartbeat refresh moves the last-seen time, and the
   * header's ticker re-resolves from it.
   */
  private onPresence(payload: Record<string, unknown>): void {
    const conversationId = asString(payload.conversation_id, "");
    const sender = asString(payload.sender, "");
    if (conversationId === "" || sender === "") return;
    if (typeof payload.viewing !== "boolean") return;
    // `t` is informational only — last-seen is receipt time.
    // A forwarded STOP stamps too (the hub never forwards
    // boot-answer STOPs): the peer was viewing until now, and
    // dropping it left nothing when VIEWING heartbeats were
    // missed (Kristin 2026-12-04).
    // Round 73 — the conversation list has not loaded yet and this
    // id is unknown to it: group vs 1:1 is unknowable, so don't guess
    // and misroute a group member into the 1:1 map. The snapshot on
    // (re)connect and the 20 s heartbeat re-send heal a dropped
    // frame. (An id the list DOES know routes on the flag below,
    // loaded or not — a single conversation upsert names it.)
    const knownGroup = this.isGroupById.get(conversationId);
    if (knownGroup === undefined && !this.conversationsLoaded) return;
    if (knownGroup === true) {
      // Round 72, item 3 — a group member's VIEWING: per-member,
      // keyed by the sender. The wire sender is canonical (the
      // hub's forwarder canonicalises it), and it is canonicalised
      // again here so the live map keys the same member the same
      // way the snapshot does (see `canonicalSender` — a no-op for
      // canonical wire data). Round 73 — the frame writes through
      // to the persisted group store, like the 1:1 frame does to
      // its store.
      let members = this.groupPresenceByConversation.get(conversationId);
      if (members === undefined) {
        members = new Map<string, number>();
        this.groupPresenceByConversation.set(conversationId, members);
      }
      members.set(canonicalSender(sender), Date.now());
      this.persistPresence();
      this.emitGroupPresenceChanged();
      return;
    }
    this.presenceByConversation.set(conversationId, Date.now());
    this.persistPresence();
    this.emitPresenceChanged();
  }

  /**
   * Round 71, item 7 — the presence backfill snapshot: the phone's
   * full per-conversation last-seen set, sent on (re)connect. The
   * phone is the source of truth, so the snapshot replaces this
   * desktop's maps wholesale (a conversation the phone no longer
   * lists disappears, not lingers) — the same rule as the
   * safety-numbers sync. Unlike the live `presence` frame, the
   * snapshot's timestamps ARE the last-seen values (the phone's
   * clock, when the peer was last active) — they are used directly,
   * never re-stamped with `Date.now()` at receipt, or the actual
   * last-seen time would be erased. A live VIEWING after the
   * snapshot still overwrites its entry with receipt time (the
   * heartbeat keeps a currently-viewing peer fresh).
   *
   * Round 73 — group entries ride the snapshot too: an entry WITH a
   * `sender` is a group member's last-seen and lands per-member in
   * the group map (the sender is canonicalised, like the tablet's
   * `collectGroupSnapshotEntry`); a sender-bearing entry for a
   * conversation the list knows is 1:1 is a protocol surprise and
   * drops. A sender-less entry for a known group drops as well (it
   * names no member, so the group map has nothing to hold — the
   * tablet's `collectSnapshotEntry` drops groups the same way). The
   * group map is replaced wholesale too: a member the snapshot
   * doesn't name drops out, and an empty group set clears it. One
   * caveat, shared with the tablet: the hub's group map is
   * in-memory only, so after a hub restart the snapshot carries no
   * group entries and the desktop's group state clears until the
   * members' next heartbeats refill it. A malformed frame (null
   * parse) is dropped silently, keeping both maps; a valid empty
   * snapshot clears them. The snapshot also writes through to the
   * persisted stores (`persistPresence`), so the values survive a
   * desktop restart until the next snapshot.
   */
  private onPresenceSnapshot(payload: Record<string, unknown>): void {
    const entries = parsePresenceSnapshot(payload);
    if (entries === null) return;
    // Merge forward-only, never clear: an empty/partial snapshot
    // after a crash or hub restart must not erase last-known
    // last-seen values (Kristin 2026-12-04: last seen vanished
    // after a crash + empty reopen). Stale entries for deleted
    // conversations are harmless — the header only reads the
    // open conversation's id.
    for (const { conversationId, lastSeenMs, sender } of entries) {
      if (sender !== undefined) {
        // A sender-bearing entry for a known 1:1 conversation is a
        // protocol surprise — drop it, like the tablet does.
        if (this.isGroupById.get(conversationId) === false) continue;
        let members = this.groupPresenceByConversation.get(conversationId);
        if (members === undefined) {
          members = new Map<string, number>();
          this.groupPresenceByConversation.set(conversationId, members);
        }
        const memberKey = canonicalSender(sender);
        if (lastSeenMs > (members.get(memberKey) ?? 0)) {
          members.set(memberKey, lastSeenMs);
        }
        continue;
      }
      // A sender-less entry for a known group names no member.
      if (this.isGroupById.get(conversationId) === true) continue;
      if (lastSeenMs > (this.presenceByConversation.get(conversationId) ?? 0)) {
        this.presenceByConversation.set(conversationId, lastSeenMs);
      }
    }
    this.persistPresence();
    this.emitPresenceChanged();
    this.emitGroupPresenceChanged();
    // Count-only diagnostics: distinguishes an empty hub
    // snapshot from a populated map hidden by the header's
    // encrypted gate (Kristin 2026-12-04). No ids.
    diag(
      "info",
      `presence snapshot entries=${entries.length} known1to1=${this.presenceByConversation.size} knownGroups=${this.groupPresenceByConversation.size}`,
    );
  }

  /**
   * GAP 12-desktop — the phone's Encryption-settings snapshot
   * (`encryption_settings` frame, sent after every sync and on any
   * toggle change). The phone is the source of truth, so the
   * snapshot replaces this desktop's values wholesale. A malformed
   * frame (null parse) is dropped silently, keeping the last-known
   * values — the hub skips the frame when its settings are
   * unreadable, so a missing frame must never reset the desktop to
   * defaults. The hub re-sends the full frame as the confirmation
   * of a `set_encryption_setting` write-back, so a success needs
   * nothing here beyond applying it.
   */
  private onEncryptionSettings(payload: Record<string, unknown>): void {
    const settings = parseEncryptionSettings(payload);
    if (settings === null) return;
    this.callbacks.onEncryptionSettingsChanged?.(settings);
  }

  /**
   * Round 73 follow-up — the phone's Display-settings snapshot
   * (`display_settings` frame, sent after every sync and on any
   * display change). The phone is the source of truth, so the
   * snapshot replaces this desktop's values wholesale. A malformed
   * frame (null parse) is dropped silently, keeping the last-known
   * values — the hub skips the frame when its settings are
   * unreadable, so a missing frame must never reset the desktop to
   * defaults. The hub re-sends the full frame as the confirmation
   * of a `set_display_setting` write-back, so a success needs
   * nothing here beyond applying it.
   */
  private onDisplaySettings(payload: Record<string, unknown>): void {
    const settings = parseDisplaySettings(payload);
    if (settings === null) return;
    this.callbacks.onDisplaySettingsChanged?.(settings);
  }

  /**
   * Vault PIN gate — the `vault_pin` frame. A malformed frame
   * parses to null and is dropped whole, keeping the last-known
   * state — never half-apply (see vaultPin.ts for the rules).
   */
  private onVaultPinSettings(payload: Record<string, unknown>): void {
    const settings = parseVaultPinSettings(payload);
    if (settings === null) return;
    this.callbacks.onVaultPinSettingsChanged?.(settings);
  }

  /**
   * Round 74 — profile sync: the hub's own profile (after every
   * snapshot, right after `display_settings`, and live whenever
   * the name or avatar changes on the phone). The phone is the
   * source of truth, so the snapshot replaces this desktop's
   * profile wholesale. A malformed frame (null parse) is dropped
   * silently, keeping the last-known profile. The hub re-sends
   * the full frame as the confirmation of a `set_profile`
   * write-back, so a success needs nothing here beyond
   * applying it.
   */
  private onOwnProfile(payload: Record<string, unknown>): void {
    const profile = parseOwnProfile(payload);
    if (profile === null) return;
    this.callbacks.onOwnProfileChanged?.(profile);
  }

  /**
   * Round 74 — profile sync: every peer profile the hub holds
   * (after every snapshot, right after `own_profile`, and live
   * whenever any peer profile changes on the phone). The phone
   * is the source of truth, so the snapshot replaces this
   * desktop's peer profiles wholesale — an empty list clears
   * them (no peer has pushed a profile yet). A malformed frame
   * (null parse) is dropped silently, keeping the last-known
   * set.
   */
  private onPeerProfiles(payload: Record<string, unknown>): void {
    const profiles = parsePeerProfiles(payload);
    if (profiles === null) return;
    this.callbacks.onPeerProfilesChanged?.(profiles);
  }

  /**
   * Round B — sticker pack sync: the phone's full pack set
   * (`sticker_packs`, after every sync and on any phone-side pack
   * change). Metadata merges into the local pack store; files the
   * desktop is missing are requested one by one and land through
   * `sticker_pack_file_chunk`. The phone does not send this frame
   * yet (mobile packs are per-device) — the contract is in
   * `stickerPackStore.ts`. A malformed frame is dropped silently.
   */
  private async onStickerPacks(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const snapshot = parseStickerPacksFrame(payload);
    if (snapshot === null) return;
    const missing = await applySyncedStickerPacks(snapshot);
    for (const { packId, file } of missing) {
      try {
        await invokeRequestStickerPackFile(packId, file);
      } catch {
        // Session dropped mid-request — the next snapshot
        // re-requests whatever is still missing.
        return;
      }
    }
  }

  /** Round B — one chunk of a synced pack file (see above). */
  private async onStickerPackFileChunk(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const chunk = parseStickerPackFileChunk(payload);
    if (chunk === null) return;
    await applyStickerPackFileChunk(chunk);
  }

  /**
   * The phone's full set of pending schedules (`scheduled_messages`
   * snapshot, round 71, item 19): the phone is the source of truth
   * for the schedules it created, so the app replaces its view of
   * phone-originated schedules wholesale with these entries. A
   * malformed frame is dropped silently, keeping the list. The
   * snapshot is the reconciler for phone-originated schedules — the
   * live `scheduled_message_new` / `scheduled_message_cancelled`
   * frames (round 72, item 1) merge between snapshots, so a schedule
   * created or cancelled while this desktop is already connected
   * lands at once instead of waiting for the next (re)connect.
   */
  private onPhoneSchedulesSnapshot(payload: Record<string, unknown>): void {
    const entries = parseScheduledMessagesSnapshot(payload);
    if (entries === null) return;
    this.callbacks.onPhoneSchedules?.(entries);
  }

  /**
   * The phone created a schedule live (`scheduled_message_new`,
   * round 72, item 1): one entry, the same shape as a snapshot
   * entry, flat. A malformed frame is dropped silently — the next
   * snapshot reconciles. The app upserts it by phone row id; the
   * snapshot stays the reconciler, so a missed live frame heals on
   * the next (re)connect.
   */
  private onPhoneScheduleNew(payload: Record<string, unknown>): void {
    const entry = parseScheduledMessageNew(payload);
    if (entry === null) return;
    this.callbacks.onPhoneScheduleNew?.(entry);
  }

  /**
   * The phone cancelled a schedule live (`scheduled_message_cancelled`,
   * round 72, item 1): the schedule is gone, whoever cancelled it —
   * the phone itself, this desktop, or another linked device. The
   * wire field is the phone's scheduled-message row id
   * (`message_id`); a blank id is dropped silently. Fires the same
   * `onPhoneScheduleCancelled` as the `schedule_cancelled` ack, so
   * the app's removal path is one place. A pending by-id cancel for
   * the row clears too (its ack is now moot — the schedule is gone
   * either way).
   */
  private onPhoneScheduleCancelledLive(
    payload: Record<string, unknown>,
  ): void {
    const messageId = asString(payload.message_id, "");
    if (messageId === "") return;
    this.pendingCancelsById.delete(messageId);
    this.callbacks.onPhoneScheduleCancelled?.(messageId);
  }

  /**
   * The hub set a conversation's background (`set_chat_background`,
   * round 72 — background sync): a background picked on another
   * linked device, or one of the hub's current backgrounds on
   * (re)connect. Applies it locally (file + store) and tells the
   * app to re-read the background store — the ThreadView
   * background effect picks it up. A malformed frame, undecodable
   * base64, or a failed file write drops silently, keeping the old
   * background (the next (re)connect re-sends the hub's current
   * set). Never re-sends to the hub: this is the receive path, not
   * a pick — echoing it back would loop the frame between devices.
   */
  private async onChatBackground(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const parsed = parseSetChatBackground(payload);
    if (parsed === null) return;
    const { conversationId } = parsed;
    if (parsed.kind === "image") {
      let bytes: Uint8Array;
      try {
        bytes = base64Decode(parsed.imageB64);
      } catch {
        return;
      }
      const relativePath = await saveChatBackgroundImage(
        conversationId,
        bytes,
      );
      if (relativePath === null) return;
      // Storing the background resets the brightness override, so
      // the received brightness is stored after it.
      storeChatBackground(
        conversationId,
        chatBackgroundFileValue(relativePath),
      );
      if (parsed.brightness !== null) {
        storeChatBrightness(conversationId, parsed.brightness);
      }
    } else {
      // Replacing an image background deletes its file (the image
      // path is per-conversation, so a new image overwrites it in
      // place above — only a color or a clear needs the delete).
      const current = getChatBackground(conversationId);
      if (current?.kind === "image") {
        void deleteChatBackgroundFile(current.file);
      }
      if (parsed.kind === "color") {
        storeChatBackground(conversationId, parsed.color);
      } else {
        clearStoredChatBackground(conversationId);
      }
    }
    this.callbacks.onChatBackgroundChanged?.(conversationId);
  }

  /**
   * Round 71 — persist the presence maps' durable copies (see
   * `src/lib/presenceLastSeen.ts`): the whole maps, newest 200.
   * Called after every mutation of `presenceByConversation` or
   * `groupPresenceByConversation` (live frame, snapshot) so the
   * stores are the durable copies of the same maps. Round 73 — the
   * group map writes through here too (whole-map, not append: the
   * snapshot replaces it wholesale, so the store must match).
   * Fail-soft inside the store module.
   */
  private persistPresence(): void {
    savePresenceLastSeen(this.presenceByConversation);
    saveGroupPresenceLastSeen(this.groupPresenceByConversation);
  }

  /**
   * The live presence snapshot for the app shell: conversation id →
   * epoch-millis of the peer's last VIEWING signal. Only
   * conversations with a signal appear — a plain object, so React
   * state can hold it as-is.
   */
  private presenceSnapshot(): PresenceByConversation {
    const snapshot: PresenceByConversation = {};
    for (const [conversationId, lastSeenMs] of this.presenceByConversation) {
      snapshot[conversationId] = lastSeenMs;
    }
    return snapshot;
  }

  private emitPresenceChanged(): void {
    this.callbacks.onPresenceChanged?.(this.presenceSnapshot());
  }

  /**
   * The live group-presence snapshot for the app shell: group
   * conversation id → member address → epoch-millis of that
   * member's last VIEWING signal. Only members with a signal
   * appear — a plain object, so React state can hold it as-is.
   */
  private groupPresenceSnapshot(): GroupPresenceByConversation {
    const snapshot: GroupPresenceByConversation = {};
    for (const [conversationId, members] of this.groupPresenceByConversation) {
      const perMember: Record<string, number> = {};
      for (const [sender, lastSeenMs] of members) {
        perMember[sender] = lastSeenMs;
      }
      snapshot[conversationId] = perMember;
    }
    return snapshot;
  }

  private emitGroupPresenceChanged(): void {
    this.callbacks.onGroupPresenceChanged?.(this.groupPresenceSnapshot());
  }

  /**
   * The phone's full set of per-peer safety numbers — the phone is
   * the source of truth, so the set replaces the cache wholesale
   * (a peer the phone no longer lists must disappear, not linger)
   * and the app's state outright.
   */
  private async onE2eSafetyNumbers(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const peers = parseE2eSafetyNumbers(payload);
    await notesDb.replaceE2ePeers(peers);
    this.callbacks.onE2eSafetyNumbers(peers);
  }

  /**
   * The phone's full set of in-thread E2E notices — same wholesale
   * rule as the safety numbers: the cache mirrors the phone's set
   * exactly, and the app's state follows.
   */
  private async onE2eNotices(payload: Record<string, unknown>): Promise<void> {
    const notices = parseE2eNotices(payload);
    await notesDb.replaceE2eNotices(notices);
    this.callbacks.onE2eNotices(notices);
  }

  private async onConversationDeleted(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const id = asString(payload.conversation_id, "");
    if (id === "") return;
    await deleteConversation(id);
    this.isGroupById.delete(id);
    this.clearRepairRecheck(id);
    this.callbacks.onConversationDeleted(id);
  }

  /**
   * The phone created the group — or found the existing one with the
   * same members, in the same frame (no special-casing): upsert the
   * row like a live push, refresh the list from the cache so the new
   * group appears, and tell the app to open it.
   */
  private async onConversationCreated(
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!isRecord(payload.conversation)) return;
    const conversation = mapWireConversation(payload.conversation, this.directory);
    if (!conversation) return;
    this.clearCreateTimeout();
    // TEMP-DIAG: the group arrived (id only).
    diag("info", `create answered (${conversation.id})`);
    await upsertConversations([conversation]);
    this.isGroupById.set(conversation.id, conversation.isGroup);
    this.callbacks.onConversations(await listConversations());
    this.callbacks.onConversationCreated(conversation.id);
  }

  // -------------------------------------------------------------------------
  // Round 36: notes — live pushes + request answers
  // -------------------------------------------------------------------------

  /**
   * Note-entry delete reconcile: on every (re)connect the hub
   * streams each note's full entry-id set as `note_message_ids`
   * chunks (500 ids each, `has_more` on all but the last; an
   * empty note sends one empty final chunk). Accumulate per note
   * and, on the final chunk, delete cached entries whose id is
   * absent — deletions made while this device was away converge.
   * Optimistic local entries (`local-...`) are never pruned.
   */
  private async onNoteMessageIds(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const noteId = asString(payload.note_id, "");
    if (noteId === "") return;
    const ids = Array.isArray(payload.message_ids)
      ? payload.message_ids.filter(
          (id): id is string => typeof id === "string" && id !== "",
        )
      : [];
    const accumulated =
      this.pendingNoteMessageIds.get(noteId) ?? new Set<string>();
    for (const id of ids) accumulated.add(id);
    if (payload.has_more === true) {
      this.pendingNoteMessageIds.set(noteId, accumulated);
      return;
    }
    this.pendingNoteMessageIds.delete(noteId);
    const cached = await notesDb.listNoteMessageIds(noteId).catch(() => []);
    for (const messageId of cached) {
      if (messageId.startsWith("local-")) continue;
      if (accumulated.has(messageId)) continue;
      await notesDb.deleteNoteMessage(noteId, messageId);
      this.callbacks.onNoteMessageDeleted(noteId, messageId);
    }
  }

  /** A note was created on another session (live push to other sessions). */
  private async onNoteNew(payload: Record<string, unknown>): Promise<void> {
    if (!isRecord(payload.note)) return;
    const note = mapWireNote(payload.note);
    if (!note) return;
    await notesDb.upsertNotes([note]);
    recordNotePlacements([note]);
    this.callbacks.onNoteUpsert(applyNotePlacements([note])[0]);
  }

  /** A note changed on the phone (title / pin / archive / preview). */
  private async onNoteUpdated(payload: Record<string, unknown>): Promise<void> {
    if (!isRecord(payload.note)) return;
    const note = mapWireNote(payload.note);
    if (!note) return;
    await notesDb.upsertNotes([note]);
    recordNotePlacements([note]);
    this.callbacks.onNoteUpsert(applyNotePlacements([note])[0]);
  }

  /** A note was deleted on the phone. */
  private async onNoteDeleted(payload: Record<string, unknown>): Promise<void> {
    const id = asString(payload.note_id, "");
    if (id === "") return;
    await notesDb.deleteNote(id);
    forgetNotePlacement(id);
    this.callbacks.onNoteDeleted(id);
  }

  /** A new note entry arrived (live push). */
  private async onNoteMessageNew(
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!isRecord(payload.message)) return;
    const message = mapWireNoteMessage(payload.message);
    if (!message) return;
    // Round 71, item 18 — resolve the reply quote before the
    // reconcile branch, so a reconciled own-save keeps its quote.
    await this.resolveNoteQuotes([message]);
    for (const a of message.syncAttachments ?? []) {
      this.noteAttachmentIds.add(a.id);
    }
    // A live push for an entry this desktop saved: reconcile the
    // optimistic row instead of appending a second row. The reconcile
    // delivers the full row via `onNoteMessageReconciled`, so the
    // `onNoteMessageNew` callback is skipped — the row is already in
    // React state.
    if (
      message.clientMessageId !== undefined &&
      this.pendingNoteSaves.has(message.clientMessageId)
    ) {
      await this.reconcileNoteSave(message.clientMessageId, message);
      return;
    }
    await notesDb.upsertNoteMessages([message]);
    this.maxStoredNoteId = maxId(this.maxStoredNoteId, message.id);
    await this.persistCursor();
    this.callbacks.onNoteMessageNew(message);
    // The push can predate the entry's attachments on the phone
    // (entry insert first, attachment rows after — any origin
    // device, any file type) and nothing re-sends them: re-pull
    // the newest page shortly so they land in the thread and the
    // Files tab (see NOTE_ATTACHMENT_REFRESH_DELAY_MS).
    this.scheduleNoteAttachmentRefresh(message.noteId);
  }

  /** A note entry was deleted on the phone. */
  private async onNoteMessageDeleted(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const noteId = asString(payload.note_id, "");
    const messageId = asString(payload.message_id, "");
    if (noteId === "" || messageId === "") return;
    await notesDb.deleteNoteMessage(noteId, messageId);
    this.callbacks.onNoteMessageDeleted(noteId, messageId);
  }

  /** A note entry's text changed on the phone (an edit). */
  private async onNoteMessageUpdated(
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!isRecord(payload.message)) return;
    const message = mapWireNoteMessage(payload.message);
    if (!message) return;
    await this.resolveNoteQuotes([message]);
    await notesDb.upsertNoteMessages([message]);
    this.callbacks.onNoteMessageUpdated(message.noteId, message);
  }

  /**
   * The phone created the note (the answer to `create_note`): upsert
   * the row like a live push, refresh the list from the cache so the
   * new note appears, and tell the app to open it.
   */
  private async onNoteCreated(payload: Record<string, unknown>): Promise<void> {
    if (!isRecord(payload.note)) return;
    const note = mapWireNote(payload.note);
    if (!note) return;
    this.clearCreateNoteTimeout();
    diag("info", `note create answered (${note.id})`);
    await notesDb.upsertNotes([note]);
    recordNotePlacements([note]);
    this.callbacks.onNotes(
      applyNotePlacements(await notesDb.listNotes()),
    );
    this.callbacks.onNoteCreated(note.id);
  }

  /**
   * The ack to `save_note_message`, matched by `client_message_id`:
   * the phone stored the entry. The pending entry reconciles to the
   * real row (the ack carries the real id; the body + timestamp come
   * from the optimistic row — the live `note_message_new` push that
   * follows carries the authoritative row and the app merges it
   * over this row: for a media save the ack row is text-only, so
   * that merge (plus the attachment refresh's re-pull, for a push
   * that predates the attachment rows) is what makes the image
   * appear as a synced attachment, not just the preview). An
   * ack for an unknown key (a re-send's duplicate ack, or a save
   * from another device) is a no-op.
   */
  private async onNoteMessageSaved(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const key = asString(payload.client_message_id, "");
    const pending = this.pendingNoteSaves.get(key);
    if (key === "" || !pending) return;
    const messageId = asString(payload.message_id, "");
    if (messageId === "") return;
    await this.reconcileNoteSave(key, {
      ...pending,
      id: messageId,
      noteId: asString(payload.note_id, pending.noteId),
      saveError: undefined,
    });
  }

  /**
   * The phone refused or failed the save. The pending entry is KEPT
   * — the retry reuses the same key — except for `unknown_note`,
   * where the note is gone and no retry can help: the entry goes
   * and the app drops the row.
   */
  private async onNoteMessageFailed(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const key = asString(payload.client_message_id, "");
    if (key === "") return;
    const pending = this.pendingNoteSaves.get(key);
    if (!pending) return;
    const code = asString(payload.code, "internal");
    const message = asString(
      payload.message,
      "Your phone couldn't save this note entry.",
    );
    if (code === "unknown_note") {
      this.pendingNoteSaves.delete(key);
      this.pendingNoteMediaSends.delete(key);
    }
    this.callbacks.onNoteMessageFailed({
      messageId: pending.id,
      noteId: pending.noteId,
      code,
      message,
    });
  }

  /**
   * One reconcile, two callers: the `note_message_saved` ack and the
   * live push carrying a matching `client_message_id`. Whichever
   * arrives first reconciles; when the ack wins, the push that
   * follows takes `onNoteMessageNew`'s plain path (the key is
   * gone) and the app merges its authoritative row — attachments
   * included — over the ack's text-only row. The callback fires
   * BEFORE the cache
   * write: if the write throws, the dispatch error path reports it,
   * but the row is already reconciled in React state — never
   * stranded as "sending".
   */
  private async reconcileNoteSave(
    key: string,
    realMessage: NoteMessage,
  ): Promise<void> {
    const optimistic = this.pendingNoteSaves.get(key);
    if (!optimistic) return;
    this.pendingNoteSaves.delete(key);
    this.pendingNoteMediaSends.delete(key);
    this.callbacks.onNoteMessageReconciled(optimistic.id, realMessage);
    await notesDb.upsertNoteMessages([realMessage]);
    this.maxStoredNoteId = maxId(this.maxStoredNoteId, realMessage.id);
    await this.persistCursor();
    // Same attachment race as a phone-saved entry: the ack row is
    // text-only and the push that follows can still predate (or
    // only partly carry) the attachment rows, so the synced files
    // — not just the optimistic preview — need the re-pull to
    // reach the thread and the Files tab.
    this.scheduleNoteAttachmentRefresh(realMessage.noteId);
  }

  private onSyncError(payload: Record<string, unknown>): void {
    // TEMP-DIAG: the code only — the phone's message is not logged.
    diag("error", `sync error ${asString(payload.code, "internal")}`);
    this.setUi("error", null, {
      code: asString(payload.code, "internal"),
      message: asString(
        payload.message,
        "Your phone couldn't sync messages right now.",
      ),
    });
  }

  /**
   * The phone's generic `error` frame — not a sync error (see
   * `onSyncError`): the only in-flight requests it can answer are a
   * group create or a note create, so it fails those and nothing
   * else. The message is a protocol string ("unknown message type:
   * …", "sync unavailable") — safe to show in the dialog.
   */
  private onHubError(payload: Record<string, unknown>): void {
    this.failPendingCreate(
      "hub_error",
      asString(
        payload.message,
        "Couldn't reach your phone — the group wasn't created.",
      ),
    );
    this.failPendingNoteCreate(
      "hub_error",
      asString(
        payload.message,
        "Couldn't reach your phone — the note wasn't created.",
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Live audio calling: call frames
  // -------------------------------------------------------------------------

  /**
   * Whether a call frame's number is the call on screen. The
   * comparison is the directory's `samePhoneNumber` — exact after
   * normalization, or the same 10-digit NANP suffix — because the
   * phone may report the number in a different format than the one
   * the desktop dialed. A frame for another number (or for no call
   * at all) is ignored: with no call waiting there is never a
   * second live call to update, and a stale frame must never end
   * the call on screen.
   *
   * An empty number matches only a call we dialed: the phone
   * reports no number for outgoing calls (its telephony API never
   * delivers the dialed number), so without this the outgoing
   * popup would never connect or clear on Wi-Fi alone. An
   * incoming call with no number never shows a popup (see
   * `onIncomingCall`), so an empty-number frame can never belong
   * to an incoming call on screen.
   */
  private callIsFor(number: string): boolean {
    const snapshot = callStore.getSnapshot();
    const party = snapshot.party;
    if (party === null) return false;
    if (number === "") return snapshot.direction === "outgoing";
    return samePhoneNumber(party.phoneNumber, number);
  }

  /**
   * An incoming call arrived (`incoming_call` {number, timestamp}):
   * show the incoming popup. The number resolves to a contact name
   * via the directory; no contact shows the formatted number. The
   * popup's message button has no conversation id yet — it creates
   * the 1:1 when tapped (the phone's findOrCreate means no
   * duplicate). The contact's photo is requested when missing, so
   * the popup shows it once it lands. A second call while one is
   * live is dropped by the store (no call waiting) — and a dropped
   * call fires no `onIncomingCall`, so the OS notification fires
   * exactly once per call, never on a repeat frame while it rings.
   */
  private onIncomingCall(payload: Record<string, unknown>): void {
    const number = asString(payload.number, "");
    if (number === "") return;
    const displayName =
      this.resolveContactName(number) ?? formatPhoneNumberForDisplay(number);
    const party: CallParty = {
      conversationId: null,
      displayName,
      phoneNumber: number,
      avatar: this.avatarFor(number),
    };
    const before = callStore.getSnapshot().state;
    startIncomingCall(party);
    // The store starts a call only from `idle` (or the transient
    // `ended` of a previous call) — a repeat frame, or a call
    // arriving while one is live, leaves the state untouched, and
    // no notification may fire for a popup that never appeared.
    if (
      (before === "idle" || before === "ended") &&
      callStore.getSnapshot().state === "incoming"
    ) {
      this.callbacks.onIncomingCall(party);
    }
    void this.requestAvatar(number);
  }

  /**
   * The phone's call state (`call_state` {state, number}).
   * `ringing` changes nothing — an outgoing call is already
   * "Calling" and an incoming one is already on screen. `active`
   * connects the call on screen (the other person picked up, or an
   * answer from the phone itself); `ended` ends it. `dialing` is
   * the phone going off-hook on an outgoing call — Android reports
   * no answer moment for a dialed call (off-hook covers dialing
   * and talking alike), so with Bluetooth the true answer comes
   * from the HFP `active` event and `dialing` changes nothing;
   * without Bluetooth there is no answer signal at all, so the
   * popup stays "Calling" until the call ends — it never claims
   * "Connected" for a call that may still be ringing. The HFP
   * `hfp-call-state` event drives the same transitions, and the
   * reducer no-ops the duplicates when both sources agree.
   */
  private onCallState(payload: Record<string, unknown>): void {
    const state = asString(payload.state, "");
    if (state !== "active" && state !== "ended" && state !== "dialing")
      return;
    if (!this.callIsFor(asString(payload.number, ""))) {
      // No PII in the log — the number never appears.
      diag("info", `call_state ${state} ignored (not the live call)`);
      return;
    }
    if (state === "active") connectCall();
    else if (state === "ended") remoteEndCall();
    // `dialing` changes nothing — see the doc comment above.
  }

  /**
   * The phone's answer to our `dial_request` (`dial_result` {ok,
   * error?}). `ok` means the phone is dialing — the connect
   * confirmation comes later via `call_state` / HFP. `ok: false`
   * ends the outgoing UI with a failure (the error code is
   * diagnostic-only, logged, never shown). A late answer for a call
   * the user already hung up is ignored.
   */
  private onDialResult(payload: Record<string, unknown>): void {
    if (asBool(payload.ok, false)) {
      // TEMP-DIAG: the phone is dialing — the connect confirmation
      // comes later via `call_state` / HFP.
      if (callStore.getSnapshot().state === "outgoing") {
        diag("info", "dial: phone is dialing");
      }
      return;
    }
    if (callStore.getSnapshot().state !== "outgoing") return;
    // TEMP-DIAG: the code only — the phone's message is not logged.
    diag("warn", `dial refused (${asString(payload.error, "unknown")})`);
    hangupCall();
    this.callbacks.onCallDialFailed({
      message: "Couldn't place the call — your phone couldn't dial that number.",
    });
  }

  /**
   * The phone's answer to our `end_call_request`
   * (`end_call_result` {ok, error?}). Resolves the pending
   * hangup promise (see `requestEndCallViaSync` in `calls.ts`) —
   * the error code is diagnostic-only, logged, never shown. A
   * result with no pending request is a late answer and is
   * ignored.
   */
  private onEndCallResult(payload: Record<string, unknown>): void {
    const ok = asBool(payload.ok, false);
    const error = asString(payload.error, "");
    if (!resolveEndCallResult(ok, error)) return;
    if (!ok) {
      // TEMP-DIAG: the code only — the phone's message is not logged.
      diag("warn", `end_call refused (${error || "unknown"})`);
    }
  }

  /**
   * The phone's default-SMS status changed (the user switched the
   * default app in Settings). Re-emit the UI state so the banner
   * clears — or appears — at once. A missing field (an older phone
   * build) leaves the status unknown: no false banner. The tunnel
   * address rides the same frame (on change, mid-session) and is
   * handled independently of the default-SMS field — a frame can
   * carry one without the other.
   */
  private onHubStatus(payload: Record<string, unknown>): void {
    if (typeof payload.tunnel_ip === "string" && payload.tunnel_ip !== "") {
      this.noteTunnelIp(payload.tunnel_ip);
    }
    if (typeof payload.is_default_sms !== "boolean") return;
    if (payload.is_default_sms === this.isDefaultSms) return;
    this.isDefaultSms = payload.is_default_sms;
    this.setUi(this.phase, this.progress, this.error);
  }

  /**
   * Report the phone's tunnel address to the backend's last-known
   * store, keyed by this session's hub id. Fire-and-forget: a
   * persistence failure must never break sync.
   */
  private noteTunnelIp(tunnelIp: string): void {
    if (!this.hubId) return;
    void invokeNoteHubTunnelIp(this.hubId, tunnelIp).catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Slice 5: contact frames
  // -------------------------------------------------------------------------

  /**
   * One `contacts` snapshot batch (inside `sync_request`, or answering
   * `contacts_request`). Upserts each batch; on `has_more: false` the
   * snapshot is complete and local numbers absent from it are pruned
   * (deletions included, no tombstone feed needed). Contacts stream
   * before conversations, so the directory is populated before the
   * first conversation batch renders and `isContact` is correct from
   * the first paint. `isContact` re-derives only on the final batch —
   * re-emitting the list per batch would churn React for nothing.
   */
  private async onContacts(payload: Record<string, unknown>): Promise<void> {
    const raw = Array.isArray(payload.contacts) ? payload.contacts : [];
    const rows: ContactRow[] = [];
    for (const value of raw) {
      if (!isRecord(value)) continue;
      const contact = mapWireContact(value);
      if (!contact) continue;
      for (const row of contactToRows(contact)) {
        rows.push(row);
        this.snapshotContactNumbers.add(row.number);
      }
    }
    if (rows.length > 0) {
      const stale = this.directory.upsertRows(rows);
      await upsertContactPhones(rows);
      await this.clearStaleAvatars(stale);
    }
    if (!asBool(payload.has_more)) {
      const pruned = this.directory.prune(this.snapshotContactNumbers);
      await pruneContactPhones([...this.snapshotContactNumbers]);
      await this.clearStaleAvatars(pruned.avatars);
      this.contactsAvailable = true;
      this.contactsError = null;
      this.setUi(this.phase, this.progress, this.error);
      await this.refreshIsContact();
      this.notifyContactsChanged();
      // TEMP-DIAG: the snapshot's arrival is what the avatar flush
      // waits on — a count proves it completed.
      diag(
        "info",
        `contacts snapshot complete: ${this.snapshotContactNumbers.size} numbers`,
      );
      // The directory is complete now: re-ask the avatar requests
      // that arrived before it was (the list mounts disconnected —
      // see `requestAvatar`). Final: what still can't resolve is
      // genuinely not a contact.
      void this.flushPendingAvatars(true);
    }
  }

  /**
   * One contact changed or was added (live delta). Upserts by phones;
   * `removed_phones` lists numbers dropped from the contact, deleted
   * here so a removed number doesn't linger until the next full
   * snapshot. A photo change re-downloads automatically (the stale
   * file is deleted and the path cleared — the next render requests
   * the new photo).
   */
  private async onContactUpdated(payload: Record<string, unknown>): Promise<void> {
    if (!isRecord(payload.contact)) return;
    const contact = mapWireContact(payload.contact);
    if (!contact) return;
    const rows = contactToRows(contact);
    const stale = this.directory.upsertRows(rows);
    await upsertContactPhones(rows);
    await this.clearStaleAvatars(stale);
    const current = new Set(contact.phones);
    const removed = asStringArray(payload.removed_phones)
      .map((phone) => normalizePhone(phone))
      .filter((phone) => phone !== "" && !current.has(phone));
    if (removed.length > 0) {
      const deleted = this.directory.deleteNumbers(removed);
      await deleteContactPhones(removed);
      await this.clearStaleAvatars(deleted);
    }
    this.contactsAvailable = true;
    this.contactsError = null;
    this.setUi(this.phase, this.progress, this.error);
    await this.refreshIsContact();
    this.notifyContactsChanged();
    // A live delta can hand a mounted row a photo it didn't have (a
    // new contact, or a contact that just gained one): the row's
    // request effect never re-fires (its deps didn't change), so ask
    // here directly — the downloader cache-checks first, so an
    // already-cached photo costs one stat, not a transfer.
    for (const row of rows) {
      if (row.hasPhoto) void this.requestAvatar(row.number);
    }
  }

  /** One contact deleted (live delta): its rows and avatar files go. */
  private async onContactDeleted(payload: Record<string, unknown>): Promise<void> {
    const phones = asStringArray(payload.phones)
      .map((phone) => normalizePhone(phone))
      .filter((phone) => phone !== "");
    if (phones.length === 0) return;
    const deleted = this.directory.deleteNumbers(phones);
    await deleteContactPhones(phones);
    await this.clearStaleAvatars(deleted);
    await this.refreshIsContact();
    this.notifyContactsChanged();
  }

  /**
   * The phone cannot sync contacts right now. Separate from
   * `sync_error` by design: message sync proceeds regardless, and
   * this never touches the SyncDialog state. Settings shows the
   * reason with a Retry (which sends `contacts_request`).
   */
  private onContactsError(payload: Record<string, unknown>): void {
    this.contactsAvailable = false;
    this.contactsError = {
      code: asString(payload.code, "internal"),
      message: asString(
        payload.message,
        "Your phone couldn't sync contacts right now.",
      ),
    };
    this.setUi(this.phase, this.progress, this.error);
  }

  /**
   * An avatar download landed (`localPath`) — or its path was cleared
   * (`null`: the file was gone when the manager checked). Persists
   * the path to `contact_phones`, resolves the display URL, and
   * tells React the directory changed so the photo renders.
   *
   * A download that lands while a LOCALLY picked photo stands for
   * the number is ignored: the pick is newer than the download (it
   * started before the pick), and the local file lives at a
   * different path — letting the download's path win would silently
   * swap the picked photo back to the phone's.
   */
  private async onAvatarReady(
    number: string,
    localPath: string | null,
  ): Promise<void> {
    if (this.directory.hasLocalAvatar(number)) return;
    this.directory.setAvatarPath(number, localPath);
    await setContactAvatarPath(number, localPath).catch(() => {});
    if (localPath === null) {
      this.avatarUrls.delete(number);
      this.notifyContactsChanged();
      return;
    }
    await this.resolveAvatarUrl(number, localPath);
    this.notifyContactsChanged();
  }

  /**
   * Delete stale avatar files (a photo changed, a photo went away, a
   * contact was deleted or pruned): the file, the stored path, and
   * the display URL all go, and a refused avatar gets a fresh start
   * (the next render re-requests it). Counts only — never a name or
   * a number in a log line. A stale avatar also ends any local
   * override for the number: staleness means the phone's photo state
   * moved, which is exactly what replaces a local choice — the
   * override flag clears with the path, in the directory (the
   * upsert already rebuilt the entry) and in SQLite.
   */
  private async clearStaleAvatars(stale: StaleAvatar[]): Promise<void> {
    for (const { number, path } of stale) {
      await deleteAttachmentFile(path).catch(() => {});
      await setContactAvatarPath(number, null).catch(() => {});
      await clearLocalAvatar(number).catch(() => {});
      this.avatarUrls.delete(number);
      this.downloader.clearFailed(`${AVATAR_ID_PREFIX}${number}`);
    }
  }

  /**
   * Resolve (once) the display URL for a cached avatar file. The URL
   * is an `asset://` URL from `convertFileSrc`; the Blob-URL fallback
   * lives in the Avatar component, for when the asset protocol
   * doesn't serve app-data files on a given platform.
   *
   * A caller arriving while another resolve for the same number is
   * in flight AWAITS it instead of returning at once: the old early
   * return left `serveCachedAvatar` checking for a URL that wasn't
   * set yet, so it gave up and fell through to a downloader call
   * that silent-returns on the cached file — the avatar stranded
   * with no URL and no notify until something re-requested it (the
   * detail pane's big avatar, blank until a navigation). Awaiting
   * the in-flight promise is the same dedupe `displayUrlFor` uses.
   * The URL only publishes when the directory still points at this
   * path — a new photo version landing mid-resolve must not leave
   * the old photo's URL pinned in the map.
   */
  private async resolveAvatarUrl(
    number: string,
    localPath: string,
  ): Promise<void> {
    if (this.avatarUrls.has(number)) return;
    const pending = this.avatarUrlPending.get(number);
    if (pending !== undefined) {
      await pending;
      return;
    }
    const resolving = (async () => {
      try {
        const url = await displayUrlFor(localPath);
        if (this.directory.get(number)?.avatarLocalPath === localPath) {
          this.avatarUrls.set(number, url);
        }
      } catch {
        // No display URL (no Tauri bridge in the preview) — initials.
      }
    })();
    this.avatarUrlPending.set(number, resolving);
    try {
      await resolving;
    } finally {
      // Delete only this resolve's entry: a wipe (`clear`) between
      // the resolve starting and finishing must not let this
      // finally drop a NEWER resolve's entry.
      if (this.avatarUrlPending.get(number) === resolving) {
        this.avatarUrlPending.delete(number);
      }
    }
  }

  /**
   * Re-derive `isContact` over the cached conversations and re-emit
   * the list — a directory change (snapshot, delta, or load) can flip
   * the classification input `classifyConversation` reads.
   */
  private async refreshIsContact(): Promise<void> {
    const conversations = await listConversations().catch(async () => {
      // One retry: a crash can leave SQLite locked briefly, and
      // a failed launch load otherwise shows an empty list until
      // the next sync (Kristin 2026-12-04).
      await new Promise((resolve) => setTimeout(resolve, 500));
      return listConversations();
    });
    this.callbacks.onConversations(
      conversations.map((c) => ({
        ...c,
        isContact: this.directory.isContact(c.addresses ?? []),
      })),
    );
  }

  private notifyContactsChanged(): void {
    this.callbacks.onContactsChanged();
  }

  // -------------------------------------------------------------------------
  // Slice 3: send + action acks
  // -------------------------------------------------------------------------

  /**
   * The ack to `send_message`, matched by `client_message_id`. The ack
   * carries only ids, so the reconcile swaps id/status on the
   * optimistic row — the full row (signed body, server date) follows
   * via live push, which replaces it by id. When the live push won
   * the race the key is already gone and the ack is a no-op.
   */
  private async onMessageSent(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const key = asString(payload.client_message_id, "");
    const pending = this.pendingSends.get(key);
    if (key === "" || !pending) return;
    const messageId = asString(payload.message_id, "");
    if (messageId === "") return;
    const status =
      STATUS_MAP[asString(payload.status, "pending")] ?? "sending";
    await this.reconcileSend(key, {
      ...pending,
      id: messageId,
      conversationId: asString(
        payload.conversation_id,
        pending.conversationId,
      ),
      status,
      sendError: undefined,
    });
  }

  /**
   * The ack to `schedule_message`, matched by `client_message_id`:
   * the phone stored the schedule. The pending entry moves to
   * confirmed (awaiting the fired message); the app records the
   * phone's scheduled-message row id for display/debug. An
   * ack for an unknown key (a re-send's duplicate ack, or a schedule
   * from another device) is a no-op.
   */
  private onMessageScheduled(payload: Record<string, unknown>): void {
    const key = asString(payload.client_message_id, "");
    const pending = this.pendingSchedules.get(key);
    if (key === "" || !pending) return;
    const messageId = asString(payload.message_id, "");
    if (messageId === "") return;
    this.pendingSchedules.delete(key);
    this.confirmedSchedules.set(key, {
      conversationId: asString(
        payload.conversation_id,
        pending.conversationId,
      ),
      sendAt: asNumber(payload.send_at, pending.sendAt),
      messageId,
    });
    this.callbacks.onScheduleConfirmed(key, messageId);
  }

  /**
   * The ack to `cancel_scheduled`, matched by `client_message_id`:
   * the phone cancelled the schedule (or never held it — the ack is
   * idempotent). The entry clears from whichever map holds it, and
   * the app drops the local record. An ack for a key this session
   * neither tracks nor cancelled (another device's cancel, or a stale
   * ack after the fired message already cleared the record) is a
   * no-op.
   *
   * Round 71, item 19 — the ack to `cancel_scheduled_by_id` carries
   * no client key, only the phone's scheduled-message row id
   * (`message_id`): the phone-originated schedule is gone whoever
   * asked for the cancel (this desktop, or another linked device),
   * so the record clears unconditionally — no pending-membership
   * check. A `message_id` on a key-carrying ack is ignored: the key
   * path above already cleared that schedule.
   */
  private onScheduleCancelled(payload: Record<string, unknown>): void {
    const key = asString(payload.client_message_id, "");
    if (key === "") {
      const messageId = asString(payload.message_id, "");
      if (messageId === "") return;
      this.pendingCancelsById.delete(messageId);
      this.callbacks.onPhoneScheduleCancelled?.(messageId);
      return;
    }
    const tracked =
      this.pendingSchedules.has(key) ||
      this.confirmedSchedules.has(key) ||
      this.pendingCancels.has(key);
    if (!tracked) return;
    this.pendingSchedules.delete(key);
    this.confirmedSchedules.delete(key);
    this.pendingCancels.delete(key);
    this.callbacks.onScheduleCancelled(key);
  }

  /**
   * Re-send every schedule still awaiting its ack (reconnect path):
   * the same client key, so the phone's dedup makes it safe even if
   * the schedule went through before the drop. A failed re-invoke
   * leaves the entry pending — the next reconnect retries it.
   */
  private async resendPendingSchedules(): Promise<void> {
    for (const [key, schedule] of this.pendingSchedules) {
      try {
        await invokeScheduleMessage(
          schedule.conversationId,
          schedule.body,
          key,
          schedule.sendAt,
        );
      } catch {
        // Session dropped again — stays pending for the next reconnect.
      }
    }
  }

  /**
   * Fail every tracked schedule (the hub changed — these belong to
   * the old phone and can never ack or fire here). Their local
   * records go, with an error dialog each (the dialog state holds
   * only the last one).
   */
  private failTrackedSchedules(): void {
    const keys = [
      ...this.pendingSchedules.keys(),
      ...this.confirmedSchedules.keys(),
    ];
    this.pendingSchedules.clear();
    this.confirmedSchedules.clear();
    // A cancel in flight belongs to the old phone too — its ack can
    // never arrive, and a late `message_failed` must not surface as
    // a cancel error for a record that is already gone.
    this.pendingCancels.clear();
    this.pendingCancelsById.clear();
    for (const key of keys) {
      this.callbacks.onScheduleFailed(
        key,
        "hub_changed",
        "The linked phone changed — this scheduled message is no longer tracked on this device.",
      );
    }
  }

  /**
   * The phone refused or failed the send. The pending entry is KEPT —
   * the retry reuses the same key — except for `unknown_conversation`,
   * where the conversation is gone and no retry can help: the entry
   * goes and the app drops the row. A failure for a reconciled key
   * (a retried send refused again) reaches the real row the same way.
   *
   * `upload_expired` (Slice 4) is the one code the engine recovers
   * from itself: the staged upload is gone (TTL sweep, cache clear),
   * so the pending entry's kept bytes are re-uploaded and the send is
   * re-invoked with the same key — still dedup-safe. One automatic
   * re-upload per key; a second `upload_expired` fails the row.
   */
  private async onMessageFailed(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const key = asString(payload.client_message_id, "");
    const code = asString(payload.code, "internal");
    const message = asString(
      payload.message,
      "Your phone couldn't send this message.",
    );
    // Round 71, item 19 — a failed by-id CANCEL, answered by
    // `message_failed` carrying the phone's row id (`message_id`) and
    // no client key. Only a row id this desktop actually tried to
    // cancel counts (another device's failed cancel is its own error
    // to show); the entry stays, with an error dialog. A failure with
    // neither key is not a failure this desktop can route — it is
    // dropped silently.
    if (key === "") {
      const messageId = asString(payload.message_id, "");
      if (messageId !== "" && this.pendingCancelsById.has(messageId)) {
        this.pendingCancelsById.delete(messageId);
        this.callbacks.onPhoneScheduleCancelFailed?.(messageId, code, message);
      }
      return;
    }
    // A failed CANCEL, answered by `message_failed` (the contract
    // reserves that for a genuine internal failure — an unknown or
    // already-fired key acks instead). Checked BEFORE the failed-
    // schedule branch below: the entry is KEPT, with an error dialog
    // — the phone still holds the schedule, so dropping the record
    // would leave a message that fires with no way to cancel it.
    if (this.pendingCancels.has(key)) {
      this.pendingCancels.delete(key);
      this.callbacks.onScheduleCancelFailed(key, code, message);
      return;
    }
    // A failed schedule: the phone refused it, or failed it at fire
    // time — the local record goes, with an error dialog. The entry
    // is NOT kept for retry: the phone never stored this schedule, so
    // a fresh schedule (a new key) cannot double-fire.
    if (
      this.pendingSchedules.has(key) ||
      this.confirmedSchedules.has(key)
    ) {
      this.pendingSchedules.delete(key);
      this.confirmedSchedules.delete(key);
      this.callbacks.onScheduleFailed(key, code, message);
      return;
    }
    if (code === "upload_expired") {
      const media = this.pendingMediaSends.get(key);
      const pending = this.pendingSends.get(key);
      const retries = this.uploadExpiredRetries.get(key) ?? 0;
      if (media && pending && retries < 1) {
        this.uploadExpiredRetries.set(key, retries + 1);
        try {
          for (const item of media.items) {
            if (item.bytes === null || item.uploadIndex < 0) continue;
            await this.uploader.upload(
              key,
              item.uploadIndex,
              item.bytes,
              item.mimeType,
              item.fileName,
            );
          }
          await sendMessage(
            media.conversationId,
            media.body,
            key,
            media.replyToMessageId,
            media.wire,
          );
          return;
        } catch (err) {
          // The re-upload / re-send failed — the row fails with the
          // new error, not the stale `upload_expired`.
          const retryCode =
            err instanceof UploadError ? err.code : "not_connected";
          this.callbacks.onSendFailed({
            messageId: pending.id,
            conversationId: pending.conversationId,
            code: retryCode,
            message:
              err instanceof Error
                ? err.message
                : "Couldn't reach your phone.",
          });
          return;
        }
      }
      // No pending media entry (or the re-upload already ran once) —
      // fall through and fail the row below.
    }
    const pending = this.pendingSends.get(key);
    if (pending) {
      if (code === "unknown_conversation") this.pendingSends.delete(key);
      this.callbacks.onSendFailed({
        messageId: pending.id,
        conversationId: pending.conversationId,
        code,
        message,
      });
      return;
    }
    for (const [realId, reconciled] of this.reconciledSends) {
      if (reconciled.key !== key) continue;
      if (code === "unknown_conversation") {
        this.reconciledSends.delete(realId);
      }
      this.callbacks.onSendFailed({
        messageId: realId,
        conversationId: reconciled.conversationId,
        code,
        message,
      });
      return;
    }
    // Unknown key: a late failure for a send reconciled long ago, or
    // from another device — nothing to fail here.
  }

  /**
   * The ack for every action type. `ok: true` keeps the optimistic
   * change (the live `conversation_updated` / `message_updated`
   * confirms it); `ok: false` reverts it via `onActionReverted`.
   * Mark-read acks also clear the coalescing flag, success or failure.
   * One exception: a reaction whose SMS didn't go out (`send_failed`)
   * stays set on the phone — the phone's own behavior — so the
   * desktop's optimistic reaction matches and there is nothing to
   * revert.
   */
  private async onActionResult(payload: Record<string, unknown>): Promise<void> {
    const action = asString(payload.action, "");
    // `create_conversation` is NOT a write-back action — it carries
    // no `conversation_id` and made no optimistic change — so it
    // branches here, before the write-back check below would drop it
    // (and before the missing-`conversation_id` guard). A refusal
    // goes to the dialog, which stays open and shows the phone's
    // message. `ok: true` needs nothing: the `conversation_created`
    // frame carries the result.
    if (action === "create_conversation") {
      if (asBool(payload.ok)) return;
      this.clearCreateTimeout();
      // TEMP-DIAG: the phone refused the create (code only).
      diag(
        "error",
        `create refused (${asString(payload.code, "internal")})`,
      );
      this.callbacks.onConversationCreateFailed({
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't create the group.",
        ),
      });
      return;
    }
    // Round 36: `create_note` — same shape as `create_conversation`
    // (no `note_id`, no optimistic change). `ok: true` needs nothing:
    // the `note_created` frame carries the result.
    if (action === "create_note") {
      if (asBool(payload.ok)) return;
      this.clearCreateNoteTimeout();
      diag(
        "error",
        `note create refused (${asString(payload.code, "internal")})`,
      );
      this.callbacks.onNoteCreateFailed({
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't create the note.",
        ),
      });
      return;
    }
    // Round 36: the note write-backs — `rename_note`,
    // `delete_note`, `delete_note_message`, `set_note_pin`,
    // `set_note_archived`, `edit_note_message`. They carry a
    // `note_id` (and a `message_id` for the entry actions), not a
    // `conversation_id`, so they branch here, before the
    // `conversation_id` guard below would drop them. `ok: true`
    // needs nothing: the live `note_updated` / `note_deleted` /
    // `note_message_deleted` / `note_message_updated` push confirms
    // it. A refusal reverts the optimistic change.
    if (
      action === "rename_note" ||
      action === "delete_note" ||
      action === "delete_note_message" ||
      action === "set_note_pin" ||
      action === "set_note_archived" ||
      action === "edit_note_message"
    ) {
      if (asBool(payload.ok)) return;
      const noteId = asString(payload.note_id, "");
      if (noteId === "") return;
      const messageId = asString(payload.message_id, "");
      this.callbacks.onNoteActionReverted({
        action,
        noteId,
        ...(messageId !== "" ? { messageId } : {}),
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't apply this change.",
        ),
      });
      return;
    }
    // `set_contact_photo` is NOT a write-back action either — it
    // carries an address, not a conversation, and made no optimistic
    // change to revert: the local choice STAYS applied on a refusal
    // (the detail pane only shows the reason). The reply echoes the
    // address, so it attributes to exactly one in-flight pick. `ok:
    // true` clears any earlier failure for the address; the phone's
    // photo sync brings the same image back next.
    if (action === "set_contact_photo") {
      const address = asString(payload.address, "");
      if (address !== "") {
        const number = this.directory.lookupNumber(address) ?? address;
        this.pendingContactPhotos.delete(number);
      }
      if (asBool(payload.ok)) {
        if (address !== "") this.callbacks.onContactPhotoSaved(address);
        return;
      }
      // TEMP-DIAG: the phone refused the photo (code only).
      diag(
        "error",
        `contact photo refused (${asString(payload.code, "internal")})`,
      );
      this.callbacks.onContactPhotoFailed({
        address,
        code: asString(payload.code, "internal"),
        message: `Couldn't save the photo on the phone — ${asString(
          payload.message,
          "your phone couldn't save it.",
        )}`,
      });
      return;
    }
    // `set_category_muted` carries a category, not a conversation —
    // it branches here, before the `conversation_id` guard below
    // would drop it. `ok: true` needs nothing: the phone re-sends the
    // full `category_mutes` set on change, which is the confirmation.
    // A refusal reverts the optimistic toggle; the reply echoes the
    // category, so the revert attributes to exactly one toggle.
    if (action === "set_category_muted") {
      if (asBool(payload.ok)) return;
      const category = asCategory(payload.category);
      this.callbacks.onActionReverted({
        action,
        ...(category !== null ? { category } : {}),
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't apply this change.",
        ),
      });
      return;
    }
    // `set_maps_provider` carries a provider + marker, not a
    // conversation — it branches here, before the
    // `conversation_id` guard below would drop it. `ok: true`
    // needs nothing: the phone re-sends the full `maps_provider`
    // state on change, which is the confirmation. A refusal
    // reverts the optimistic pick; the reply carries no echo (one
    // setting, one in-flight write at most, so there is nothing
    // to attribute) — the app reverts to the last
    // phone-confirmed value either way.
    if (action === "set_maps_provider") {
      if (asBool(payload.ok)) return;
      this.callbacks.onActionReverted({
        action,
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't apply this change.",
        ),
      });
      return;
    }
    // GAP 12-desktop: `set_encryption_setting` carries a setting,
    // not a conversation — it branches here, before the
    // `conversation_id` guard below would drop it. `ok: true`
    // needs nothing: the phone re-sends the full
    // `encryption_settings` set on change, which is the
    // confirmation. A refusal (including `unknown_setting`)
    // reverts the optimistic toggle; the reply echoes the setting
    // when it carries one, so the revert attributes to exactly
    // one toggle.
    if (action === "set_encryption_setting") {
      if (asBool(payload.ok)) return;
      const setting = asString(payload.setting, "");
      this.callbacks.onActionReverted({
        action,
        ...(isEncryptionSettingKey(setting) ? { setting } : {}),
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't apply this change.",
        ),
      });
      return;
    }
    // Round 73 follow-up: `set_display_setting` carries a setting,
    // not a conversation — it branches here, before the
    // `conversation_id` guard below would drop it. `ok: true`
    // needs nothing: the phone re-sends the full
    // `display_settings` set on change, which is the
    // confirmation. A refusal (including `unknown_setting`)
    // reverts the optimistic change; the reply echoes the setting
    // when it carries one, so the revert attributes to exactly
    // one value.
    if (action === "set_display_setting") {
      if (asBool(payload.ok)) return;
      const setting = asString(payload.setting, "");
      this.callbacks.onActionReverted({
        action,
        ...(isDisplaySettingKey(setting) ? { setting } : {}),
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't apply this change.",
        ),
      });
      return;
    }
    // Round 74 — profile sync: `set_profile` carries a display
    // name + avatar, not a conversation — it branches here,
    // before the `conversation_id` guard below would drop it.
    // `ok: true` needs nothing: the phone re-sends the full
    // `own_profile` frame on change, which is the confirmation.
    // A refusal reverts the optimistic profile edit.
    if (action === "set_profile") {
      if (asBool(payload.ok)) return;
      this.callbacks.onActionReverted({
        action,
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't apply this change.",
        ),
      });
      return;
    }
    // Round 42: `set_e2e_verified` / `retry_e2e_probe` carry an
    // address, not a conversation — they branch here, before the
    // `conversation_id` guard below would drop them. `ok: true`
    // needs nothing: the phone re-sends the full
    // `e2e_safety_numbers` set on change, which is the confirmation.
    // A refusal reverts the optimistic toggle (verify) or reports
    // the failed retry; the reply echoes the address, so the revert
    // attributes to exactly one peer.
    //
    // A probe answer ALSO reports through `onE2eProbeResult` (ok or
    // refused): the app clears the box's RETRYING state on it, and
    // an ok:true answer with `budget_exhausted` surfaces as its
    // own notice — the retry SUCCEEDED, so it must never reach the
    // error path.
    if (action === "set_e2e_verified" || action === "retry_e2e_probe") {
      if (action === "retry_e2e_probe") {
        this.callbacks.onE2eProbeResult?.({
          address: asString(payload.address, ""),
          ok: asBool(payload.ok),
          ...(payload.code !== undefined
            ? { code: asString(payload.code, "internal") }
            : {}),
          ...(payload.message !== undefined
            ? { message: asString(payload.message, "") }
            : {}),
          budgetExhausted:
            asBool(payload.ok) && asBool(payload.budget_exhausted),
        });
      }
      if (asBool(payload.ok)) return;
      const address = asString(payload.address, "");
      this.callbacks.onActionReverted({
        action,
        ...(address !== "" ? { address } : {}),
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't apply this change.",
        ),
      });
      return;
    }
    // E2E edit/delete carry a `message_id`, not a conversation —
    // they branch here, before the `conversation_id` guard below
    // would drop them. The pending map names the conversation (a
    // payload `conversation_id`, when the hub echoes one, wins).
    // `ok: true` confirms: an edit's backup clears (the
    // `message_updated` carries the authoritative fields), a
    // delete's attachment files go. A refusal restores the cache
    // row from the backup and reverts React.
    if (action === "edit_message" || action === "delete_message") {
      const messageId = asString(payload.message_id, "");
      if (messageId === "") return;
      const pendingMessage =
        action === "edit_message"
          ? this.pendingEdits.get(messageId)
          : this.pendingDeletes.get(messageId)?.message;
      const conversationId =
        asString(payload.conversation_id, "") ||
        pendingMessage?.conversationId ||
        "";
      if (asBool(payload.ok)) {
        if (action === "edit_message") {
          this.pendingEdits.delete(messageId);
        } else {
          await this.confirmPendingDelete(messageId);
        }
        return;
      }
      if (action === "edit_message") {
        await this.restorePendingEdit(messageId);
      } else {
        await this.restorePendingDelete(messageId);
      }
      this.callbacks.onActionReverted({
        action,
        ...(conversationId !== "" ? { conversationId } : {}),
        messageId,
        code: asString(payload.code, "internal"),
        message: asString(
          payload.message,
          "Your phone couldn't apply this change.",
        ),
      });
      return;
    }
    if (!isWriteBackAction(action)) return;
    const conversationId = asString(payload.conversation_id, "");
    // Every action carries its conversation except `mark_all_read`,
    // which has none.
    if (action !== "mark_all_read" && conversationId === "") return;
    if (action === "mark_read") {
      this.markReadInFlight.delete(conversationId);
    }
    if (action === "mark_all_read") this.markAllReadInFlight = false;
    if (asBool(payload.ok)) return;
    const code = asString(payload.code, "internal");
    if (action === "set_reaction" && code === "send_failed") return;
    const messageId = asString(payload.message_id, "");
    this.callbacks.onActionReverted({
      action,
      ...(conversationId !== "" ? { conversationId } : {}),
      ...(messageId !== "" ? { messageId } : {}),
      code,
      message: asString(
        payload.message,
        "Your phone couldn't apply this change.",
      ),
    });
  }

  /**
   * One reconcile, three callers: the `message_sent` ack, the live
   * push carrying a matching `client_message_id`, and — implicitly —
   * the `sync_complete` refresh, which replaces React state from the
   * cache and drops any optimistic row the ack never reconciled.
   * Whichever arrives first wins; the second is a no-op (the key is
   * gone) and an idempotent cache upsert.
   *
   * The callback fires BEFORE the cache write: if the write throws,
   * the dispatch error path reports it, but the row is already
   * reconciled in React state — never stranded as "sending".
   */
  private async reconcileSend(
    key: string,
    realMessage: Message,
  ): Promise<void> {
    if (this.droppedSendKeys.has(key)) {
      await this.discardDroppedSend(realMessage);
      return;
    }
    const optimistic = this.pendingSends.get(key);
    if (!optimistic) return;
    this.pendingSends.delete(key);
    // Keep the ORIGINAL body for a later retry (see the field comment).
    this.reconciledSends.set(realMessage.id, {
      key,
      conversationId: optimistic.conversationId,
      body: optimistic.body,
      ...(optimistic.replyToMessageId !== undefined &&
      optimistic.replyToMessageId !== null
        ? { replyToMessageId: optimistic.replyToMessageId }
        : {}),
    });
    // A media send's staged bytes move to the linking map (keyed by
    // the real message id), and the optimistic row's Blob URLs are
    // revoked — the reconciled row replaces it now. When the real row
    // already carries its attachments (the live-push path), the link
    // runs before the callback so React renders the local media at
    // once; on the ack path the link waits for the live push / batch.
    const media = this.pendingMediaSends.get(key);
    if (media) {
      this.pendingMediaSends.delete(key);
      for (const item of media.items) {
        if (item.previewUrl?.startsWith("blob:")) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
      this.linkingMedia.set(realMessage.id, { key, items: media.items });
      await this.linkStagedFiles(realMessage);
    }
    this.callbacks.onSendReconciled(optimistic.id, realMessage);
    await upsertMessages([realMessage]);
    this.maxStoredId = maxId(this.maxStoredId, realMessage.id);
    await this.persistCursor();
    // Round 35 — sticky: this desktop sent a message in the thread,
    // so the conversation un-sticks (the live push for the same
    // message takes the reconcile path in `onMessageNew` and never
    // reaches the receive-time hook there).
    await this.applyStickyForMessages(realMessage.conversationId, [
      realMessage,
    ]);
  }

  /**
   * Link an own-sent media message's staged files to its real
   * attachments (§2.8): match by order + size (the phone preserves
   * attachment order and stores the exact bytes it received), move
   * each staged file into the cache under the new attachment id, and
   * set `local_path` — the reconciled row renders the local file
   * immediately, with no download. Stickers have no bytes to link
   * (their render downloads lazily like any attachment); a size
   * mismatch (defensive only) falls back to lazy download too.
   * No-op unless the message is a reconciled media send still waiting
   * for its link.
   */
  private async linkStagedFiles(message: Message): Promise<void> {
    const linking = this.linkingMedia.get(message.id);
    if (!linking || !this.hubId) return;
    const attachments = message.syncAttachments ?? [];
    if (attachments.length === 0) return;
    this.linkingMedia.delete(message.id);
    for (
      let i = 0;
      i < attachments.length && i < linking.items.length;
      i++
    ) {
      const staged = linking.items[i];
      const attachment = attachments[i];
      if (staged.bytes === null) continue;
      if (staged.sizeBytes !== attachment.sizeBytes) continue;
      const relativePath = cacheRelativePath(
        this.hubId,
        attachment.id,
        staged.mimeType,
      );
      try {
        await writeVerifiedFile(relativePath, staged.bytes);
        await setAttachmentLocalPath(attachment.id, relativePath);
      } catch {
        continue;
      }
      attachment.localPath = relativePath;
      this.callbacks.onAttachmentReady(
        attachment.id,
        message.id,
        relativePath,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Slice 4: attachment frames
  // -------------------------------------------------------------------------

  private async onAttachmentChunk(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const attachmentId = asString(payload.attachment_id, "");
    if (attachmentId === "") return;
    // Round 36: a note attachment's chunks route under the namespaced
    // id (the downloader's maps key on it).
    const downloadId = this.noteAttachmentIds.has(attachmentId)
      ? noteAttachmentId(attachmentId)
      : attachmentId;
    await this.downloader.handleChunk(
      downloadId,
      asNumber(payload.offset, 0),
      asString(payload.data_base64url, ""),
      asBool(payload.final),
      asStringOrNull(payload.sha256) ?? undefined,
      asNumberOrNull(payload.size_bytes) ?? undefined,
    );
  }

  private onAttachmentError(payload: Record<string, unknown>): void {
    const attachmentId = asString(payload.attachment_id, "");
    if (attachmentId === "") return;
    const downloadId = this.noteAttachmentIds.has(attachmentId)
      ? noteAttachmentId(attachmentId)
      : attachmentId;
    this.downloader.handleError(downloadId);
  }

  private onUploadReady(payload: Record<string, unknown>): void {
    const key = asString(payload.client_message_id, "");
    const index = asNumber(payload.index, -1);
    if (key !== "" && index >= 0) this.uploader.handleReady(key, index);
  }

  private onUploadDone(payload: Record<string, unknown>): void {
    const key = asString(payload.client_message_id, "");
    const index = asNumber(payload.index, -1);
    if (key !== "" && index >= 0) this.uploader.handleDone(key, index);
  }

  private onUploadError(payload: Record<string, unknown>): void {
    const key = asString(payload.client_message_id, "");
    const index = asNumber(payload.index, -1);
    if (key === "" || index < 0) return;
    this.uploader.handleError(
      key,
      index,
      asString(payload.code, "internal"),
      asString(payload.message, "Your phone couldn't receive this file."),
    );
  }

  /**
   * Fail every pending send (the socket dropped, so their acks are
   * lost). The entries stay for retry; the app marks the rows failed.
   * Idempotent — the app re-marks the same rows on a repeated call.
   */
  private failPendingSends(): void {
    for (const optimistic of this.pendingSends.values()) {
      this.callbacks.onSendFailed({
        messageId: optimistic.id,
        conversationId: optimistic.conversationId,
        code: "not_connected",
        message: "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Fill in reply quotes — delegates to the exported
   * `resolveMessageQuotes` with the engine's contact directory, so
   * the live paths (`onMessagesBatch`, `onMessageNew`) and the
   * DB-load paths (`pushThread`, `onSyncComplete`, `loadCache`) all
   * resolve through the same logic.
   */
  private async resolveQuotes(batch: Message[]): Promise<void> {
    await resolveMessageQuotes(batch, (address) =>
      this.directory.lookup(address)?.displayName,
    );
  }

  /**
   * Fill in note reply quotes — delegates to the exported
   * `resolveNoteMessageQuotes`, so the live paths and the DB-load
   * paths (`onSyncComplete`, `loadCache`) all resolve through the
   * same logic.
   */
  private async resolveNoteQuotes(batch: NoteMessage[]): Promise<void> {
    await resolveNoteMessageQuotes(batch);
  }

  /** Persist the cursor after a live message lands (cheap, one row). */
  private async persistCursor(): Promise<void> {
    if (!this.syncState) return;
    this.syncState = {
      ...this.syncState,
      globalLastMessageId: this.maxStoredId,
      noteLastMessageId: this.maxStoredNoteId,
      lastSyncAt: Date.now(),
    };
    await saveSyncState(this.syncState);
  }

  /**
   * Gap-fill: any conversation whose history is incomplete gets a
   * `messages_request` from its stored frontier, until complete. This
   * is the resume path after a dropped connection and the repair path
   * for a single conversation.
   */
  private async startGapFill(): Promise<void> {
    const conversations = await listConversations().catch(async () => {
      // One retry: a crash can leave SQLite locked briefly, and
      // a failed launch load otherwise shows an empty list until
      // the next sync (Kristin 2026-12-04).
      await new Promise((resolve) => setTimeout(resolve, 500));
      return listConversations();
    });
    this.gapFillQueue = conversations
      .filter((c) => !c.historyComplete)
      .map((c) => c.id);
    if (this.gapFillQueue.length === 0) return;
    this.gapFillActive = true;
    await this.pumpGapFill();
  }

  private async pumpGapFill(): Promise<void> {
    const id = this.gapFillQueue[0];
    if (!id) {
      this.gapFillActive = false;
      return;
    }
    const conversations = await listConversations().catch(async () => {
      // One retry: a crash can leave SQLite locked briefly, and
      // a failed launch load otherwise shows an empty list until
      // the next sync (Kristin 2026-12-04).
      await new Promise((resolve) => setTimeout(resolve, 500));
      return listConversations();
    });
    const conversation = conversations.find((c) => c.id === id);
    const beforeId = conversation?.minSyncedId ?? "0";
    await this.requestPage(id, beforeId);
  }

  private async requestPage(
    conversationId: string,
    beforeId: string,
  ): Promise<void> {
    try {
      await requestMessages(conversationId, beforeId, GAP_FILL_LIMIT);
    } catch {
      // Session dropped mid-fill: stop quietly — the reconnect resumes
      // from the stored frontiers.
      this.gapFillActive = false;
      this.gapFillQueue = [];
    }
  }

  /**
   * One fetch-on-open page. Unlike `requestPage`, a failure here
   * touches only the fetch: the conversation leaves the in-flight set
   * (the next open retries) and gap-fill is left alone — a fetch
   * failure is not a gap-fill failure.
   */
  private async requestFetchPage(
    conversationId: string,
    beforeId: string,
  ): Promise<void> {
    try {
      await requestMessages(conversationId, beforeId, GAP_FILL_LIMIT);
    } catch {
      // Session dropped mid-fetch (or never connected): stop quietly
      // — the next open retries, and the reconnect resumes from the
      // stored frontiers.
      this.fetchInFlight.delete(conversationId);
    }
  }

  /** Push one thread's freshly fetched messages into React state. */
  private async pushThread(conversationId: string): Promise<void> {
    const messages = await listMessages(conversationId).catch(() => []);
    // The cache keeps only `replyToMessageId` — re-resolve the quote
    // snapshots before handing the thread to the UI, or no quote
    // renders (not even "Message unavailable").
    await this.resolveQuotes(messages);
    this.callbacks.onThreadMessages(conversationId, messages);
  }

  // -------------------------------------------------------------------------
  // Round 36: notes — gap-fill (mirror of the conversation walk, own queue)
  // -------------------------------------------------------------------------

  /**
   * Gap-fill for notes: after a full sync, notes with an unfinished
   * history walk their entries from the phone (`note_messages_request`
   * pages newest-first like the conversation walk). A note deleted
   * mid-walk just ends its page with no rows.
   */
  private async startNoteGapFill(): Promise<void> {
    if (this.noteGapFillActive) return;
    const notes = await notesDb.listNotes().catch(() => []);
    this.noteGapFillQueue = notes
      .filter((n) => !n.historyComplete)
      .map((n) => n.id);
    if (this.noteGapFillQueue.length === 0) return;
    this.noteGapFillActive = true;
    await this.pumpNoteGapFill();
  }

  private async pumpNoteGapFill(): Promise<void> {
    const noteId = this.noteGapFillQueue[0];
    if (noteId === undefined) {
      this.noteGapFillActive = false;
      return;
    }
    const note = await notesDb.getNote(noteId).catch(() => null);
    if (!note) {
      // Deleted mid-walk: skip it.
      this.noteGapFillQueue.shift();
      await this.pumpNoteGapFill();
      return;
    }
    await this.requestNotePage(noteId, note.minSyncedId ?? "0");
  }

  /** One gap-fill page for one note (the first page starts at "0"). */
  private async requestNotePage(
    noteId: string,
    beforeId: string,
  ): Promise<void> {
    try {
      await invokeRequestNoteMessages(noteId, beforeId, GAP_FILL_LIMIT);
    } catch {
      // The session dropped mid-walk: stop the walk (the next sync
      // restarts it — the frontier rows say which notes are
      // incomplete) instead of spinning on a dead socket.
      this.noteGapFillQueue = [];
      this.noteGapFillActive = false;
    }
  }

  /**
   * One fetch-on-open page for one note. The gap-fill queue and the
   * fetch walk are separate: a fetch page is answered by the same
   * `note_messages_batch` handler, which routes on the in-flight set
   * (see `onNoteMessagesBatch`).
   */
  private async requestFetchNotePage(
    noteId: string,
    beforeId: string,
  ): Promise<void> {
    try {
      await invokeRequestNoteMessages(noteId, beforeId, GAP_FILL_LIMIT);
    } catch {
      // The session dropped mid-fetch: stop the walk quietly — the
      // next open retries (the in-flight entry clears so it can).
      this.fetchNoteInFlight.delete(noteId);
    }
  }

  /** Push one note's freshly fetched entries into React state. */
  private async pushNoteThread(noteId: string): Promise<void> {
    const messages = await notesDb
      .listNoteMessages(noteId)
      .catch(() => []);
    // The cache keeps only `replyToMessageId` — re-resolve the
    // quote snapshots before handing the thread to the UI, like
    // the sync-complete refresh does, or a re-pulled thread loses
    // its reply quotes.
    await this.resolveNoteQuotes(messages);
    this.callbacks.onNoteThreadMessages(noteId, messages);
  }
}
