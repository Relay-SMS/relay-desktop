import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { ConversationList, type ConversationListActions } from "./components/ConversationList";
import { ThreadView, stagedAttachment } from "./components/ThreadView";
import { DetailPane } from "./components/DetailPane";
import { ExportPrintView } from "./components/ExportPrintView";
import { MediaLightbox, type ForwardTarget } from "./components/MediaLightbox";
import { SettingsView } from "./components/SettingsView";
import { Sidebar, type CategoryTabData } from "./components/Sidebar";
import { Dialog } from "./components/Dialog";
import { SafetyNumberDialog } from "./components/SafetyNumberDialog";
import { NewGroupDialog } from "./components/NewGroupDialog";
import { NewMessageDialog } from "./components/NewMessageDialog";
import { NewNoteDialog } from "./components/NewNoteDialog";
import { CallPopup, useClosingCallPopup } from "./components/CallPopup";
import { ContactPicker } from "./components/ContactPicker";
import { IncomingCallPopup } from "./components/IncomingCallPopup";
import { ScheduleDialog } from "./components/ScheduleDialog";
import { SyncDialog } from "./components/SyncDialog";
import { SyncModePrompt } from "./components/SyncModePrompt";
import { VaultPinGate } from "./components/VaultPinGate";
import "./components/ChatColors.css";
import {
  accentValueString,
  deriveAccentVars,
  parseAccentValue,
} from "./lib/accent";
import {
  getChatBackground,
  getChatBrightness,
} from "./lib/chatBackground";
import { resolveAccentGradient } from "./lib/chatGradients";
import {
  absolutePathFor,
  base64urlDecode,
  decryptNoteFileToTemp,
  deleteAttachmentFile,
  noteAttachmentId,
  readCachedFile,
} from "./lib/attachments";
import { useAttachmentSave } from "./lib/attachmentSave";
import {
  parseVaultPinSettings,
  vaultPinGateActive,
  vaultPinVerifierKey,
  type VaultPinSettings,
} from "./lib/vaultPin";
import {
  AUTO_CONNECT_SCAN_TIMEOUT_SECS,
  clearsSuppression,
  findKnownHub,
  findKnownHubTunnelIp,
  nextScanDelayMs,
  remoteDialDue,
  shouldWatch,
} from "./lib/autoConnect";
import { loadCacheHubId } from "./lib/cacheHub";
import { getChatColor, setChatColor } from "./lib/chatColors";
import { prepareContactPhoto } from "./lib/contactPhoto";
import { DIALOG_EXIT_MS, prefersReducedMotion } from "./lib/dialogExit";
import { isDownloadedSticker, isStickerAttachment } from "./lib/stickers";
import { nanpSuffix, normalizePhone, samePhoneNumber } from "./lib/contacts";
import { resolveE2ePeerAddress } from "./lib/e2e";
import {
  findDirectConversation,
  isLightboxMimeType,
  lightboxItems,
} from "./lib/lightbox";
import { MOCK_CONVERSATIONS, MOCK_MESSAGES } from "./lib/mockData";
import {
  previewAfterMessageChange,
  type DeleteMessageScope,
} from "./lib/messageEditDelete";
import type { SettingsSectionId } from "./lib/settingsSections";
import {
  CATEGORY_ORDER,
  builtinCategoryKey,
  classifyConversation,
  customCategoryKey,
  resolveEffectiveCategoryKeys,
  type MessageCategory,
  type SyncedCustomCategory,
} from "./lib/categories";
import {
  parseMapsProvider,
  type MapsProvider,
} from "./lib/smartActions";
import {
  deleteConversation as deleteConversationFromDb,
  deleteDelayedSend as deleteDelayedSendFromDb,
  getConversation,
  listAllMessages,
  listAllNoteMessages,
  listConversations,
  listDelayedSends,
  listNotes,
  listScheduledMessages,
  markConversationRead,
  replaceScheduledMessages,
  saveDelayedSend as saveDelayedSendToDb,
  updateConversationFlags,
  updateNoteFields,
  type ConversationFlags,
  type NoteFieldPatch,
} from "./lib/db";
import {
  dueDelayedSends,
  makePendingDelayedSend,
  parseDelayedSendSeconds,
  type DelayedSendSeconds,
  type PendingDelayedSend,
} from "./lib/delayedSend";
import {
  DEFAULT_HUB_PORT,
  connectToPhone,
  getConnectionStatus,
  isTauri,
  listKnownHubs,
  onConnectionState,
  scanForPhones,
  type ConnectionStatus,
  type DiscoveredPhone,
} from "./lib/link";
import {
  DELTA_SYNC_DIALOG_DELAY_MS,
  SyncEngine,
  resolveMapsProviderSync,
  resolveMessageQuotes,
  resolveNoteMessageQuotes,
  shouldShowSyncDialog,
  type SyncUiState,
} from "./lib/sync";
import {
  dismissNotificationsForConversation,
  listenForNotificationCallActions,
  listenForNotificationClicks,
  notificationAvatarAddress,
  resolveNotificationIcon,
  sendCallNotification,
  sendMessageNotification,
  shouldNotify,
  shouldNotifyCall,
  syncBadgeCount,
  syntheticConversationForMessage,
  type NotificationIconReason,
} from "./lib/notifications";
import {
  ensureInitialsAvatarIcon,
  initialsAvatarSpecForCall,
  initialsAvatarSpecForMessage,
} from "./lib/notificationAvatar";
import { diag } from "./lib/diag"; // Error log (local-only, see src/lib/diag.ts)
import {
  dismissCall,
  isPartyThreadOpen,
  showCall,
  startOutgoingCall,
  useCallState,
  type CallParty,
} from "./lib/calls";
import {
  answerIncomingCall,
  declineIncomingCall,
  getHfpStatus,
  initHfp,
  useHfpStatus,
} from "./lib/hfp";
import {
  mergeNoteMessageNew,
  mergeNoteThreadMessages,
  reconcileNoteMessage,
} from "./lib/noteMessages";
import {
  applyNotePlacements,
  noteCategoryKeys,
} from "./lib/notePlacement";
import { formatPhoneNumberForDisplay } from "./lib/phoneFormat";
import { toggleReaction } from "./lib/reactions";
import { voiceLabel } from "./lib/voiceRecorder";
import {
  loadVoiceCompatMode,
  loadVoiceLimitLength,
  saveVoiceCompatMode,
  saveVoiceLimitLength,
} from "./lib/voiceSettings";
import type { TypingSendersByConversation } from "./lib/typing";
import { TypingSender } from "./lib/typingSend";
import { PresenceSender } from "./lib/presenceSend";
import type {
  GroupPresenceByConversation,
  PresenceByConversation,
} from "./lib/presence";
import { computeReadUpTo, hasNewIncomingSince } from "./lib/readReceipts";
import { loadJson, loadStringArray, saveJson } from "./lib/prefs";
import type {
  Conversation,
  E2eNotice,
  E2ePeer,
  E2eProbeMethod,
  EncryptionSettingKey,
  EncryptionSettings,
  DisplaySettingKey,
  DisplaySettings,
  ListDensityOption,
  ListView,
  Message,
  Note,
  NoteMessage,
  OwnProfile,
  PeerProfile,
  PinnedEntry,
  PreviewModeOption,
  ScheduledMessage,
  SendDisabledReason,
  SortOrder,
  StagedItem,
  SyncAttachment,
  TextScaleOption,
  ThemePreference,
} from "./lib/types";
import { DEFAULT_ENCRYPTION_SETTINGS } from "./lib/types";
import {
  DEFAULT_OWN_PROFILE,
  peerAvatarSrc,
} from "./lib/types";

type View = "chat" | "settings";

type DialogState =
  | { kind: "new-group" }
  | { kind: "new-message" }
  | { kind: "new-note" }
  | { kind: "call-picker" }
  | { kind: "schedule"; conversationId: string }
  | { kind: "delete-conversation"; id: string }
  | { kind: "action-error"; title: string; body: string }
  // Round 42: the safety-number view for a 1:1 peer — the dialog
  // reads the peer from App state by address.
  | { kind: "safety-number"; address: string }
  // The encryption box's probe-budget notice: the retry SUCCEEDED
  // but spent the peer's last probe-budget slot — its own dialog,
  // never the error path (the user needs the reset pointer, not a
  // failure). The dialog reads the contact name from App state by
  // address, like the safety-number view.
  | { kind: "e2e-budget-exhausted"; address: string };

const THEME_STORAGE_KEY = "relay.theme";
const ACCENT_STORAGE_KEY = "relay.accent";
const SORT_STORAGE_KEY = "relay.sort";
const PINNED_STORAGE_KEY = "relay.pinned";
const MUTED_STORAGE_KEY = "relay.muted";
const ARCHIVED_STORAGE_KEY = "relay.archived";
const BLOCKED_STORAGE_KEY = "relay.blocked";
const DETAIL_STORAGE_KEY = "relay.detailOpen";
const SIDEBAR_STORAGE_KEY = "relay.sidebarCollapsed";
const AMOLED_STORAGE_KEY = "relay.amoled";
const TEXT_SCALE_STORAGE_KEY = "relay.textScale";
const DENSITY_STORAGE_KEY = "relay.density";
const SHOW_AVATARS_STORAGE_KEY = "relay.showAvatars";
const SHOW_CATEGORIES_STORAGE_KEY = "relay.showCategories";
const PREVIEW_LINES_STORAGE_KEY = "relay.previewLines";
const USE_ADDRESS_BOOK_PHOTOS_STORAGE_KEY = "relay.useAddressBookPhotos";
const SIGNATURE_STORAGE_KEY = "relay.signature";
const NOTIFICATIONS_STORAGE_KEY = "relay.notifications";
const PREVIEW_MODE_STORAGE_KEY = "relay.previewMode";
const MAPS_PROVIDER_STORAGE_KEY = "relay.mapsProvider";
const MAPS_PROVIDER_UPDATED_AT_STORAGE_KEY = "relay.mapsProviderUpdatedAt";
const MUTED_CATEGORIES_STORAGE_KEY = "relay.mutedCategories";
const SELECTED_CATEGORY_STORAGE_KEY = "relay.selectedCategory";
const SELECTED_CUSTOM_CATEGORY_STORAGE_KEY = "relay.selectedCustomCategory";
const SCHEDULED_STORAGE_KEY = "relay.scheduled";
const DELAYED_SEND_SECONDS_STORAGE_KEY = "relay.delayed-send-seconds";
const VAULT_PIN_STORAGE_KEY = "relay.vaultPin";
const PINNED_MESSAGES_KEY = "relay.pinnedMessages";

/**
 * Why a send failed when the phone isn't the default SMS app — the
 * same words as the list banner ("Relay on your phone isn't your
 * default messaging app… Set Relay as the default on your phone…"),
 * with a send-specific ending, so the user gets one consistent
 * explanation wherever the refusal shows up.
 */
const HUB_NOT_DEFAULT_SEND_ERROR =
  "Relay on your phone isn't your default messaging app. " +
  "Set Relay as the default on your phone to send messages.";

/** The same refusal, for a schedule instead of a send. */
const HUB_NOT_DEFAULT_SCHEDULE_ERROR =
  "Relay on your phone isn't your default messaging app. " +
  "Set Relay as the default on your phone to schedule messages.";

/**
 * Round 74 — the peer-profile lookup key: the 10-digit NANP
 * suffix when the number is NANP-shaped, else the normalized
 * number. The phone keys peer profiles by its canonical form
 * (digits, +1 stripped); the desktop's threads carry whatever
 * form the carrier delivered, so both sides reduce to the same
 * key — a +1 / no-+1 difference never splits a peer.
 */
function peerProfileKey(address: string): string {
  const normalized = normalizePhone(address);
  return nanpSuffix(normalized) ?? normalized;
}

/** Titles for the action-error dialog, per write-back action. */
const ACTION_ERROR_TITLES: Record<string, string> = {
  set_pin: "Couldn't change the pin",
  set_archived: "Couldn't change the archive",
  set_muted: "Couldn't change the mute",
  set_blocked: "Couldn't change the block",
  set_reaction: "Couldn't send the reaction",
  edit_message: "Couldn't edit the message",
  delete_message: "Couldn't delete the message",
  set_pinned_message: "Couldn't pin this message",
  set_category_muted: "Couldn't change the category mute",
  set_maps_provider: "Couldn't change the maps app",
  set_chat_color: "Couldn't change the chat color",
  // Round 71, group UI.
  rename_conversation: "Couldn't rename the group",
  // Round 42, E2E.
  set_e2e_verified: "Couldn't change the verification",
  retry_e2e_probe: "Couldn't retry encryption",
  // GAP 12-desktop, Encryption settings.
  set_encryption_setting: "Couldn't change the encryption setting",
  // Round 73 follow-up, Display settings.
  set_display_setting: "Couldn't change the display setting",
  // Round 74, profile.
  set_profile: "Couldn't change your profile",
  // Round 36, notes.
  rename_note: "Couldn't rename the note",
  delete_note: "Couldn't delete the note",
  delete_note_message: "Couldn't delete the entry",
  set_note_pin: "Couldn't change the pin",
  set_note_archived: "Couldn't change the archive",
  edit_note_message: "Couldn't edit the entry",
};

// ---- Round 36, notes: list-row mapping ----
//
// Notes share the conversation list with conversations, but the
// phone's note ids and thread ids live in DIFFERENT id spaces that
// both start at 1 — a note id WILL collide with a conversation id.
// So a note's list-row id is namespaced (`note:<id>`), and every
// selection / flag / category lookup keys on the ROW id. The engine
// and the cache always take the RAW note id (the prefix is stripped
// at the App boundary, in the handlers below).

/** The list-row id for a note (namespaced — see above). */
function noteRowId(noteId: string): string {
  return `note:${noteId}`;
}

/** True when a list-row id is a note row. */
function isNoteRowId(rowId: string): boolean {
  return rowId.startsWith("note:");
}

/** The raw phone note id behind a list-row id. */
function rawNoteId(rowId: string): string {
  return rowId.slice("note:".length);
}

/**
 * A note as a conversation-list row: the list renders it through
 * `ConversationRow` with the note avatar, no unread badge, no mute
 * icon. Never from the wire, never stored in the `conversations`
 * table — built fresh from the `notes` state on every render. An
 * empty note sorts by its update time (it has no last message).
 */
function noteToConversation(note: Note): Conversation {
  return {
    id: noteRowId(note.id),
    title: note.title,
    isGroup: false,
    participants: [],
    lastMessage: note.lastMessagePreview ?? "",
    lastMessageAt: note.lastMessageAt ?? note.updatedAt,
    unread: 0,
    pinned: note.pinned,
    archived: note.archived,
    messageCount: note.messageCount,
    historyComplete: note.historyComplete,
    minSyncedId: note.minSyncedId,
    isNote: true,
    inVault: note.inVault === true,
  };
}

/**
 * A note entry as a thread bubble: all entries are the user's own
 * (`isOutgoing: true`, read), with no status lifecycle — a saved
 * entry is `sent`, an in-flight save is `sending`, a refused save
 * is `failed` with the phone's words under the bubble (never in
 * `retryableIds` — notes have no retry UI this round).
 */
function noteMessageToMessage(noteId: string, entry: NoteMessage): Message {
  return {
    id: entry.id,
    conversationId: noteRowId(noteId),
    body: entry.body,
    isOutgoing: true,
    timestamp: entry.timestamp,
    status:
      entry.saveError !== undefined
        ? "failed"
        : entry.id.startsWith("local-")
          ? "sending"
          : "sent",
    sendError: entry.saveError,
    syncAttachments: entry.syncAttachments,
    ...(entry.attachment ? { attachment: entry.attachment } : {}),
    ...(entry.edited ? { edited: true } : {}),
    // Round 71, item 18 — a reply quote rides the bubble, like a
    // message's (`replyTo` resolved at sync time; the id is what the
    // cache keeps).
    ...(entry.replyToMessageId
      ? { replyToMessageId: entry.replyToMessageId }
      : {}),
    ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
    clientMessageId: entry.clientMessageId,
    read: true,
  };
}

/** A note's chat color (ARGB from the phone) as a `#RRGGBB` accent. */
function noteBubbleColorHex(note: Note | undefined): string | null {
  const argb = note?.bubbleColorArgb;
  if (argb === undefined || argb === null) return null;
  return `#${(argb & 0xffffff).toString(16).padStart(6, "0").toUpperCase()}`;
}

const TEXT_SCALES: TextScaleOption[] = ["xs", "s", "medium", "l", "xl", "xxl"];
const DENSITIES: ListDensityOption[] = ["comfort", "standard", "compact"];
const PREVIEW_MODES: PreviewModeOption[] = ["always", "when-unlocked", "never"];

function loadTheme(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    // Storage unavailable (private mode, etc.) — fall through to System.
  }
  return "system";
}

/**
 * The stored accent color (`null` = default Relay blue, no overrides).
 * Fail-soft like `loadTheme`: a missing, invalid, or unreadable value
 * falls back to the default.
 */
function loadAccent(): string | null {
  try {
    const stored = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    // Round 71, item 14 — the app accent is an accent VALUE (a solid
    // hex or a `gradient:<id>`), not just a hex.
    const parsed = parseAccentValue(stored);
    return parsed === null ? null : accentValueString(parsed);
  } catch {
    // Storage unavailable (private mode, etc.) — fall through to default.
  }
  return null;
}

function systemPrefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches === true
  );
}

/** Stored enum readers: an unknown value falls back to the default, like mobile's enumOr. */
function loadTextScale(): TextScaleOption {
  const stored = loadJson<unknown>(TEXT_SCALE_STORAGE_KEY, "medium");
  return typeof stored === "string" &&
    (TEXT_SCALES as string[]).includes(stored)
    ? (stored as TextScaleOption)
    : "medium";
}

function loadDensity(): ListDensityOption {
  const stored = loadJson<unknown>(DENSITY_STORAGE_KEY, "standard");
  return typeof stored === "string" &&
    (DENSITIES as string[]).includes(stored)
    ? (stored as ListDensityOption)
    : "standard";
}

function loadPreviewMode(): PreviewModeOption {
  const stored = loadJson<unknown>(PREVIEW_MODE_STORAGE_KEY, "always");
  return typeof stored === "string" &&
    (PREVIEW_MODES as string[]).includes(stored)
    ? (stored as PreviewModeOption)
    : "always";
}

/** Round 53: where an address opens (Settings → Maps app). */
function loadMapsProvider(): MapsProvider {
  return parseMapsProvider(loadJson<unknown>(MAPS_PROVIDER_STORAGE_KEY, "system"));
}

/** Round 57: when the maps provider was last written (the sync write marker). */
function loadMapsProviderUpdatedAt(): number {
  const stored = loadJson<unknown>(MAPS_PROVIDER_UPDATED_AT_STORAGE_KEY, 0);
  return typeof stored === "number" && Number.isFinite(stored) && stored >= 0
    ? stored
    : 0;
}

function loadPreviewLines(): 1 | 2 {
  const stored = loadJson<unknown>(PREVIEW_LINES_STORAGE_KEY, 2);
  return stored === 1 ? 1 : 2;
}

/** The last-selected category (`null` = All), like mobile's persisted selectedCategory. */
function loadSelectedCategory(): MessageCategory | null {
  const stored = loadJson<unknown>(SELECTED_CATEGORY_STORAGE_KEY, null);
  return typeof stored === "string" &&
    (CATEGORY_ORDER as string[]).includes(stored)
    ? (stored as MessageCategory)
    : null;
}

/**
 * Round 67 item 14 — the last-selected custom category (`null` =
 * All), like the built-in selection above. Validated against the
 * synced categories when they arrive (a deleted id falls back to
 * All), so the stored string needs no check here.
 */
function loadSelectedCustomCategory(): string | null {
  const stored = loadJson<unknown>(SELECTED_CUSTOM_CATEGORY_STORAGE_KEY, null);
  return typeof stored === "string" && stored !== "" ? stored : null;
}

function loadMutedCategories(): MessageCategory[] {
  return loadStringArray(MUTED_CATEGORIES_STORAGE_KEY).filter(
    (v): v is MessageCategory => (CATEGORY_ORDER as string[]).includes(v),
  );
}

function toggleInList(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((v) => v !== id) : [...list, id];
}

/** conversationId → pinned messageId, one pin per conversation (like mobile). */
function loadPinned(): Record<string, PinnedEntry> {
  const value = loadJson<unknown>(PINNED_MESSAGES_KEY, {});
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, PinnedEntry> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Legacy form (round 3): a bare message id — the pin date falls
      // back to the message's own timestamp at render time.
      if (typeof v === "string") {
        out[k] = { messageId: v, pinnedAt: 0 };
      } else if (
        v &&
        typeof v === "object" &&
        typeof (v as PinnedEntry).messageId === "string"
      ) {
        out[k] = {
          messageId: (v as PinnedEntry).messageId,
          pinnedAt:
            typeof (v as PinnedEntry).pinnedAt === "number"
              ? (v as PinnedEntry).pinnedAt
              : 0,
        };
      }
    }
    return out;
  }
  return {};
}

/**
 * The engine's create-failure defaults are worded for a group
 * ("the group wasn't created") — for a 1:1 create those two exact
 * strings are reworded to the conversation. The phone's own refusal
 * text passes through untouched.
 */
function messageCreateError(message: string): string {
  if (message === "Couldn't reach your phone — the group wasn't created.") {
    return "Couldn't reach your phone — the conversation wasn't created.";
  }
  if (message === "Your phone couldn't create the group.") {
    return "Your phone couldn't create the conversation.";
  }
  return message;
}

function App() {
  const [theme, setTheme] = useState<ThemePreference>(loadTheme);
  const [accent, setAccent] = useState<string | null>(loadAccent);
  // Per-chat accent overrides live in localStorage (chatColors.ts)
  // and are read fresh on every render (`selectedChatColor` below)
  // — this version counter is only the re-render trigger the detail
  // pane bumps after a pick, so the thread re-colors live. The value
  // itself is never read.
  const [, setChatColorVersion] = useState(0);
  // Round 71, item 15 — same pattern for the per-chat background
  // (chatBackground.ts): the detail pane bumps this after a
  // background / brightness pick, so the thread re-renders live.
  const [, setChatBackgroundVersion] = useState(0);
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  const [view, setView] = useState<View>("chat");
  /**
   * The Settings sub-screen to land on (`null` = the landing). The
   * Connection lost banner opens Linked devices straight away; the
   * sidebar gear and the thread header open the landing.
   */
  const [settingsSection, setSettingsSection] =
    useState<SettingsSectionId | null>(null);
  const openSettings = useCallback((section: SettingsSectionId | null) => {
    setSettingsSection(section);
    setView("settings");
  }, []);
  const [listView, setListView] = useState<ListView>("conversations");
  // Real data comes from the synced cache (`relay.db`, loaded by the
  // sync engine on mount). Mock data is only the fallback when there is
  // no Tauri bridge (plain-browser preview). Until the first sync
  // completes, the list is empty and the branded empty state shows.
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [messagesById, setMessagesById] = useState<Record<string, Message[]>>({});
  // The messages, for the engine callbacks (mount-once closures):
  // the download-time sticker check looks up the message body here.
  const messagesByIdRef = useRef(messagesById);
  messagesByIdRef.current = messagesById;
  // Round 36, notes: the synced notes + their entries, keyed by the
  // RAW phone note id (the list-row id is namespaced — see
  // `noteRowId` above). Plaintext in memory; the cache stores them
  // encrypted and `db.ts` decrypts on read.
  const [notes, setNotes] = useState<Note[]>([]);
  const [noteMessagesById, setNoteMessagesById] = useState<
    Record<string, NoteMessage[]>
  >({});
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const noteMessagesByIdRef = useRef(noteMessagesById);
  noteMessagesByIdRef.current = noteMessagesById;
  // Nothing selected on load — the middle column shows the branded empty
  // state until the user picks a conversation.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<MessageCategory | null>(loadSelectedCategory);
  /**
   * Round 67 item 14 — the phone's custom categories + their
   * effective membership (`custom_categories` frame). The phone is
   * the source of truth: the synced state replaces this outright,
   * and the tabs render from it. The custom selection is mutually
   * exclusive with the built-in one (picking either clears the
   * other), like the phone's two selections.
   */
  const [customCategories, setCustomCategories] = useState<SyncedCustomCategory[]>([]);
  const [customAssignments, setCustomAssignments] = useState<Map<string, Set<string>>>(
    () => new Map(),
  );
  const [selectedCustomCategoryId, setSelectedCustomCategoryId] = useState<string | null>(
    loadSelectedCustomCategory,
  );
  // Settings carried over from mobile (Settings → Appearance /
  // Conversations / Notifications). All persisted; see SettingsView.
  const [amoled, setAmoled] = useState<boolean>(() =>
    loadJson<boolean>(AMOLED_STORAGE_KEY, false),
  );
  const [textScale, setTextScale] = useState<TextScaleOption>(loadTextScale);
  const [density, setDensity] = useState<ListDensityOption>(loadDensity);
  const [showAvatars, setShowAvatars] = useState<boolean>(() =>
    loadJson<boolean>(SHOW_AVATARS_STORAGE_KEY, true),
  );
  const [showCategories, setShowCategories] = useState<boolean>(() =>
    loadJson<boolean>(SHOW_CATEGORIES_STORAGE_KEY, true),
  );
  const [previewLines, setPreviewLines] = useState<1 | 2>(loadPreviewLines);
  const [useAddressBookPhotos, setUseAddressBookPhotos] = useState<boolean>(
    () => loadJson<boolean>(USE_ADDRESS_BOOK_PHOTOS_STORAGE_KEY, true),
  );
  const useAddressBookPhotosRef = useRef(useAddressBookPhotos);
  useAddressBookPhotosRef.current = useAddressBookPhotos;
  const [signature, setSignature] = useState<string>(() =>
    loadJson<string>(SIGNATURE_STORAGE_KEY, ""),
  );
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(() =>
    loadJson<boolean>(NOTIFICATIONS_STORAGE_KEY, true),
  );
  const [previewMode, setPreviewMode] = useState<PreviewModeOption>(loadPreviewMode);
  const [mapsProvider, setMapsProvider] = useState<MapsProvider>(loadMapsProvider);
  const [mapsProviderUpdatedAt, setMapsProviderUpdatedAt] = useState<number>(
    loadMapsProviderUpdatedAt,
  );
  const [mutedCategories, setMutedCategories] = useState<MessageCategory[]>(
    loadMutedCategories,
  );
  // GAP 12-desktop — the phone's Encryption toggles, from the
  // `encryption_settings` frame. The phone is the source of truth:
  // the frame replaces these wholesale; until the first frame the
  // phone's defaults show (the hub sends the frame after every
  // sync, so the pre-sync display is brief).
  const [encryptionSettings, setEncryptionSettings] =
    useState<EncryptionSettings>(DEFAULT_ENCRYPTION_SETTINGS);
  // Vault PIN gate — the phone-synced verifier state
  // (`vault_pin_enabled` / `vault_pin_verifier`, see vaultPin.ts).
  // The last synced copy persists locally (a salted verifier, never
  // the PIN) so the gate stands before the first sync of a session;
  // the phone's next frame replaces it wholesale. No synced PIN =
  // no gate. `vaultUnlocked` is session-only and resets whenever
  // the Vault view is left.
  const [vaultPinSettings, setVaultPinSettings] =
    useState<VaultPinSettings | null>(() => {
      const stored = loadJson<unknown>(VAULT_PIN_STORAGE_KEY, null);
      return stored !== null && typeof stored === "object"
        ? parseVaultPinSettings(stored as Record<string, unknown>)
        : null;
    });
  const [vaultUnlocked, setVaultUnlocked] = useState(false);
  useEffect(() => {
    if (listView !== "vault") setVaultUnlocked(false);
  }, [listView]);
  // Round 74 — the phone's OWN profile + every peer profile it
  // holds, from the `own_profile` / `peer_profiles` frames. The
  // phone is the source of truth: both replace wholesale on every
  // frame. Until the first frame the empty profile shows (the hub
  // sends both frames after every sync, so the pre-sync display
  // is brief). No localStorage cache — the profile only renders
  // in Settings and in the peer-resolved names/avatars below,
  // and a stale cached name must never outlive the phone's.
  const [ownProfile, setOwnProfile] =
    useState<OwnProfile>(DEFAULT_OWN_PROFILE);
  const [peerProfiles, setPeerProfiles] = useState<
    Record<string, PeerProfile>
  >({});
  // Last phone-confirmed own profile — updated ONLY by
  // `own_profile` frames, never by the optimistic edit: a refused
  // `set_profile` reverts to this, not to a blind flip-back, so a
  // second change in flight can't be undone by the first one's
  // failure.
  const lastSyncedOwnProfileRef = useRef<OwnProfile>(DEFAULT_OWN_PROFILE);
  const peerProfilesRef = useRef<Record<string, PeerProfile>>({});
  peerProfilesRef.current = peerProfiles;
  // Pushed-profile-aware name for notification paths that run
  // outside render (the central resolver is defined later).
  const resolveDisplayNameForNotification = (address: string): string | null => {
    const contact = engineRef.current?.resolveContactName(address) ?? null;
    const pushed =
      peerProfilesRef.current[peerProfileKey(address)]?.displayName;
    const pushedName = pushed?.trim() ? pushed : null;
    return useAddressBookPhotosRef.current
      ? (contact ?? pushedName)
      : (pushedName ?? contact);
  };
  // Round 42 — E2E safety numbers (by peer address) + in-thread
  // notices (by conversation id), from the phone's full sets. The
  // phone is the source of truth: both replace wholesale on every
  // frame, and the cache (not localStorage) is the pre-sync copy —
  // the engine's launch load seeds these before the first sync.
  const [e2ePeers, setE2ePeers] = useState<Record<string, E2ePeer>>({});
  const [e2eNotices, setE2eNotices] = useState<Record<string, E2eNotice[]>>(
    {},
  );
  // The encryption box's RETRYING state clears when the phone's
  // answer to a retry arrives — App bumps this counter on every
  // `retry_e2e_probe` action_result (ok or refused) and on a frame
  // that never left, and passes it to the pane as
  // `e2eProbeResultKey`. A counter, not a boolean: two retries in
  // a row must both register.
  const [e2eProbeResultKey, setE2eProbeResultKey] = useState(0);
  const [sort, setSort] = useState<SortOrder>(() =>
    loadJson<SortOrder>(SORT_STORAGE_KEY, "recent") === "unread" ? "unread" : "recent",
  );
  const [pinnedIds, setPinnedIds] = useState<string[]>(() =>
    loadStringArray(PINNED_STORAGE_KEY),
  );
  const [mutedIds, setMutedIds] = useState<string[]>(() =>
    loadStringArray(MUTED_STORAGE_KEY),
  );
  const [archivedIds, setArchivedIds] = useState<string[]>(() =>
    loadStringArray(ARCHIVED_STORAGE_KEY),
  );
  const [blockedIds, setBlockedIds] = useState<string[]>(() =>
    loadStringArray(BLOCKED_STORAGE_KEY),
  );
  const [detailOpen, setDetailOpen] = useState<boolean>(() =>
    loadJson<boolean>(DETAIL_STORAGE_KEY, true),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    loadJson<boolean>(SIDEBAR_STORAGE_KEY, false),
  );
  const [dialog, setDialog] = useState<DialogState | null>(null);
  // The call snapshot (calls UI round): App subscribes once and
  // mounts the incoming / large call popups from it. The popups
  // also read the HFP session state: without Bluetooth the incoming
  // popup's Accept disables (Decline falls back to the sync link)
  // and the large popup's mutes disable.
  const call = useCallState();
  const hfp = useHfpStatus();
  // The popup sliding out after its call state left (decline /
  // accept / hangup / remote end) — rendered below with `closing`
  // for one 300ms slide, so a call never snaps away. The `ended` →
  // idle window (900ms) leaves room to spare.
  const closingCall = useClosingCallPopup(call);
  // Parent-driven dialog exit: the create dialogs (New group, New
  // message) close on the phone's answer, not on a tap inside them —
  // the app sets `dialogClosing` so the dialog plays its exit
  // animation, then unmounts it after the exit instead of at once.
  // The timeout only clears the dialog it was called for (by kind),
  // so a dialog opened inside the exit window survives.
  const [dialogClosing, setDialogClosing] = useState(false);
  const dialogCloseTimerRef = useRef<number | null>(null);
  const closeDialogWithExit = useCallback(() => {
    const kind = dialogRef.current?.kind;
    if (kind !== "new-group" && kind !== "new-message" && kind !== "new-note") {
      setDialog(null);
      return;
    }
    if (dialogCloseTimerRef.current !== null) return;
    if (prefersReducedMotion()) {
      setDialog(null);
      return;
    }
    setDialogClosing(true);
    dialogCloseTimerRef.current = window.setTimeout(() => {
      dialogCloseTimerRef.current = null;
      setDialogClosing(false);
      setDialog((prev) => (prev?.kind === kind ? null : prev));
    }, DIALOG_EXIT_MS);
  }, []);
  const closeDialogWithExitRef = useRef(closeDialogWithExit);
  closeDialogWithExitRef.current = closeDialogWithExit;
  // New group: the phone's refusal for the in-flight create, shown
  // inside the dialog (which stays open). Cleared on close and on
  // retry, so a stale refusal never greets the next open.
  const [createGroupError, setCreateGroupError] = useState<string | null>(
    null,
  );
  // New message: the same refusal slot for the 1:1 create (see
  // `messageCreateError` — the engine's defaults are worded for a
  // group, so they are reworded on the way in).
  const [createMessageError, setCreateMessageError] = useState<string | null>(
    null,
  );
  // New note (round 36): the same refusal slot for the note create.
  const [createNoteError, setCreateNoteError] = useState<string | null>(null);
  /**
   * Backups for reverting optimistic note changes (the note
   * equivalents of `readBackupRef` / `reactionBackupRef`): the flag
   * values before a pin/archive toggle, the title before a rename,
   * the body before an edit, the row before an entry delete, and the
   * whole note + thread before a note delete. Set only when absent
   * (the FIRST in-flight action owns the backup, so a second
   * toggle's failure can't restore the first one's optimistic
   * value); consumed by `onNoteActionReverted`, cleared by the
   * confirming live push (the push IS the phone's truth).
   */
  const noteFlagBackupRef = useRef<
    Map<string, { pinned: boolean; archived: boolean }>
  >(new Map());
  const noteTitleBackupRef = useRef<Map<string, string>>(new Map());
  const noteEditBackupRef = useRef<Map<string, string>>(new Map());
  const noteMessageBackupRef = useRef<
    Map<string, { noteId: string; message: NoteMessage }>
  >(new Map());
  const noteBackupRef = useRef<
    Map<string, { note: Note; messages: NoteMessage[] }>
  >(new Map());
  /**
   * The last contact-photo failure, by address (round 3, item 9): a
   * phone refusal, a dropped frame, or a bad pick. The detail pane
   * shows it under the name when the selected conversation's address
   * matches; the local choice stays applied either way. Cleared for
   * an address when the phone saves its photo, or when the user
   * picks again for it.
   */
  const [contactPhotoError, setContactPhotoError] = useState<{
    address: string;
    message: string;
  } | null>(null);
  const [scheduled, setScheduled] = useState<ScheduledMessage[]>(() => {
    const stored = loadJson<unknown>(SCHEDULED_STORAGE_KEY, []);
    if (!Array.isArray(stored)) return [];
    return stored.filter(
      (v): v is ScheduledMessage =>
        !!v &&
        typeof v === "object" &&
        typeof (v as ScheduledMessage).id === "string" &&
        typeof (v as ScheduledMessage).conversationId === "string" &&
        typeof (v as ScheduledMessage).title === "string" &&
        typeof (v as ScheduledMessage).body === "string" &&
        typeof (v as ScheduledMessage).sendAt === "number",
    );
  });

  // Round 62, item 10 — delayed sending (Settings → Sending):
  // the hold, in seconds, before a text-only send goes (0 = off).
  // The pending holds themselves live below (`delayedSends`).
  const [delayedSendSeconds, setDelayedSendSeconds] =
    useState<DelayedSendSeconds>(() =>
      parseDelayedSendSeconds(
        loadJson<unknown>(DELAYED_SEND_SECONDS_STORAGE_KEY, 0),
      ),
    );
  // Round 71, item 20 — voice recording (Settings → Sending):
  // the compatibility switch and the length-limit toggle. Both
  // default off (wideband, no limit) and are desktop-local — the
  // recorder reads them from storage at record time.
  const [voiceCompatMode, setVoiceCompatMode] = useState<boolean>(() =>
    loadVoiceCompatMode(),
  );
  const [voiceLimitLength, setVoiceLimitLength] = useState<boolean>(() =>
    loadVoiceLimitLength(),
  );
  /** Text messages held before sending (see `sendMessage`). */
  const [delayedSends, setDelayedSends] = useState<PendingDelayedSend[]>(
    [],
  );
  /** The clock the held-send countdowns + the fire ticker read. */
  const [delayedNowMs, setDelayedNowMs] = useState(() => Date.now());

  // Link state: the live phone connection, owned here so every view sees
  // the same status. Initial status on mount, then the backend's
  // "connection-state" event on every change. Outside the desktop app
  // there is no bridge, so this stays "disconnected" and Settings says
  // so honestly.
  const [connection, setConnection] = useState<ConnectionStatus>({
    state: "disconnected",
  });
  // Explicit-disconnect suppression (auto-connect): set when the user
  // deliberately disconnects in Settings → Linked devices, and read by
  // the background watch below and by the Settings QR auto-link loop —
  // while set, neither reconnects on its own. Session-only state, not
  // localStorage: a restart starts unsuppressed. Cleared by any
  // connect in flight (a manual Connect tap) — see the effect below.
  // Only the Disconnect button sets it: the auto-link loop's own
  // cleanup disconnect (leaving Settings mid-pairing) must NOT, or
  // walking away from the pairing screen would silence the watch for
  // the whole session.
  const [autoConnectSuppressed, setAutoConnectSuppressed] = useState(false);
  // Mirror for the engine mount effect (which runs once and needs the
  // latest connection without re-subscribing).
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  // Same mirrors for the engine's callbacks: the mark-read trigger
  // (a live message in the open thread) and the action-revert handler
  // (which reads the phone's last-known row value) both need current
  // state from callbacks registered once at mount.
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  // Round 67 item 14 — same mirror for the `onCustomCategories`
  // callback (registered once at mount): a selected tab whose
  // category vanished on the phone falls back to All.
  const selectedCustomCategoryIdRef = useRef(selectedCustomCategoryId);
  selectedCustomCategoryIdRef.current = selectedCustomCategoryId;
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  // Same mirrors for the notification decision in `onMessageNew` (also
  // registered once at mount): the master switch, the preview mode,
  // the muted categories, and the mute list. The mute list — not the
  // conversation row's `muted` flag — is the current truth: toggles
  // update the list optimistically and the row only when the phone
  // confirms, so a just-muted conversation would still notify if the
  // decision read the row.
  const notificationsEnabledRef = useRef(notificationsEnabled);
  notificationsEnabledRef.current = notificationsEnabled;
  const previewModeRef = useRef(previewMode);
  previewModeRef.current = previewMode;
  const mutedCategoriesRef = useRef(mutedCategories);
  mutedCategoriesRef.current = mutedCategories;
  const mapsProviderRef = useRef(mapsProvider);
  mapsProviderRef.current = mapsProvider;
  const mapsProviderUpdatedAtRef = useRef(mapsProviderUpdatedAt);
  mapsProviderUpdatedAtRef.current = mapsProviderUpdatedAt;
  // Last phone-confirmed maps provider — updated ONLY by
  // `maps_provider` frames, never by the optimistic pick: a
  // refused pick reverts to this, not to a blind flip-back, so a
  // second pick in flight can't be undone by the first one's
  // failure. Starts as the localStorage cache (the pre-sync truth).
  const lastSyncedMapsProviderRef = useRef({
    provider: mapsProvider,
    updatedAt: mapsProviderUpdatedAt,
  });
  // Last phone-confirmed category mutes — updated ONLY by
  // `category_mutes` frames, never by the optimistic toggle: a
  // refused toggle reverts to this, not to a blind flip-back, so a
  // second toggle in flight can't be undone by the first one's
  // failure. Starts as the localStorage cache (the pre-sync truth).
  const lastSyncedMutedCategoriesRef =
    useRef<MessageCategory[]>(mutedCategories);
  // Last phone-confirmed Encryption settings — updated ONLY by
  // `encryption_settings` frames, never by the optimistic toggle: a
  // refused toggle reverts to this, not to a blind flip-back, so a
  // second toggle in flight can't be undone by the first one's
  // failure. Starts as the phone's defaults (see the state above).
  const lastSyncedEncryptionSettingsRef = useRef<EncryptionSettings>(
    DEFAULT_ENCRYPTION_SETTINGS,
  );
  // Last phone-confirmed Display settings — updated ONLY by
  // `display_settings` frames, never by the optimistic change: a
  // refused change reverts to this, not to a blind flip-back, so a
  // second change in flight can't be undone by the first one's
  // failure. Starts as the localStorage cache (the pre-sync truth)
  // — unlike the Encryption toggles, these three drive the main
  // list rendering, so the cache (not the phone defaults) is what
  // shows before the first snapshot.
  const lastSyncedDisplaySettingsRef = useRef<DisplaySettings>({
    showAvatars,
    showCategories,
    previewLines,
    useAddressBookPhotos,
  });
  const encryptionSettingsRef = useRef(encryptionSettings);
  encryptionSettingsRef.current = encryptionSettings;
  const e2ePeersRef = useRef(e2ePeers);
  e2ePeersRef.current = e2ePeers;
  // Last phone-confirmed safety numbers — updated ONLY by
  // `e2e_safety_numbers` frames, never by the optimistic verify
  // toggle: a refused toggle reverts to this, not to a blind
  // flip-back, so a second toggle in flight can't be undone by the
  // first one's failure.
  const lastSyncedE2ePeersRef = useRef<Record<string, E2ePeer>>({});
  const mutedIdsRef = useRef(mutedIds);
  mutedIdsRef.current = mutedIds;
  // The schedule-failure callback needs to know whether the record is
  // still there (a failure for an entry the user already cancelled is
  // noise — no dialog).
  const scheduledRef = useRef(scheduled);
  scheduledRef.current = scheduled;
  // Same for the group-create failure: a refusal for a dialog the
  // user already closed is noise — no stale error on the next open.
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  // The group-created callback opens the new group, but it is
  // registered at mount — before `selectConversation` is defined —
  // so it calls through this mirror, kept current every render.
  const selectConversationRef = useRef<(id: string) => void>(() => {});
  // (Assigned below, right after `selectConversation` is defined.)
  // Same mirror for the read receipt: the mount-once engine's
  // `onMessageNew` callback (a live incoming message in the open
  // thread) marks the thread read + sends its receipt through this
  // ref — `markThreadRead` is defined below, next to
  // `selectConversation`.
  const markThreadReadRef = useRef<(conversationId: string) => void>(
    () => {},
  );
  // (Assigned below, right after `markThreadRead` is defined.)
  // Same mirror for the media send: the conversation-created callback
  // (registered at mount) sends a pending lightbox forward into the
  // new 1:1, so it calls the current send through this ref.
  const sendMediaMessageRef = useRef<
    (
      conversationId: string,
      body: string,
      staged: StagedItem[],
    ) => Promise<{ ok: true } | { ok: false; message: string }>
  >(async () => ({ ok: false, message: "Couldn't reach your phone." }));
  // (Assigned below, right after `sendMediaMessage` is defined.)
  /**
   * A lightbox forward waiting on its 1:1 create: the staged file +
   * the resolver for the promise `forwardAttachment` returned. The
   * conversation-created callback sends into the new conversation and
   * resolves it; a refusal (or the 20 s timeout) resolves it with the
   * phone's words instead. Only one create is ever in flight (the
   * engine's single `createPending`), so one slot is enough.
   */
  const pendingForwardRef = useRef<{
    staged: StagedItem;
    resolve: (
      result:
        | { ok: true; conversationId: string }
        | { ok: false; message: string },
    ) => void;
  } | null>(null);
  // The lightbox's open attachment id (null = closed). The items list
  // derives from the open conversation's messages, so the id is
  // enough to find the index — and a deleted attachment just closes
  // the lightbox (its id is no longer in the list).
  const [lightboxAttachmentId, setLightboxAttachmentId] = useState<
    string | null
  >(null);
  /**
   * Backups for reverting optimistic mark-reads / reactions: the unread
   * count before the optimistic clear, and the reaction before the
   * optimistic toggle. Flags and pinned messages revert from the
   * conversation row instead (the row is never optimistically changed),
   * so they need no backup. Entries clear once the phone confirms
   * (unread 0 arrives) or the revert consumes them.
   */
  const readBackupRef = useRef<Map<string, number>>(new Map());
  // Round 62 — the last PHONE-confirmed per-chat accent per
  // conversation (`null` = the phone says default). A desktop pick
  // is optimistic until the phone's `conversation_updated` echo
  // confirms it; a refusal reverts to this value, never a blind
  // flip-back (same rule as `lastSyncedMapsProviderRef`). Rows the
  // phone never sent a color for have no entry.
  const chatColorConfirmedRef = useRef<Map<string, string | null>>(
    new Map(),
  );
  // Round 54 — the optimistic reaction backup is the whole triple:
  // the emoji, its author, and whether it is the user's own. A
  // revert must restore all three, or a reverted set would leave a
  // stale author on the badge.
  const reactionBackupRef = useRef<
    Map<
      string,
      {
        reaction: string | undefined;
        reactionBy: string | null | undefined;
        reactionIsOwn: boolean | undefined;
      }
    >
  >(new Map());

  // E2E edit/delete backups: the row before the optimistic change
  // (plus the pin a delete took with it), restored when the hub
  // refuses. Cleared by the confirming push.
  const messageEditBackupRef = useRef<Map<string, Message>>(new Map());
  const messageDeleteBackupRef = useRef<
    Map<string, { message: Message; pinned?: PinnedEntry }>
  >(new Map());

  // Slice 3: ids of messages this session sent (optimistic `local-` ids
  // and their reconciled real ids) — a failed one is tappable to retry.
  // Anything else failed (sent from the phone, or before the last
  // restart) has no client key to retry with.
  const [retryableIds, setRetryableIds] = useState<string[]>([]);
  // Slice 4: download progress per attachment id (received / total
  // bytes — ThreadView renders "Downloading… 45%") and the ids whose
  // download failed for good (tap-to-retry). Progress clears on
  // disconnect (those downloads became interrupted, silently); failed
  // ids survive it.
  const [attachmentProgress, setAttachmentProgress] = useState<
    Record<string, { received: number; total: number }>
  >({});
  const [failedAttachmentIds, setFailedAttachmentIds] = useState<string[]>([]);
  // Attachments a download attempt confirmed empty (a verified
  // 0-byte transfer) — the placeholders show the empty state, not a
  // retry. Cleared by a later successful download or failure.
  const [emptyAttachmentIds, setEmptyAttachmentIds] = useState<string[]>([]);
  // Attachments classified as stickers after download (the phone
  // stores width/height NULL, so the metadata arms can't see
  // incoming stickers) — excluded from Photos AND the lightbox
  // rotation. Fills from the download-time PNG check below and the
  // tiles' on-load reports.
  const [stickerIds, setStickerIds] = useState<string[]>([]);
  // Pinned message per conversation, App-owned so pin/unpin can write
  // through to the phone and revert on refusal (ThreadView renders the
  // banner from this). Synced from the phone's rows on every push —
  // the phone is the source of truth.
  const [pinnedByConversation, setPinnedByConversation] =
    useState<Record<string, PinnedEntry>>(loadPinned);

  /**
   * Recompute one conversation's list preview after its latest
   * message was edited/deleted, from the thread as it now stands.
   * The hub's `conversation_updated` echo overwrites this with its
   * own preview; until it lands, a deleted/edited text must not
   * linger in the list (or list search, which reads the preview).
   */
  const refreshConversationPreview = (
    conversationId: string,
    messagesAfter: Message[],
    changed: { timestamp: number; previousBody: string },
  ) => {
    const conversation = conversationsRef.current.find(
      (c) => c.id === conversationId,
    );
    if (conversation === undefined) return;
    const preview = previewAfterMessageChange(
      messagesAfter,
      changed,
      conversation.lastMessage,
      conversation.lastMessageAt,
    );
    if (preview === null) return;
    setConversations((prev) =>
      prev.map((c) =>
        c.id === conversationId ? { ...c, ...preview } : c,
      ),
    );
  };

  /**
   * Clear the per-message/per-attachment UI state a deleted
   * message owned: its pin, retry mark, download progress/failed/
   * empty marks, sticker classification, and an open lightbox on
   * one of its attachments. Thread/search/detail surfaces derive
   * from `messagesById`, so removing the row clears those.
   */
  const clearDeletedMessageState = (
    conversationId: string,
    messageId: string,
    attachmentIds: string[],
  ) => {
    setPinnedByConversation((prev) => {
      if (prev[conversationId]?.messageId !== messageId) return prev;
      const next = { ...prev };
      delete next[conversationId];
      return next;
    });
    setRetryableIds((prev) => prev.filter((id) => id !== messageId));
    if (attachmentIds.length > 0) {
      const gone = new Set(attachmentIds);
      setAttachmentProgress((prev) => {
        if (!attachmentIds.some((id) => id in prev)) return prev;
        const next = { ...prev };
        for (const id of attachmentIds) delete next[id];
        return next;
      });
      setFailedAttachmentIds((prev) => prev.filter((id) => !gone.has(id)));
      setEmptyAttachmentIds((prev) => prev.filter((id) => !gone.has(id)));
      setStickerIds((prev) => prev.filter((id) => !gone.has(id)));
      setLightboxAttachmentId((prev) =>
        prev !== null && gone.has(prev) ? null : prev,
      );
    }
  };

  // Sync state, owned by the engine (`src/lib/sync.ts`): the dialog,
  // the mode prompt, and the error variant all read from here.
  const [syncUi, setSyncUi] = useState<SyncUiState>({
    phase: "idle",
    progress: null,
    error: null,
    hubId: null,
    isDefaultSms: null,
    contactsAvailable: true,
    contactsError: null,
    isDelta: false,
  });
  // Slice 5: bumped whenever the contact directory changes (snapshot,
  // live delta, avatar ready) — the bump itself re-renders the app so
  // the name/avatar surfaces resolve fresh from the engine's live
  // directory. Read by `displayConversations` (the peer-title
  // override must re-run when a contact is added — a new contact
  // name wins over a pushed name).
  const [contactsVersion, setContactsVersion] = useState(0);
  // Round 66 — live typing snapshot from the engine (hub → desktop
  // only): conversation id → sender addresses currently typing
  // there. Only the app shell reads the callback; ThreadView and
  // ConversationList render from this state.
  const [typingByConversation, setTypingByConversation] =
    useState<TypingSendersByConversation>({});
  // Round 69, item 3(b) — live presence snapshot from the engine
  // (hub → desktop only): conversation id → epoch-millis of the
  // peer's last VIEWING signal. Only the app shell reads the
  // callback; ThreadView renders the open thread's status from
  // this state.
  const [presenceByConversation, setPresenceByConversation] =
    useState<PresenceByConversation>({});
  // Round 72, item 3 — the live group-presence snapshot (group id →
  // member → last VIEWING); ThreadView renders the open group's
  // per-member status from this state.
  const [groupPresenceByConversation, setGroupPresenceByConversation] =
    useState<GroupPresenceByConversation>({});
  const [syncErrorDismissed, setSyncErrorDismissed] = useState(false);
  // True once a delta (reconnect) sync has run past
  // `DELTA_SYNC_DIALOG_DELAY_MS` — the "lasts more than a moment"
  // half of the dialog rule in `shouldShowSyncDialog`. A first sync
  // shows at once and never waits on this; a delta with announced
  // work (`total > 0`) shows at once too.
  const [deltaSyncElapsed, setDeltaSyncElapsed] = useState(false);
  const engineRef = useRef<SyncEngine | null>(null);

  /**
   * Round 62 — apply a per-chat accent the phone sent (snapshot or
   * live `conversation_updated`). `undefined` means the field was
   * absent on the wire — an older hub, or mock data — and the local
   * override is left alone, so a desktop-only color survives syncs
   * with a phone that never sends colors. Otherwise the phone is
   * the source of truth: the confirmed value is recorded (a later
   * refusal reverts to it) and a differing local override is
   * replaced, bumping `chatColorVersion` so the thread re-colors.
   */
  const applySyncedChatColor = (
    conversationId: string,
    color: string | null | undefined,
  ) => {
    if (color === undefined) return;
    chatColorConfirmedRef.current.set(conversationId, color);
    if (getChatColor(conversationId) !== color) {
      setChatColor(conversationId, color);
      setChatColorVersion((v) => v + 1);
    }
  };

  // Mount the sync engine once. It subscribes to the backend's
  // `sync-message` event and loads the cache; the connection effect
  // below feeds it connection changes.
  useEffect(() => {
    const engine = new SyncEngine({
      onSyncUi: (state) => setSyncUi(state),
      onConversations: (list) => {
        setConversations(list);
        // Phone wins: the flag lists come from the synced rows. The
        // localStorage lists are only the pre-sync store; after the
        // first sync the phone's values are the truth (and local
        // toggles write through to the cache, so the rows already
        // reflect them). Round 36: the NOTE rows (`note:<id>`) in
        // the pin/archive lists survive — they come from the notes'
        // own rows (`onNotes`), not from this list.
        setPinnedIds((prev) => [
          ...list.filter((c) => c.pinned).map((c) => c.id),
          ...prev.filter((id) => isNoteRowId(id)),
        ]);
        setMutedIds(list.filter((c) => c.muted).map((c) => c.id));
        setArchivedIds((prev) => [
          ...list.filter((c) => c.archived).map((c) => c.id),
          ...prev.filter((id) => isNoteRowId(id)),
        ]);
        setBlockedIds(list.filter((c) => c.blocked).map((c) => c.id));
        // Round 62 — the phone's per-chat accents are the truth
        // after the first sync, like the flag lists above. Rows
        // without the field (an older hub, mock data) leave the
        // local override alone.
        for (const c of list) applySyncedChatColor(c.id, c.chatColor);
        // Same for pinned messages: the phone's rows are the truth. A
        // desktop-only pin from before the first sync is dropped here
        // — it was never on the phone. Rows without the field (mock
        // data) leave the map alone.
        setPinnedByConversation((prev) => {
          const next = { ...prev };
          let changed = false;
          for (const c of list) {
            if (c.pinnedMessageId === undefined) continue;
            const current = next[c.id]?.messageId ?? null;
            if (current === c.pinnedMessageId) continue;
            changed = true;
            if (c.pinnedMessageId) {
              next[c.id] = {
                messageId: c.pinnedMessageId,
                pinnedAt: c.pinnedMessageAt ?? 0,
              };
            } else {
              delete next[c.id];
            }
          }
          return changed ? next : prev;
        });
      },
      onCategoryMutes: (muted) => {
        // Phone wins: the synced set replaces the desktop's list
        // outright (the localStorage copy is only the pre-sync cache).
        lastSyncedMutedCategoriesRef.current = muted;
        setMutedCategories(muted);
      },
      // GAP 12-desktop — the phone's Encryption-settings snapshot:
      // the phone wins, the frame replaces the desktop's values
      // outright. A malformed frame never reaches here (the engine
      // drops it, keeping the last-known values).
      onEncryptionSettingsChanged: (settings) => {
        lastSyncedEncryptionSettingsRef.current = settings;
        setEncryptionSettings(settings);
      },
      // Round 73 follow-up — the phone's Display-settings snapshot:
      // the phone wins, the frame replaces the desktop's values
      // outright (and the localStorage cache with them — the save
      // effects persist every state change). A malformed frame
      // never reaches here (the engine drops it, keeping the
      // last-known values).
      onDisplaySettingsChanged: (settings) => {
        lastSyncedDisplaySettingsRef.current = settings;
        setShowAvatars(settings.showAvatars);
        setShowCategories(settings.showCategories);
        setPreviewLines(settings.previewLines);
        setUseAddressBookPhotos(settings.useAddressBookPhotos);
      },
      // Vault PIN gate: the phone wins, the synced verifier state
      // replaces the desktop's copy (and its local cache) outright.
      // A changed verifier re-locks the Vault.
      onVaultPinSettingsChanged: (settings) => {
        setVaultPinSettings((prev) => {
          const changed =
            prev?.enabled !== settings.enabled ||
            prev?.verifier?.hashBase64 !== settings.verifier?.hashBase64 ||
            prev?.verifier?.saltBase64 !== settings.verifier?.saltBase64 ||
            prev?.verifier?.iterations !== settings.verifier?.iterations;
          if (changed) setVaultUnlocked(false);
          return settings;
        });
        saveJson(VAULT_PIN_STORAGE_KEY, {
          vault_pin_enabled: settings.enabled,
          vault_pin_verifier:
            settings.verifier === null
              ? null
              : {
                  algorithm: settings.verifier.algorithm,
                  salt_base64: settings.verifier.saltBase64,
                  hash_base64: settings.verifier.hashBase64,
                  iterations: settings.verifier.iterations,
                },
        });
      },
      // Round 74 — the phone's OWN profile: the phone wins, the
      // frame replaces the desktop's profile outright. A malformed
      // frame never reaches here (the engine drops it, keeping the
      // last-known profile).
      onOwnProfileChanged: (profile) => {
        lastSyncedOwnProfileRef.current = profile;
        setOwnProfile(profile);
      },
      // Round 74 — the peer profiles: the phone wins, the frame
      // replaces the desktop's peer profiles outright. Keyed by
      // the 10-digit NANP suffix (or the normalized number) so a
      // +1 / no-+1 form resolves to the same peer — the phone
      // keys by its canonical form, the desktop by whatever form
      // the thread carries.
      onPeerProfilesChanged: (profiles) => {
        const next: Record<string, PeerProfile> = {};
        for (const peer of profiles) {
          next[peerProfileKey(peer.address)] = peer;
        }
        setPeerProfiles(next);
      },
      // Round 67 item 14 — the phone's full custom-category state:
      // the phone wins, the synced state replaces the desktop's
      // outright. A selected tab whose category vanished (deleted
      // on the phone) falls back to All, like the phone's
      // staleness rule.
      onCustomCategories: (state) => {
        setCustomCategories(state.categories);
        setCustomAssignments(state.assignments);
        if (
          selectedCustomCategoryIdRef.current !== null &&
          !state.categories.some(
            (c) => c.id === selectedCustomCategoryIdRef.current,
          )
        ) {
          setSelectedCustomCategoryId(null);
        }
      },
      // Round 66 — the engine's live typing snapshot changed (a
      // `typing` frame started/stopped a sender, or the expiry
      // sweep dropped one). Display only: the desktop never sends
      // typing.
      onTypingChanged: (typing) => setTypingByConversation(typing),
      // Round 69, item 3(b) — the engine's live presence snapshot
      // changed (a `presence` frame refreshed a peer's last-seen
      // time). Display only: the desktop never sends presence.
      onPresenceChanged: (presence) =>
        setPresenceByConversation(presence),
      // Round 72, item 3 — a group member's presence changed; the
      // open group's header re-resolves from this state.
      onGroupPresenceChanged: (presence) =>
        setGroupPresenceByConversation(presence),
      onMapsProvider: (remote) => {
        // Last-write-wins: resolve the phone's state against the
        // desktop's local choice + marker. First sync the phone
        // wins (the desktop has no marker yet); after that the
        // newer write wins, and a tie stays with the phone.
        const local = {
          provider: mapsProviderRef.current,
          updatedAt: mapsProviderUpdatedAtRef.current,
        };
        const decision = resolveMapsProviderSync(local, remote);
        if (decision === "adopt") {
          lastSyncedMapsProviderRef.current = remote;
          setMapsProvider(remote.provider);
          setMapsProviderUpdatedAt(remote.updatedAt);
        } else if (decision === "push") {
          // The desktop holds a newer write the phone has not seen
          // yet (picked while offline, or sent but unacknowledged)
          // — push it instead of adopting the older value, so no
          // value is ever clobbered by a stale one.
          void engineRef.current?.setMapsProvider(
            local.provider,
            local.updatedAt,
          );
        }
        // "keep": already converged.
      },
      onE2eSafetyNumbers: (peers) => {
        // Phone wins: the synced set replaces the desktop's map
        // outright (the cache is only the pre-sync copy).
        const next: Record<string, E2ePeer> = {};
        for (const peer of peers) next[peer.address] = peer;
        lastSyncedE2ePeersRef.current = next;
        setE2ePeers(next);
      },
      onE2eNotices: (notices) => {
        // Phone wins: the synced set replaces the desktop's map
        // outright, grouped by conversation for the thread.
        const next: Record<string, E2eNotice[]> = {};
        for (const notice of notices) {
          (next[notice.conversationId] ??= []).push(notice);
        }
        setE2eNotices(next);
      },
      onE2eProbeResult: (info) => {
        // Every probe answer clears the box's RETRYING state (the
        // pane watches the counter). An ok:true answer that spent
        // the peer's last probe-budget slot ALSO surfaces its own
        // notice — the retry SUCCEEDED, so it never goes through
        // the error path: the user needs the reset pointer (phone
        // Settings → Advanced → "Reset encryption timing"), not a
        // failure. A refusal reports via `onActionReverted` too.
        setE2eProbeResultKey((v) => v + 1);
        if (info.ok && info.budgetExhausted) {
          setDialog({
            kind: "e2e-budget-exhausted",
            address: info.address,
          });
        }
      },
      onMessages: (byId) => setMessagesById(byId),
      onThreadMessages: (id, messages) => {
        setMessagesById((prev) => {
          // Keep any optimistic (unsent) rows: they live in React
          // state only, never in the cache, so the fetched thread
          // can't carry them — a send started mid-fetch must not
          // vanish when the walk lands.
          const optimistic = (prev[id] ?? []).filter((m) =>
            m.id.startsWith("local-"),
          );
          return { ...prev, [id]: [...messages, ...optimistic] };
        });
      },
      onConversationUpsert: (conv) => {
        setConversations((prev) => {
          const exists = prev.some((c) => c.id === conv.id);
          if (!exists) return [conv, ...prev];
          return prev.map((c) =>
            c.id === conv.id ? { ...c, ...conv } : c,
          );
        });
        // A live push is the phone's current row: the flag lists and
        // the pin map follow it, so a pin / mute / read applied on the
        // phone (or by this desktop's own write-back) shows at once.
        // An optimistic toggle can flicker if a stale push lands
        // between the tap and the phone applying it — the push that
        // follows the apply corrects it.
        const syncList = (
          setIds: React.Dispatch<React.SetStateAction<string[]>>,
          value: boolean | undefined,
        ) =>
          setIds((prev) =>
            value
              ? prev.includes(conv.id)
                ? prev
                : [...prev, conv.id]
              : prev.filter((v) => v !== conv.id),
          );
        syncList(setPinnedIds, conv.pinned);
        syncList(setMutedIds, conv.muted);
        syncList(setArchivedIds, conv.archived);
        syncList(setBlockedIds, conv.blocked);
        // Round 62 — a live push carries the phone's current color
        // too (including the echo of this desktop's own pick, which
        // confirms it). Absent on the push leaves the local
        // override alone, like the snapshot path.
        applySyncedChatColor(conv.id, conv.chatColor);
        if (conv.pinnedMessageId !== undefined) {
          setPinnedByConversation((prev) => {
            const current = prev[conv.id]?.messageId ?? null;
            if (current === conv.pinnedMessageId) return prev;
            const next = { ...prev };
            if (conv.pinnedMessageId) {
              next[conv.id] = {
                messageId: conv.pinnedMessageId,
                pinnedAt: conv.pinnedMessageAt ?? 0,
              };
            } else {
              delete next[conv.id];
            }
            return next;
          });
        }
        // The phone confirmed this conversation read: the mark-read
        // backup is obsolete (a later revert must not resurrect a
        // stale unread count).
        if (conv.unread === 0) readBackupRef.current.delete(conv.id);
      },
      onConversationDeleted: (id) => {
        setConversations((prev) => prev.filter((c) => c.id !== id));
        setMessagesById((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setPinnedIds((prev) => prev.filter((v) => v !== id));
        setMutedIds((prev) => prev.filter((v) => v !== id));
        setArchivedIds((prev) => prev.filter((v) => v !== id));
        setBlockedIds((prev) => prev.filter((v) => v !== id));
        setPinnedByConversation((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setSelectedId((prev) => (prev === id ? null : prev));
      },
      onConversationCreated: (id) => {
        // A lightbox forward waiting on its 1:1 create: send the file
        // into the new conversation, resolve the forward, and open
        // it. Only one create is ever in flight, so a pending forward
        // owns this answer. The list already carries the new row —
        // the engine refreshed it before this callback fired.
        const pending = pendingForwardRef.current;
        if (pending) {
          pendingForwardRef.current = null;
          void (async () => {
            const result = await sendMediaMessageRef.current(id, "", [
              pending.staged,
            ]);
            pending.resolve(
              result.ok
                ? { ok: true, conversationId: id }
                : { ok: false, message: result.message },
            );
            if (result.ok) selectConversationRef.current(id);
          })();
          return;
        }
        // The phone created (or found) the conversation — a group or
        // a 1:1 from the New message dialog: close the dialog (with
        // its exit animation — the phone's answer, not a tap, is
        // what closes it) and open it.
        closeDialogWithExitRef.current();
        setCreateGroupError(null);
        setCreateMessageError(null);
        selectConversationRef.current(id);
      },
      onConversationCreateFailed: (info) => {
        // A lightbox forward waiting on its 1:1 create: the create
        // failed (refusal, timeout, or disconnect) — the forward
        // fails with the phone's words, shown in the picker.
        const pending = pendingForwardRef.current;
        if (pending) {
          pendingForwardRef.current = null;
          pending.resolve({ ok: false, message: info.message });
          return;
        }
        // A refusal for a dialog the user already closed is noise.
        if (dialogRef.current?.kind === "new-group") {
          setCreateGroupError(info.message);
        } else if (dialogRef.current?.kind === "new-message") {
          setCreateMessageError(messageCreateError(info.message));
        }
      },
      // ---- Round 36, notes ----
      onNotes: (list) => {
        setNotes(list);
        // Delete reconcile: a note deleted while away is pruned
        // from the snapshot — if it was open, close the thread
        // instead of stranding it on a vanished note.
        setSelectedId((prev) =>
          prev !== null &&
          isNoteRowId(prev) &&
          !list.some((n) => noteRowId(n.id) === prev)
            ? null
            : prev,
        );
        // Phone wins for the note flags too, like the conversation
        // flags above — the note rows (`note:<id>`) in the
        // pin/archive lists are replaced from the notes, the
        // conversation ids survive untouched.
        setPinnedIds((prev) => [
          ...prev.filter((id) => !isNoteRowId(id)),
          ...list.filter((n) => n.pinned).map((n) => noteRowId(n.id)),
        ]);
        setArchivedIds((prev) => [
          ...prev.filter((id) => !isNoteRowId(id)),
          ...list.filter((n) => n.archived).map((n) => noteRowId(n.id)),
        ]);
      },
      onNoteMessages: (byId) => {
        setNoteMessagesById((prev) => {
          // Keep any optimistic (unsent) rows: they live in React
          // state only, never in the cache, so a full refresh can't
          // carry them — a save started mid-refresh must not vanish
          // when the refresh lands (the ack / live push reconciles
          // it after).
          const next: Record<string, NoteMessage[]> = { ...byId };
          for (const [noteId, list] of Object.entries(prev)) {
            const optimistic = list.filter((m) =>
              m.id.startsWith("local-"),
            );
            if (optimistic.length > 0) {
              next[noteId] = [...(next[noteId] ?? []), ...optimistic];
            }
          }
          return next;
        });
      },
      onNoteThreadMessages: (noteId, messages) => {
        setNoteMessagesById((prev) => ({
          ...prev,
          // Merge, never wholesale-replace: the re-pulled thread
          // (fetch-on-open / attachment refresh) must keep
          // optimistic rows and a reconciled row's staged preview
          // until its synced attachments land. See
          // `mergeNoteThreadMessages`.
          [noteId]: mergeNoteThreadMessages(prev[noteId] ?? [], messages),
        }));
      },
      onNoteUpsert: (note) => {
        setNotes((prev) => {
          const exists = prev.some((n) => n.id === note.id);
          if (!exists) return [...prev, note];
          return prev.map((n) => (n.id === note.id ? { ...n, ...note } : n));
        });
        // The push IS the phone's truth: a flag/title backup for
        // this note is obsolete (a later revert must not resurrect
        // a stale value). The delete backup stays — a stale push
        // re-adding a note mid-delete is the same flicker class as
        // the flags, and the `note_deleted` push (or the revert)
        // settles it.
        noteFlagBackupRef.current.delete(note.id);
        noteTitleBackupRef.current.delete(note.id);
        // The flag lists follow the push, like the conversation
        // flags.
        const rowId = noteRowId(note.id);
        const syncList = (
          setIds: React.Dispatch<React.SetStateAction<string[]>>,
          value: boolean,
        ) =>
          setIds((prev) =>
            value
              ? prev.includes(rowId)
                ? prev
                : [...prev, rowId]
              : prev.filter((v) => v !== rowId),
          );
        syncList(setPinnedIds, note.pinned);
        syncList(setArchivedIds, note.archived);
      },
      onNoteDeleted: (id) => {
        const rowId = noteRowId(id);
        setNotes((prev) => prev.filter((n) => n.id !== id));
        setNoteMessagesById((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setPinnedIds((prev) => prev.filter((v) => v !== rowId));
        setArchivedIds((prev) => prev.filter((v) => v !== rowId));
        setSelectedId((prev) => (prev === rowId ? null : prev));
        noteFlagBackupRef.current.delete(id);
        noteTitleBackupRef.current.delete(id);
        noteBackupRef.current.delete(id);
      },
      onNoteCreated: (noteId) => {
        // The phone created the note — close the dialog (with its
        // exit animation) and open it, like a created group.
        closeDialogWithExitRef.current();
        setCreateNoteError(null);
        selectConversationRef.current(noteRowId(noteId));
      },
      onNoteCreateFailed: (info) => {
        // A refusal for a dialog the user already closed is noise.
        if (dialogRef.current?.kind === "new-note") {
          setCreateNoteError(info.message);
        }
      },
      onNoteMessageNew: (message) => {
        setNoteMessagesById((prev) => ({
          ...prev,
          // Append a genuinely new entry; update in place when the
          // id is already shown. The update arm is the desktop-
          // saved media entry: its ack reconciled the text-only
          // optimistic row to the real id first, so this push —
          // the first frame carrying the attachments — must merge
          // over that row, not be deduped away (see
          // `mergeNoteMessageNew`).
          [message.noteId]: mergeNoteMessageNew(
            prev[message.noteId] ?? [],
            message,
          ),
        }));
      },
      onNoteMessageUpdated: (noteId, message) => {
        noteEditBackupRef.current.delete(message.id);
        setNoteMessagesById((prev) => ({
          ...prev,
          [noteId]: (prev[noteId] ?? []).map((m) =>
            m.id === message.id ? { ...m, ...message } : m,
          ),
        }));
      },
      onNoteMessageDeleted: (noteId, messageId) => {
        noteMessageBackupRef.current.delete(messageId);
        setNoteMessagesById((prev) => ({
          ...prev,
          [noteId]: (prev[noteId] ?? []).filter((m) => m.id !== messageId),
        }));
      },
      onOptimisticNoteMessage: (message) => {
        setNoteMessagesById((prev) => ({
          ...prev,
          [message.noteId]: [...(prev[message.noteId] ?? []), message],
        }));
      },
      onNoteMessageReconciled: (localId, message) => {
        setNoteMessagesById((prev) => {
          const list = prev[message.noteId] ?? [];
          if (!list.some((m) => m.id === localId)) return prev;
          return {
            ...prev,
            // Merge, never wholesale-replace: the ack row is
            // text-only for a media save, and replacing dropped
            // the staged preview (the pasted image vanished
            // post-send). See `reconcileNoteMessage`.
            [message.noteId]: list.map((m) =>
              m.id === localId ? reconcileNoteMessage(m, message) : m,
            ),
          };
        });
      },
      onNoteMessageFailed: (failure) => {
        // `unknown_note`: the note is gone on the phone — the row
        // has nowhere to live, so drop it (the engine already
        // dropped the pending save). Anything else: mark the row
        // failed with the phone's words under the bubble — no retry
        // UI for notes this round, so the entry is never added to
        // `retryableIds`.
        setNoteMessagesById((prev) => {
          const list = prev[failure.noteId] ?? [];
          if (!list.some((m) => m.id === failure.messageId)) return prev;
          if (failure.code === "unknown_note") {
            return {
              ...prev,
              [failure.noteId]: list.filter(
                (m) => m.id !== failure.messageId,
              ),
            };
          }
          return {
            ...prev,
            [failure.noteId]: list.map((m) =>
              m.id === failure.messageId
                ? { ...m, saveError: failure.message }
                : m,
            ),
          };
        });
      },
      onNoteActionReverted: (info) => {
        const { action } = info;
        const rowId = noteRowId(info.noteId);
        if (action === "set_note_pin" || action === "set_note_archived") {
          // Revert from the backup, or from the row's current value
          // when a stale push already cleared the backup (the push
          // IS the phone's value then).
          const backup = noteFlagBackupRef.current.get(info.noteId);
          noteFlagBackupRef.current.delete(info.noteId);
          const flag = action === "set_note_pin" ? "pinned" : "archived";
          const row = notesRef.current.find((n) => n.id === info.noteId);
          const value = backup ? backup[flag] : (row?.[flag] ?? false);
          const setIds = flag === "pinned" ? setPinnedIds : setArchivedIds;
          setIds((ids) =>
            value
              ? ids.includes(rowId)
                ? ids
                : [...ids, rowId]
              : ids.filter((v) => v !== rowId),
          );
          setNotes((prev) =>
            prev.map((n) =>
              n.id === info.noteId
                ? flag === "pinned"
                  ? { ...n, pinned: value }
                  : { ...n, archived: value }
                : n,
            ),
          );
          if (isTauri()) {
            const patch: NoteFieldPatch =
              flag === "pinned"
                ? { pinned: value }
                : { archived: value };
            void updateNoteFields(info.noteId, patch).catch(() => {});
          }
        } else if (action === "rename_note") {
          const backup = noteTitleBackupRef.current.get(info.noteId);
          noteTitleBackupRef.current.delete(info.noteId);
          if (backup !== undefined) {
            setNotes((prev) =>
              prev.map((n) =>
                n.id === info.noteId ? { ...n, title: backup } : n,
              ),
            );
            if (isTauri()) {
              void updateNoteFields(info.noteId, { title: backup }).catch(
                () => {},
              );
            }
          }
        } else if (action === "delete_note") {
          const backup = noteBackupRef.current.get(info.noteId);
          noteBackupRef.current.delete(info.noteId);
          if (backup !== undefined) {
            // Idempotent: a refresh may already have resurrected
            // the note (the optimistic delete writes no cache row).
            setNotes((prev) =>
              prev.some((n) => n.id === info.noteId)
                ? prev
                : [...prev, backup.note],
            );
            setNoteMessagesById((prev) => {
              if (info.noteId in prev) return prev;
              return { ...prev, [info.noteId]: backup.messages };
            });
            const syncList = (
              setIds: React.Dispatch<React.SetStateAction<string[]>>,
              value: boolean,
            ) =>
              setIds((prev) =>
                value
                  ? prev.includes(rowId)
                    ? prev
                    : [...prev, rowId]
                  : prev.filter((v) => v !== rowId),
              );
            syncList(setPinnedIds, backup.note.pinned);
            syncList(setArchivedIds, backup.note.archived);
          }
        } else if (action === "delete_note_message" && info.messageId) {
          const backup = noteMessageBackupRef.current.get(info.messageId);
          noteMessageBackupRef.current.delete(info.messageId);
          if (backup !== undefined) {
            // Re-insert in timestamp order — the thread renders the
            // list as stored.
            setNoteMessagesById((prev) => {
              const list = prev[backup.noteId] ?? [];
              if (list.some((m) => m.id === info.messageId)) return prev;
              const next = [...list, backup.message].sort(
                (a, b) => a.timestamp - b.timestamp,
              );
              return { ...prev, [backup.noteId]: next };
            });
          }
        } else if (action === "edit_note_message" && info.messageId) {
          const backup = noteEditBackupRef.current.get(info.messageId);
          noteEditBackupRef.current.delete(info.messageId);
          if (backup !== undefined) {
            const messageId = info.messageId;
            setNoteMessagesById((prev) => ({
              ...prev,
              [info.noteId]: (prev[info.noteId] ?? []).map((m) =>
                m.id === messageId ? { ...m, body: backup } : m,
              ),
            }));
          }
        }
        setDialog({
          kind: "action-error",
          title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
          body: info.message,
        });
      },
      onNoteAttachmentReady: (attachmentId, messageId, localPath) => {
        // The downloader keys note attachments on `note:<id>` —
        // clear the progress / failed / empty sets under the
        // namespaced key.
        const key = noteAttachmentId(attachmentId);
        setFailedAttachmentIds((prev) => prev.filter((id) => id !== key));
        setEmptyAttachmentIds((prev) => prev.filter((id) => id !== key));
        setAttachmentProgress((prev) => {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
        // Patch the entry's attachment in place (same shape as
        // `onAttachmentReady`). No download-time sticker check: a
        // note photo is never a sticker, and the cached bytes are
        // the encrypted envelope — the PNG header check would read
        // noise.
        setNoteMessagesById((prev) => {
          const ownerId = Object.keys(prev).find((id) =>
            (prev[id] ?? []).some((m) => m.id === messageId),
          );
          if (ownerId === undefined) return prev;
          return {
            ...prev,
            [ownerId]: (prev[ownerId] ?? []).map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    syncAttachments: (m.syncAttachments ?? []).map((a) =>
                      a.id === attachmentId ? { ...a, localPath } : a,
                    ),
                  }
                : m,
            ),
          };
        });
      },
      // Round 3, item 9 — the phone answered a `set_contact_photo`:
      // a refusal shows under the contact's name in the detail pane
      // (the local choice stays applied); a save clears it.
      onContactPhotoFailed: (info) => {
        setContactPhotoError({ address: info.address, message: info.message });
      },
      onContactPhotoSaved: (address) => {
        setContactPhotoError((prev) =>
          prev !== null && samePhoneNumber(prev.address, address)
            ? null
            : prev,
        );
      },
      onCallDialFailed: (info) => {
        // The outgoing popup is already gone — just tell the user.
        setDialog({
          kind: "action-error",
          title: "Couldn't place the call",
          body: info.message,
        });
      },
      onIncomingCall: (party) => {
        // An incoming call → desktop popup, next to the in-app one.
        // Same gating as messages (see `onMessageNew`): the master
        // switch, the caller's muted 1:1 (when one exists), and the
        // muted categories — except focus: the in-app popup spans
        // the whole window, so a focused window already shows the
        // call and needs no OS popup on top of it. The engine fires
        // this exactly once per call (see `onIncomingCall` in
        // sync.ts), so a long ring never repeats the popup.
        if (!isTauri()) return;
        // A caller with no conversation yet never had their avatar
        // requested (no list row asked for it), so no PHOTO can
        // resolve for THIS call — ask now, fire-and-forget, so the
        // next call from them can show it. (This call still gets an
        // icon: the initials fallback below.) Never blocks the
        // notification; a no-op for unknown or photo-less numbers.
        void engineRef.current?.requestAvatar(party.phoneNumber);
        void (async () => {
          const conversation = conversationsRef.current.find(
            (c) =>
              !c.isGroup &&
              c.phoneNumber !== undefined &&
              samePhoneNumber(c.phoneNumber, party.phoneNumber),
          );
          const focused = await getCurrentWindow()
            .isFocused()
            .catch(() => false);
          if (
            !shouldNotifyCall({
              notificationsEnabled: notificationsEnabledRef.current,
              conversationMuted: conversation
                ? mutedIdsRef.current.includes(conversation.id)
                : false,
              category: conversation
                ? classifyConversation(conversation)
                : null,
              mutedCategories: mutedCategoriesRef.current,
              windowFocused: focused,
            })
          ) {
            return;
          }
          // Notification avatars: same as messages — the caller's
          // photo when one is cached (Linux renders it; macOS and
          // Windows ignore the `icon` field), else the rendered
          // initials avatar. A failed render, or any failure
          // resolving the path, just means no icon — the popup
          // itself always shows.
          let icon: string | undefined;
          let iconReason: NotificationIconReason = "no-avatar";
          try {
            const avatarPath =
              engineRef.current?.avatarFor(party.phoneNumber)?.path ?? null;
            const absolute =
              avatarPath === null ? null : await absolutePathFor(avatarPath);
            const outcome = resolveNotificationIcon(avatarPath, absolute);
            icon = outcome.icon;
            iconReason = outcome.reason;
            if (outcome.reason === "no-avatar") {
              // No photo — fall back to the rendered initials avatar
              // (the same initials / person glyph the list shows).
              // A failed render just means no icon.
              const spec = initialsAvatarSpecForCall(
                party,
                conversation,
                (address) => resolveDisplayNameForNotification(address),
              );
              const initialsPath = await ensureInitialsAvatarIcon(
                spec,
              ).catch(() => null);
              if (initialsPath !== null) {
                icon = initialsPath;
                iconReason = "initials";
              }
            }
          } catch {
            // absolutePathFor threw (no app data dir) — the popup
            // still shows, without an icon.
            icon = undefined;
            iconReason = "path-failed";
          }
          // TEMP-DIAG (notification avatars): whether this call
          // popup carries an icon, and why not when it doesn't —
          // the device test that decides whether the avatar lookup
          // or the notification server drops the icon. Reasons only,
          // no addresses or paths.
          diag("info", `notification icon: call ${iconReason}`);
          // Call actions: Answer + Decline buttons on the popup
          // only while Bluetooth HFP is connected (both go over
          // HFP, like the in-app popup). The module getter is
          // always current — the `hfp` React state is stale inside
          // this engine callback's closure. Without HFP the popup
          // has no buttons and its body says to answer on the phone.
          sendCallNotification(
            party,
            conversation ? conversation.id : null,
            icon,
            { canAnswer: getHfpStatus().connected },
          );
        })();
      },
      onMessageNew: (message) => {
        // Round 62, item 1 — a new incoming message unarchives the
        // conversation on the phone, so the desktop follows at once
        // instead of waiting for the `conversation_updated` push
        // (which also carries archived:false and corrects this
        // either way). Outgoing messages don't unarchive: sending
        // from an archived thread is the user's own action, not a
        // new arrival.
        if (!message.isOutgoing) {
          setArchivedIds((prev) =>
            prev.includes(message.conversationId)
              ? prev.filter((id) => id !== message.conversationId)
              : prev,
          );
        }
        setMessagesById((prev) => {
          const thread = prev[message.conversationId] ?? [];
          const existing = thread.find((m) => m.id === message.id);
          if (!existing) {
            return {
              ...prev,
              [message.conversationId]: [...thread, message],
            };
          }
          // Same row, fuller content: the live push after an ack
          // carries the signed body + server date, where the
          // reconciled row still has the body as typed. Replace — but
          // keep a reaction the user set optimistically that the push
          // doesn't know about yet (the whole triple — emoji, author,
          // ownership — round 54).
          const merged =
            existing.reaction && !message.reaction
              ? {
                  ...message,
                  reaction: existing.reaction,
                  reactionBy: existing.reactionBy,
                  reactionIsOwn: existing.reactionIsOwn,
                }
              : message;
          return {
            ...prev,
            [message.conversationId]: thread.map((m) =>
              m.id === message.id ? merged : m,
            ),
          };
        });
        // An incoming message in the open thread is read at once —
        // the user is looking at it — so it is marked read on the
        // phone and its read receipt goes out (round 69, item 3(a)).
        if (
          !message.isOutgoing &&
          message.conversationId === selectedIdRef.current
        ) {
          markThreadReadRef.current(message.conversationId);
        }
        // Live inbound message → desktop popup. Live frames ONLY:
        // this callback fires solely for `message_new` frames
        // (SyncEngine.onMessageNew in sync.ts); bulk / initial sync
        // inserts arrive as `messages_batch` frames and reach React
        // via `onMessages` / `onThreadMessages`, never here — so a
        // 500-message re-sync fires no popups.
        if (isTauri() && !message.isOutgoing) {
          void (async () => {
            // A live message for a conversation the list doesn't know
            // yet is usually a NEW thread: the phone's
            // `conversation_updated` for it landed just before this
            // frame, but the list ref only updates on the next render
            // — so resolve instead of skipping. First the cache
            // (frames dispatch in order and the row is already
            // persisted there); if even the cache misses, decide from
            // the message itself. Every gate below still applies.
            let conversation = conversationsRef.current.find(
              (c) => c.id === message.conversationId,
            );
            if (!conversation) {
              conversation =
                (await getConversation(message.conversationId).catch(
                  () => null,
                )) ?? undefined;
            }
            if (!conversation) {
              const address = message.address ?? null;
              const displayName =
                address === null
                  ? null
                  : resolveDisplayNameForNotification(address);
              conversation = syntheticConversationForMessage(message, {
                displayName,
                isGroup:
                  engineRef.current?.isGroupConversation(
                    message.conversationId,
                  ) ?? false,
                isContact: displayName !== null,
              });
            }
            const focused = await getCurrentWindow()
              .isFocused()
              .catch(() => false);
            if (
              !shouldNotify({
                isIncoming: !message.isOutgoing,
                notificationsEnabled: notificationsEnabledRef.current,
                conversationMuted: mutedIdsRef.current.includes(
                  message.conversationId,
                ),
                category: classifyConversation(conversation),
                mutedCategories: mutedCategoriesRef.current,
                windowFocused: focused,
                conversationSelected:
                  selectedIdRef.current === message.conversationId,
                // A live undecryptable message renders as a
                // placeholder in the thread but never pops a
                // notification (mobile round 67 parity).
                decryptFailed: message.decryptFailed ?? false,
              })
            ) {
              return;
            }
            // Notification avatars: the popup shows the sender's photo
            // when one is cached — the contact's photo in a 1:1, the
            // sender's in a group (see `notificationAvatarAddress`) —
            // else the rendered initials avatar. Only Linux renders
            // it; macOS and Windows ignore the `icon` field. A failed
            // render, or any failure resolving the path, just means
            // no icon — the popup itself always shows.
            let icon: string | undefined;
            let iconReason: NotificationIconReason = "no-avatar";
            try {
              const avatarAddress = notificationAvatarAddress(
                message,
                conversation,
              );
              const avatarPath =
                avatarAddress === null
                  ? null
                  : (engineRef.current
                      ?.avatarFor(avatarAddress)
                      ?.path ?? null);
              const absolute =
                avatarPath === null
                  ? null
                  : await absolutePathFor(avatarPath);
              const outcome = resolveNotificationIcon(avatarPath, absolute);
              icon = outcome.icon;
              iconReason = outcome.reason;
              if (outcome.reason === "no-avatar") {
                // No photo — fall back to the rendered initials avatar
                // (the same initials / person glyph the list shows).
                // A failed render just means no icon.
                const spec = initialsAvatarSpecForMessage(
                  message,
                  conversation,
                  avatarAddress,
                  (address) => resolveDisplayNameForNotification(address),
                );
                const initialsPath = await ensureInitialsAvatarIcon(
                  spec,
                ).catch(() => null);
                if (initialsPath !== null) {
                  icon = initialsPath;
                  iconReason = "initials";
                }
              }
            } catch {
              // absolutePathFor threw (no app data dir) — the popup
              // still shows, without an icon.
              icon = undefined;
              iconReason = "path-failed";
            }
            // TEMP-DIAG (notification avatars): whether this message
            // popup carries an icon, and why not when it doesn't —
            // the device test that decides whether the avatar lookup
            // or the notification server drops the icon. Reasons
            // only, no addresses or paths.
            diag("info", `notification icon: message ${iconReason}`);
            sendMessageNotification(
              message,
              conversation,
              previewModeRef.current,
              focused,
              icon,
            );
          })();
        }
      },
      onMessageUpdated: (conversationId, messageId, patch) => {
        const thread = messagesByIdRef.current[conversationId] ?? [];
        const previous = thread.find((m) => m.id === messageId);
        setMessagesById((prev) => ({
          ...prev,
          [conversationId]: (prev[conversationId] ?? []).map((m) =>
            m.id === messageId ? { ...m, ...patch } : m,
          ),
        }));
        // An E2E edit landed (the peer's, another device's, or the
        // confirmation of this desktop's own): the backup is done,
        // and the list preview follows the new body at once.
        if (patch.body !== undefined || patch.editedAt !== undefined) {
          messageEditBackupRef.current.delete(messageId);
          if (previous !== undefined) {
            refreshConversationPreview(
              conversationId,
              thread.map((m) =>
                m.id === messageId ? { ...m, ...patch } : m,
              ),
              {
                timestamp: previous.timestamp,
                previousBody: previous.body,
              },
            );
          }
        }
      },
      onMessageDeleted: (conversationId, messageId, attachmentIds) => {
        const thread = messagesByIdRef.current[conversationId] ?? [];
        const previous =
          thread.find((m) => m.id === messageId) ??
          messageDeleteBackupRef.current.get(messageId)?.message;
        messageDeleteBackupRef.current.delete(messageId);
        messageEditBackupRef.current.delete(messageId);
        setMessagesById((prev) => ({
          ...prev,
          [conversationId]: (prev[conversationId] ?? []).filter(
            (m) => m.id !== messageId,
          ),
        }));
        clearDeletedMessageState(conversationId, messageId, attachmentIds);
        if (previous !== undefined) {
          refreshConversationPreview(
            conversationId,
            thread.filter((m) => m.id !== messageId),
            {
              timestamp: previous.timestamp,
              previousBody: previous.body,
            },
          );
        }
      },
      onConversationRead: (conversationId) => {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === conversationId ? { ...c, unread: 0 } : c,
          ),
        );
        setMessagesById((prev) => ({
          ...prev,
          [conversationId]: (prev[conversationId] ?? []).map((m) => ({
            ...m,
            read: true,
          })),
        }));
        // Round 62, item 2 — the phone marked this conversation
        // read, so the desktop dismisses its shown popups for it
        // (Linux notify-rust popups close; plugin popups only lose
        // their route). The badge needs no call here: the unread
        // total above already dropped to 0 and the badge effect
        // syncs from it.
        if (isTauri()) {
          void dismissNotificationsForConversation(conversationId);
        }
      },
      onOptimisticMessage: (message) => {
        setMessagesById((prev) => ({
          ...prev,
          [message.conversationId]: [
            ...(prev[message.conversationId] ?? []),
            message,
          ],
        }));
        setRetryableIds((prev) => [...prev, message.id]);
        // Instant list feedback, like the phone's composer: the
        // conversation bumps to the top with the text as typed. The
        // live `conversation_updated` corrects the preview to the
        // signed body.
        setConversations((prev) =>
          prev.map((c) =>
            c.id === message.conversationId
              ? {
                  ...c,
                  lastMessage: message.body,
                  lastMessageAt: message.timestamp,
                }
              : c,
          ),
        );
      },
      onSendReconciled: (localId, message) => {
        setMessagesById((prev) => {
          const thread = prev[message.conversationId] ?? [];
          // The row may already be gone (a `sync_complete` refresh
          // dropped the optimistic row first) — then there is nothing
          // to replace, and the real row is already in state.
          if (!thread.some((m) => m.id === localId)) return prev;
          return {
            ...prev,
            [message.conversationId]: thread.map((m) =>
              m.id === localId ? message : m,
            ),
          };
        });
        setRetryableIds((prev) => [
          ...prev.filter((id) => id !== localId),
          message.id,
        ]);
      },
      onSendFailed: (failure) => {
        if (failure.code === "unknown_conversation") {
          // The conversation is gone: drop the optimistic row. The
          // list refreshes via the `conversation_deleted` push / next
          // sync.
          setMessagesById((prev) => ({
            ...prev,
            [failure.conversationId]: (
              prev[failure.conversationId] ?? []
            ).filter((m) => m.id !== failure.messageId),
          }));
          setRetryableIds((prev) =>
            prev.filter((id) => id !== failure.messageId),
          );
          return;
        }
        const reason =
          failure.code === "hub_not_default_sms"
            ? HUB_NOT_DEFAULT_SEND_ERROR
            : failure.message;
        setMessagesById((prev) => ({
          ...prev,
          [failure.conversationId]: (
            prev[failure.conversationId] ?? []
          ).map((m) =>
            m.id === failure.messageId
              ? { ...m, status: "failed", sendError: reason }
              : m,
          ),
        }));
      },
      onScheduleConfirmed: (key, messageId) => {
        setScheduled((prev) =>
          prev.map((s) =>
            s.clientMessageId === key ? { ...s, messageId } : s,
          ),
        );
      },
      onScheduleFailed: (key, code, message) => {
        // A failure for an entry the user already cancelled is noise —
        // the dialog only shows when the record is still there.
        if (
          !scheduledRef.current.some((s) => s.clientMessageId === key)
        ) {
          return;
        }
        setScheduled((prev) =>
          prev.filter((s) => s.clientMessageId !== key),
        );
        setDialog({
          kind: "action-error",
          title: "Couldn't schedule message",
          body:
            code === "hub_not_default_sms"
              ? HUB_NOT_DEFAULT_SCHEDULE_ERROR
              : message,
        });
      },
      onScheduleFired: (key) => {
        setScheduled((prev) =>
          prev.filter((s) => s.clientMessageId !== key),
        );
      },
      onScheduleCancelled: (key) => {
        setScheduled((prev) =>
          prev.filter((s) => s.clientMessageId !== key),
        );
      },
      onScheduleCancelFailed: (key, _code, message) => {
        // Same noise guard as `onScheduleFailed`: a late failure for
        // an entry that already went (fired, or hub-changed) shows
        // nothing. The entry STAYS — the phone still holds the
        // schedule, so the user can retry the cancel.
        if (
          !scheduledRef.current.some((s) => s.clientMessageId === key)
        ) {
          return;
        }
        setDialog({
          kind: "action-error",
          title: "Couldn't cancel scheduled message",
          body: `${message} The message is still scheduled.`,
        });
      },
      onPhoneSchedules: (entries) => {
        // Round 71, item 19 — the phone's pending schedules,
        // wholesale: drop this desktop's previous view of
        // phone-originated schedules and replace it with the
        // snapshot. Desktop-created entries (a client key) and legacy
        // local-only entries (no row id, no client key) are untouched.
        // A phone-originated record is exactly one with a phone row
        // id and no client key. The title comes from the snapshot
        // when the phone sends it, else the live conversation title,
        // else the conversation id (the row still renders).
        setScheduled((prev) => [
          ...prev.filter(
            (s) =>
              s.clientMessageId !== undefined || s.messageId === undefined,
          ),
          ...entries.map((entry) => ({
            id: `scheduled-phone-${entry.messageId}`,
            conversationId: entry.conversationId,
            title:
              entry.title ??
              conversationsRef.current.find(
                (c) => c.id === entry.conversationId,
              )?.title ??
              entry.conversationId,
            body: entry.body,
            sendAt: entry.sendAt,
            messageId: entry.messageId,
          })),
        ]);
      },
      onPhoneScheduleNew: (entry) => {
        // Round 72, item 1 — the phone created a schedule live: merge
        // the one entry into the phone-originated view, upsert by
        // phone row id (a re-sent frame replaces, never duplicates).
        // Same record shape and title fallback as the snapshot merge
        // above; the snapshot stays the reconciler.
        const id = `scheduled-phone-${entry.messageId}`;
        setScheduled((prev) => [
          ...prev.filter((s) => s.id !== id),
          {
            id,
            conversationId: entry.conversationId,
            title:
              entry.title ??
              conversationsRef.current.find(
                (c) => c.id === entry.conversationId,
              )?.title ??
              entry.conversationId,
            body: entry.body,
            sendAt: entry.sendAt,
            messageId: entry.messageId,
          },
        ]);
      },
      onPhoneScheduleCancelled: (messageId) => {
        setScheduled((prev) =>
          prev.filter(
            (s) =>
              !(
                s.messageId === messageId && s.clientMessageId === undefined
              ),
          ),
        );
      },
      onPhoneScheduleCancelFailed: (messageId, _code, message) => {
        // Same noise guard as `onScheduleCancelFailed`: a late failure
        // for an entry that already went shows nothing. The entry
        // STAYS — the phone still holds the schedule, so the user can
        // retry the cancel.
        if (
          !scheduledRef.current.some(
            (s) => s.messageId === messageId && s.clientMessageId === undefined,
          )
        ) {
          return;
        }
        setDialog({
          kind: "action-error",
          title: "Couldn't cancel scheduled message",
          body: `${message} The message is still scheduled.`,
        });
      },
      onChatBackgroundChanged: () => {
        // Round 72 — background sync: the hub set a conversation's
        // background (another device picked it, or the hub's current
        // set on (re)connect). The engine already stored it; bump
        // the version so App re-reads the background store and the
        // thread re-renders with the new background.
        setChatBackgroundVersion((v) => v + 1);
      },
      onAttachmentReady: (attachmentId, messageId, localPath) => {
        setFailedAttachmentIds((prev) =>
          prev.filter((id) => id !== attachmentId),
        );
        setEmptyAttachmentIds((prev) =>
          prev.filter((id) => id !== attachmentId),
        );
        // Download-time sticker check: a PNG that just landed, sent
        // with no caption, whose header says exactly 512×512 is a
        // sticker — classify it before any tile renders it (the
        // tile's on-load report is the backstop for files cached in
        // an earlier session). The header parse reads no image
        // element and decodes nothing.
        if (localPath !== null) {
          const owner = Object.values(messagesByIdRef.current)
            .flat()
            .find((m) => m.id === messageId);
          const att = owner?.syncAttachments?.find(
            (a) => a.id === attachmentId,
          );
          if (
            owner !== undefined &&
            att !== undefined &&
            att.mimeType === "image/png"
          ) {
            const body = owner.body;
            void readCachedFile(localPath)
              .then((bytes) => {
                if (isDownloadedSticker(bytes, att.mimeType, body)) {
                  setStickerIds((prev) =>
                    prev.includes(attachmentId)
                      ? prev
                      : [...prev, attachmentId],
                  );
                }
              })
              .catch(() => {});
          }
        }
        setAttachmentProgress((prev) => {
          if (!(attachmentId in prev)) return prev;
          const next = { ...prev };
          delete next[attachmentId];
          return next;
        });
        // Patch the attachment's path in place (same shape as
        // `onMessageUpdated`). `localPath: null` clears a stale path
        // so the placeholder re-renders and the download starts.
        // Only the conversation holding the message is rebuilt: the
        // old code mapped every conversation's list on every completed
        // download, a full-store map per file on a media-heavy thread.
        // A message that isn't in React state (a conversation never
        // opened this session) leaves the state untouched entirely —
        // no re-render at all.
        setMessagesById((prev) => {
          const ownerId = Object.keys(prev).find((id) =>
            (prev[id] ?? []).some((m) => m.id === messageId),
          );
          if (ownerId === undefined) return prev;
          return {
            ...prev,
            [ownerId]: (prev[ownerId] ?? []).map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    syncAttachments: (m.syncAttachments ?? []).map((a) =>
                      a.id === attachmentId ? { ...a, localPath } : a,
                    ),
                  }
                : m,
            ),
          };
        });
      },
      onAttachmentProgress: (attachmentId, received, total) =>
        setAttachmentProgress((prev) => {
          const current = prev[attachmentId];
          if (
            current &&
            current.received === received &&
            current.total === total
          ) {
            return prev;
          }
          return { ...prev, [attachmentId]: { received, total } };
        }),
      onAttachmentFailed: (attachmentId) => {
        setAttachmentProgress((prev) => {
          if (!(attachmentId in prev)) return prev;
          const next = { ...prev };
          delete next[attachmentId];
          return next;
        });
        setEmptyAttachmentIds((prev) =>
          prev.filter((id) => id !== attachmentId),
        );
        setFailedAttachmentIds((prev) =>
          prev.includes(attachmentId) ? prev : [...prev, attachmentId],
        );
      },
      onAttachmentEmpty: (attachmentId) => {
        setAttachmentProgress((prev) => {
          if (!(attachmentId in prev)) return prev;
          const next = { ...prev };
          delete next[attachmentId];
          return next;
        });
        setEmptyAttachmentIds((prev) =>
          prev.includes(attachmentId) ? prev : [...prev, attachmentId],
        );
      },
      onContactsChanged: () => setContactsVersion((v) => v + 1),
      onActionReverted: (info) => {
        const { action } = info;
        if (action === "mark_read" || action === "mark_all_read") {
          // Restore the unread counts the optimistic clear took.
          // Silent — the badge reappearing is the signal; a modal for
          // a failed mark-read would be noise. (The messages' own read
          // flags stay set; the next sync refresh converges them.)
          setConversations((prev) =>
            prev.map((c) => {
              const backedUp = readBackupRef.current.get(c.id);
              if (backedUp === undefined) return c;
              if (action === "mark_read" && c.id !== info.conversationId) {
                return c;
              }
              readBackupRef.current.delete(c.id);
              return { ...c, unread: backedUp };
            }),
          );
          return;
        }
        if (action === "set_category_muted") {
          // Revert to the last phone-confirmed set — not a blind
          // flip-back, so a second toggle in flight can't be undone
          // by this one's failure. The echoed category attributes
          // the failure; the set itself is phone truth either way.
          setMutedCategories(lastSyncedMutedCategoriesRef.current);
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "set_maps_provider") {
          // Revert to the last phone-confirmed value — not a blind
          // flip-back, for the same reason as the category mutes.
          // A `stale` refusal reverts SILENTLY: the phone already
          // holds a newer choice (its broadcast carries it), so
          // there is nothing the user can act on; any other
          // refusal shows the dialog.
          setMapsProvider(lastSyncedMapsProviderRef.current.provider);
          setMapsProviderUpdatedAt(
            lastSyncedMapsProviderRef.current.updatedAt,
          );
          if (info.code !== "stale") {
            setDialog({
              kind: "action-error",
              title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
              body: info.message,
            });
          }
          return;
        }
        if (action === "set_encryption_setting") {
          // Revert to the last phone-confirmed settings — not a
          // blind flip-back, for the same reason as the category
          // mutes: a second toggle in flight can't be undone by
          // this one's failure. The echoed setting attributes the
          // failure; the set itself is phone truth either way.
          setEncryptionSettings(lastSyncedEncryptionSettingsRef.current);
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "set_display_setting") {
          // Revert to the last phone-confirmed settings — not a
          // blind flip-back, for the same reason as the category
          // mutes: a second change in flight can't be undone by
          // this one's failure. The echoed setting attributes the
          // failure; the set itself is phone truth either way.
          const last = lastSyncedDisplaySettingsRef.current;
          setShowAvatars(last.showAvatars);
          setShowCategories(last.showCategories);
          setPreviewLines(last.previewLines);
          setUseAddressBookPhotos(last.useAddressBookPhotos);
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "set_profile") {
          // Revert to the last phone-confirmed profile — not a
          // blind flip-back, for the same reason as the display
          // settings: a second change in flight can't be undone
          // by this one's failure. The Settings view reads the
          // same state, so it reverts with the app.
          setOwnProfile(lastSyncedOwnProfileRef.current);
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "set_chat_color") {
          // Revert to the last phone-confirmed color — not a blind
          // flip-back, for the same reason as the category mutes:
          // a second pick in flight can't be undone by this one's
          // failure. The echoed conversation id attributes the
          // failure. Unlike `set_maps_provider` there is no silent
          // refusal: the phone holds no newer color the desktop
          // hasn't already applied (its echo carries it).
          const conversationId = info.conversationId ?? "";
          if (conversationId !== "") {
            const last =
              chatColorConfirmedRef.current.get(conversationId);
            // `undefined` here means the phone never sent a color
            // for this conversation — the pick predates any echo —
            // so the local override is cleared back to default.
            setChatColor(conversationId, last ?? null);
            setChatColorVersion((v) => v + 1);
          }
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "rename_conversation") {
          // No optimistic change to revert — the rename only lands
          // when the phone's `conversation_updated` echo carries the
          // new name. A refusal just tells the user; the dialog
          // stays closed and the title is unchanged.
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "set_e2e_verified") {
          // Revert the peer's verified flag to the last
          // phone-confirmed value — not a blind flip-back, for the
          // same reason as the category mutes. The echoed address
          // attributes the failure; the dialog closes over the
          // safety-number view (it replaces it — the user reopens
          // it from the detail pane).
          const address = info.address ?? "";
          const last = lastSyncedE2ePeersRef.current[address];
          if (address !== "") {
            setE2ePeers((prev) => {
              const current = prev[address];
              if (!current) return prev;
              return {
                ...prev,
                [address]: {
                  ...current,
                  verified: last?.verified ?? false,
                },
              };
            });
          }
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "retry_e2e_probe") {
          // No optimistic change to revert — the retry just didn't
          // go through. Tell the user; they can retry from the
          // detail pane. The phone's message shows verbatim, so the
          // new failure codes (blocked, already_encrypted,
          // invalid_address, not_one_to_one, send_failed,
          // unknown_conversation) read as the phone wrote them.
          // `rate_limited` can't occur via a manual retry (the phone
          // gates those on its probe budget instead), but if it ever
          // arrives the title says what it is, not a generic failure.
          // The counter clears the box's RETRYING state — but only
          // for the frame that never left (`not_connected`, which
          // has no `action_result`): a refusal already bumped it
          // via `onE2eProbeResult`.
          if (info.code === "not_connected") {
            setE2eProbeResultKey((v) => v + 1);
          }
          setDialog({
            kind: "action-error",
            title:
              info.code === "rate_limited"
                ? "Too many encryption checks"
                : (ACTION_ERROR_TITLES[action] ?? "Change not applied"),
            body: info.message,
          });
          return;
        }
        if (
          action === "set_pin" ||
          action === "set_archived" ||
          action === "set_muted" ||
          action === "set_blocked"
        ) {
          // Revert from the phone's last-known row value: the row was
          // never optimistically changed, only the list and the cache
          // were — so the row is still the phone's truth.
          const conversationId = info.conversationId ?? "";
          const row = conversationsRef.current.find(
            (c) => c.id === conversationId,
          );
          const flag =
            action === "set_pin"
              ? "pinned"
              : action === "set_archived"
                ? "archived"
                : action === "set_muted"
                  ? "muted"
                  : "blocked";
          const value = row ? (row[flag] ?? false) : false;
          const setIds =
            flag === "pinned"
              ? setPinnedIds
              : flag === "archived"
                ? setArchivedIds
                : flag === "muted"
                  ? setMutedIds
                  : setBlockedIds;
          setIds((prev) =>
            value
              ? prev.includes(conversationId)
                ? prev
                : [...prev, conversationId]
              : prev.filter((v) => v !== conversationId),
          );
          if (isTauri()) {
            const flags: ConversationFlags = {};
            flags[flag] = value;
            void updateConversationFlags(conversationId, flags).catch(
              () => {},
            );
          }
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "set_reaction" && info.messageId) {
          const prevReaction = reactionBackupRef.current.get(
            info.messageId,
          );
          reactionBackupRef.current.delete(info.messageId);
          const messageId = info.messageId;
          const conversationId = info.conversationId ?? "";
          setMessagesById((prev) => ({
            ...prev,
            [conversationId]: (prev[conversationId] ?? []).map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    reaction: prevReaction?.reaction,
                    reactionBy: prevReaction?.reactionBy,
                    reactionIsOwn: prevReaction?.reactionIsOwn,
                  }
                : m,
            ),
          }));
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "edit_message" && info.messageId) {
          const backup = messageEditBackupRef.current.get(info.messageId);
          messageEditBackupRef.current.delete(info.messageId);
          if (backup !== undefined) {
            const messageId = info.messageId;
            const thread =
              messagesByIdRef.current[backup.conversationId] ?? [];
            setMessagesById((prev) => ({
              ...prev,
              [backup.conversationId]: (
                prev[backup.conversationId] ?? []
              ).map((m) =>
                m.id === messageId
                  ? {
                      ...m,
                      body: backup.body,
                      edited: backup.edited,
                      editedAt: backup.editedAt,
                      editRevision: backup.editRevision,
                      e2eMessageId: backup.e2eMessageId,
                    }
                  : m,
              ),
            }));
            refreshConversationPreview(
              backup.conversationId,
              thread.map((m) =>
                m.id === messageId ? { ...m, body: backup.body } : m,
              ),
              { timestamp: backup.timestamp, previousBody: "" },
            );
          }
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "delete_message" && info.messageId) {
          const backup = messageDeleteBackupRef.current.get(info.messageId);
          messageDeleteBackupRef.current.delete(info.messageId);
          if (backup !== undefined) {
            const { message } = backup;
            const thread =
              messagesByIdRef.current[message.conversationId] ?? [];
            const restored = thread.some((m) => m.id === message.id)
              ? thread
              : [...thread, message].sort(
                  (a, b) => a.timestamp - b.timestamp,
                );
            setMessagesById((prev) => ({
              ...prev,
              [message.conversationId]: restored,
            }));
            if (backup.pinned !== undefined) {
              const pinned = backup.pinned;
              setPinnedByConversation((prev) =>
                prev[message.conversationId] === undefined
                  ? { ...prev, [message.conversationId]: pinned }
                  : prev,
              );
            }
            refreshConversationPreview(message.conversationId, restored, {
              timestamp: message.timestamp,
              previousBody: "",
            });
          }
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
        if (action === "set_pinned_message") {
          // Revert from the phone's last-known row value, like the
          // flags.
          const conversationId = info.conversationId ?? "";
          const row = conversationsRef.current.find(
            (c) => c.id === conversationId,
          );
          setPinnedByConversation((prev) => {
            const next = { ...prev };
            if (row?.pinnedMessageId) {
              next[conversationId] = {
                messageId: row.pinnedMessageId,
                pinnedAt: row.pinnedMessageAt ?? 0,
              };
            } else {
              delete next[conversationId];
            }
            return next;
          });
          setDialog({
            kind: "action-error",
            title: ACTION_ERROR_TITLES[action] ?? "Change not applied",
            body: info.message,
          });
          return;
        }
      },
    });
    engineRef.current = engine;
    let cancelled = false;
    void engine.init().then((available) => {
      if (cancelled) return;
      if (!available) {
        // No Tauri bridge (plain browser / preview): mock data only.
        setConversations(MOCK_CONVERSATIONS);
        setMessagesById(MOCK_MESSAGES);
        return;
      }
      // Cached conversations + threads first (instant list), then the
      // current connection state — a connect that already resolved
      // before the engine mounted still starts its sync.
      void engine
        .loadCache()
        .catch(() => {
          // Empty or unreadable cache: stays empty until the first sync.
        })
        .finally(() => {
          if (cancelled) return;
          // Restore the session-only schedule maps from the persisted
          // list (and reap schedules that fired while away) before
          // the first sync — the batch check then matches fired
          // messages against the restored keys.
          void engine.restoreSchedules(scheduledRef.current);
          void engine.handleConnection(connectionRef.current);
        });
    });
    return () => {
      cancelled = true;
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  // Round 70 — the typing SEND side (desktop → hub → peer): one
  // `TypingSender` for the app's lifetime, fed from the composer's
  // draft effect (`onComposerTyping` below). The send function reads
  // `engineRef` lazily, so it works even if the engine mounts
  // after this effect. `dispose()` on unmount sends STOP if a
  // START is live, so the peer's indicator never sticks.
  const typingSenderRef = useRef<TypingSender | null>(null);
  useEffect(() => {
    const sender = new TypingSender((conversationId, typing) => {
      void engineRef.current?.sendTyping(conversationId, typing);
    });
    typingSenderRef.current = sender;
    return () => {
      sender.dispose();
      typingSenderRef.current = null;
    };
  }, []);

  // Gap 2 — the presence SEND side (desktop → hub → peer): one
  // `PresenceSender` for the app's lifetime, fed from the
  // thread-open / thread-leave effect below (next to
  // `markThreadRead`). The send function reads `engineRef`
  // lazily, so it works even if the engine mounts after this
  // effect. `dispose()` on unmount sends STOP if a VIEWING is
  // live, so the peer's indicator never sticks.
  const presenceSenderRef = useRef<PresenceSender | null>(null);
  useEffect(() => {
    const sender = new PresenceSender((conversationId, viewing) => {
      void engineRef.current?.sendPresence(conversationId, viewing);
    });
    presenceSenderRef.current = sender;
    // Away/idle: a minimized/hidden or unfocused window, or a few
    // minutes without input, must not keep telling the peer
    // "Active now" (the phone/tablet stop presence when the
    // thread stops being visible). The sender owns the state —
    // STOP once on going away, VIEWING again on return — this
    // effect only feeds it window and input events. Activity is
    // reported only from a focused, visible window (a pointer
    // drifting over an unfocused window is not use), and
    // pointermove is throttled: it only needs to beat the idle
    // timer, not track the mouse.
    const syncSuspended = () => {
      sender.setSuspended(document.hidden || !document.hasFocus());
    };
    let lastActivityAt = 0;
    const onActivity = () => {
      if (document.hidden || !document.hasFocus()) return;
      const now = Date.now();
      if (now - lastActivityAt < 10_000) return;
      lastActivityAt = now;
      sender.noteActivity();
    };
    const onFocus = () => {
      lastActivityAt = Date.now();
      syncSuspended();
    };
    document.addEventListener("visibilitychange", syncSuspended);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", syncSuspended);
    window.addEventListener("pointerdown", onActivity);
    window.addEventListener("pointermove", onActivity);
    window.addEventListener("keydown", onActivity);
    window.addEventListener("wheel", onActivity, { passive: true });
    window.addEventListener("touchstart", onActivity, { passive: true });
    syncSuspended();
    return () => {
      document.removeEventListener("visibilitychange", syncSuspended);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", syncSuspended);
      window.removeEventListener("pointerdown", onActivity);
      window.removeEventListener("pointermove", onActivity);
      window.removeEventListener("keydown", onActivity);
      window.removeEventListener("wheel", onActivity);
      window.removeEventListener("touchstart", onActivity);
      sender.dispose();
      presenceSenderRef.current = null;
    };
  }, []);

  // HFP (Bluetooth calling) once at startup: queries the session
  // state and subscribes to the HFP events (see `hfp.ts`). Outside
  // the desktop app there is no bridge and this is a no-op — the
  // status just stays disconnected.
  useEffect(() => {
    let teardown: (() => void) | undefined;
    let cancelled = false;
    void initHfp().then((fn) => {
      if (cancelled) fn();
      else teardown = fn;
    });
    return () => {
      cancelled = true;
      teardown?.();
    };
  }, []);

  // Notification clicks, registered once at mount: the listener must
  // exist while a popup is shown for its click to be reported. A click
  // resolves to its conversation id (see `notifications.ts`), then the
  // window is restored — unminimize, show, focus, in that order — and
  // the conversation opens (which also marks it read). A call click
  // restores the window the same way and opens the caller's thread
  // when one exists; with no thread it just restores the window, and
  // the incoming-call popup is already on screen there. The call
  // ACTION listener lives in the same effect: an Answer/Decline
  // tap on a call popup routes through the SAME handlers as the
  // in-app popup's buttons — no second answer path.
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let unlistenCallActions: (() => void) | undefined;
    const restoreWindow = async () => {
      const win = getCurrentWindow();
      try {
        await win.unminimize();
        await win.show();
        await win.setFocus();
      } catch {
        // The window may already be visible — open the thread anyway.
      }
    };
    listenForNotificationClicks(
      (conversationId) => {
        void (async () => {
          await restoreWindow();
          selectConversationRef.current(conversationId);
        })();
      },
      (conversationId) => {
        void (async () => {
          await restoreWindow();
          if (conversationId !== null) {
            selectConversationRef.current(conversationId);
          }
        })();
      },
    )
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // No bridge — no click routing.
      });
    listenForNotificationCallActions(
      () => void answerIncomingCall(),
      () => void declineIncomingCall(),
    )
      .then((fn) => {
        if (cancelled) fn();
        else unlistenCallActions = fn;
      })
      .catch(() => {
        // No bridge — no call-action routing.
      });
    return () => {
      cancelled = true;
      unlisten?.();
      unlistenCallActions?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    getConnectionStatus()
      .then((status) => {
        if (!cancelled) setConnection(status);
      })
      .catch(() => {
        // No bridge (plain browser / preview) — stays disconnected.
      });
    onConnectionState((status) => {
      if (!cancelled) setConnection(status);
      // TEMP-DIAG: connection transitions in the diagnostics log
      // (state only; the failure reason is our own generic wording).
      diag(
        "info",
        status.state === "failed" && status.error
          ? `connection failed: ${status.error}`
          : `connection ${status.state}`,
      );
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        // No bridge — no live updates.
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Auto-connect: the background watch. When a phone was previously
  // linked and the app is disconnected, scan for that hub (by its
  // stable hub id, at whatever address it answers from now) and
  // connect on its own — at startup, and whenever the phone comes
  // back onto the Wi-Fi while the app runs. When the phone is not on
  // the LAN at all (it is out), the watch dials the last-known
  // tunnel address from the backend's store instead — once per
  // activation, after a couple of failed LAN scans. The loop only has
  // to get ONE connect started: the backend's retry task owns the
  // connection from there (it keeps retrying after any failure and
  // re-discovers the hub at a new address), so the watch never scans
  // while the state is connecting, connected, or failed — see
  // `shouldWatch` in `src/lib/autoConnect.ts`. No UI of its own: the
  // Settings Connection row already shows "Connecting…" while it
  // runs, and a background connect flows through the same
  // connection-state event as a manual one, so the engine's delta
  // sync runs exactly as if the user had tapped Connect.
  const autoConnectWatchActive = shouldWatch({
    available: isTauri(),
    linkedHubId: loadCacheHubId(),
    state: connection.state,
    error: connection.error,
    userDisconnected: autoConnectSuppressed,
  });

  useEffect(() => {
    if (!autoConnectWatchActive) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      });
    const run = async () => {
      let failedScans = 0;
      let remoteDialTried = false;
      while (!cancelled) {
        // The linked hub is re-read every cycle: a forget clears the
        // record, and the loop must stop instead of dialling a hub
        // the user just unlinked. (The connection change from the
        // forget normally restarts this effect first; this is the
        // backstop.)
        const linkedHubId = loadCacheHubId();
        if (!linkedHubId) return;
        let phones: DiscoveredPhone[];
        try {
          phones = await scanForPhones(AUTO_CONNECT_SCAN_TIMEOUT_SECS);
        } catch {
          if (cancelled) return;
          failedScans += 1;
          await sleep(nextScanDelayMs(failedScans));
          continue;
        }
        if (cancelled) return;
        const known = findKnownHub(phones, linkedHubId);
        if (!known) {
          failedScans += 1;
          // Remote case: the phone is not on this network at all —
          // after a couple of failed LAN scans, dial the last-known
          // tunnel address from the store (once per activation). A
          // returned status means the backend owns it now (connected,
          // connecting, or failed-with-retry-task), so the loop ends;
          // a throw means no task started, so the loop keeps
          // scanning the LAN and does not re-dial.
          if (remoteDialDue(failedScans, remoteDialTried)) {
            remoteDialTried = true;
            let tunnelIp: string | null = null;
            try {
              const hubs = await listKnownHubs();
              tunnelIp = findKnownHubTunnelIp(hubs, linkedHubId);
            } catch {
              tunnelIp = null;
            }
            if (cancelled) return;
            if (tunnelIp) {
              try {
                const status = await connectToPhone(
                  "",
                  DEFAULT_HUB_PORT,
                  linkedHubId,
                  tunnelIp,
                );
                if (cancelled) return;
                setConnection(status);
                return;
              } catch {
                if (cancelled) return;
              }
            }
          }
          await sleep(nextScanDelayMs(failedScans));
          continue;
        }
        // Found the known hub at its CURRENT address — connect once
        // and stop. Any returned status means the backend owns it now
        // (connected, connecting, or failed-with-retry-task), so the
        // loop ends either way; a throw means no task started, so
        // the loop backs off and tries again. The TXT tunnel address
        // rides along: when the phone's tunnel is up, the backend
        // dials it first, with the LAN host as fallback.
        try {
          const status = await connectToPhone(
            known.host,
            known.port,
            known.hub_id,
            known.tunnel_ip,
          );
          if (cancelled) return;
          setConnection(status);
        } catch {
          if (cancelled) return;
          failedScans += 1;
          await sleep(nextScanDelayMs(failedScans));
          continue;
        }
        return;
      }
    };
    void run();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [autoConnectWatchActive]);

  // A connect in flight lifts the explicit-disconnect suppression:
  // the user tapped Connect (or the watch connected on its own —
  // moot then, since the watch only runs unsuppressed). A later
  // deliberate disconnect sets it again.
  useEffect(() => {
    if (clearsSuppression(connection.state)) {
      setAutoConnectSuppressed(false);
    }
  }, [connection.state]);

  // Every connection change goes to the engine: connect starts (or
  // resumes) the sync, disconnect pauses it. On a (re)connect with a
  // thread open, re-mark it read — a mark-read sent while offline never
  // reached the phone, and the phone's markRead is idempotent, so this
  // is harmless when the thread is already read. A disconnect also
  // clears download progress (those downloads became interrupted,
  // silently) so no placeholder shows a stale "Downloading… 45%".
  useEffect(() => {
    void engineRef.current?.handleConnection(connection);
    if (connection.state === "connected" && selectedIdRef.current) {
      // A mark-read sent while offline never reached the phone, and
      // the phone's markRead is idempotent — so re-mark the open
      // thread, with its receipt (round 69, item 3(a)), when it has
      // unread to report. The engine dedups the receipt by
      // watermark, so a re-mark with nothing new sends nothing.
      const openId = selectedIdRef.current;
      const openUnread =
        conversationsRef.current.find((c) => c.id === openId)?.unread ?? 0;
      if (openUnread > 0) markThreadReadRef.current(openId);
      else void engineRef.current?.markRead(openId);
    }
    if (connection.state !== "connected") {
      setAttachmentProgress({});
    }
  }, [connection]);

  // A fresh sync error shows again even after an earlier one was dismissed.
  useEffect(() => {
    if (syncUi.error) setSyncErrorDismissed(false);
  }, [syncUi.error]);

  // The delta-dialog timer: while a delta sync is running, arm the
  // "lasts more than a moment" threshold; anything else (first sync,
  // finished, error) clears it.
  useEffect(() => {
    if (syncUi.phase !== "syncing" || !syncUi.isDelta) {
      setDeltaSyncElapsed(false);
      return;
    }
    const timer = window.setTimeout(
      () => setDeltaSyncElapsed(true),
      DELTA_SYNC_DIALOG_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [syncUi.phase, syncUi.isDelta]);

  const handleSyncRetry = () => {
    setSyncErrorDismissed(false);
    void engineRef.current?.retry();
  };

  const handleResync = () => {
    setSelectedId(null);
    void engineRef.current?.resync();
  };

  const handleForget = () => {
    setSelectedId(null);
    void engineRef.current?.forgetHub();
  };

  // Round 50 backups: a restore landed in the cache while Settings
  // was open — reload the lists (and the open thread's messages, via
  // the same maps the engine callbacks feed) so the restored rows
  // show without a restart.
  const handleBackupRestored = () => {
    void (async () => {
      setConversations(await listConversations());
      // The cache keeps only `replyToMessageId` — re-resolve the
      // quote snapshots before handing the lists to the UI, or no
      // quote renders (not even "Message unavailable").
      const messages = await listAllMessages();
      await resolveMessageQuotes(Object.values(messages).flat(), (address) =>
        engineRef.current?.resolveContactName(address) ?? null,
      );
      setMessagesById(messages);
      setNotes(applyNotePlacements(await listNotes()));
      const noteMessages = await listAllNoteMessages();
      await resolveNoteMessageQuotes(Object.values(noteMessages).flat());
      setNoteMessagesById(noteMessages);
    })();
  };

  // Follow the OS theme live while the System choice is active.
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    saveJson(THEME_STORAGE_KEY, theme);
  }, [theme]);
  // The accent is stored as a raw hex string, not JSON; the default
  // accent stores nothing at all (absent = default).
  useEffect(() => {
    try {
      if (accent === null) {
        window.localStorage.removeItem(ACCENT_STORAGE_KEY);
      } else {
        window.localStorage.setItem(ACCENT_STORAGE_KEY, accent);
      }
    } catch {
      // Storage unavailable — the accent still applies for this session.
    }
  }, [accent]);
  useEffect(() => {
    saveJson(SORT_STORAGE_KEY, sort);
  }, [sort]);
  useEffect(() => {
    saveJson(PINNED_STORAGE_KEY, pinnedIds);
  }, [pinnedIds]);
  useEffect(() => {
    saveJson(MUTED_STORAGE_KEY, mutedIds);
  }, [mutedIds]);
  useEffect(() => {
    saveJson(ARCHIVED_STORAGE_KEY, archivedIds);
  }, [archivedIds]);
  useEffect(() => {
    saveJson(BLOCKED_STORAGE_KEY, blockedIds);
  }, [blockedIds]);
  useEffect(() => {
    saveJson(PINNED_MESSAGES_KEY, pinnedByConversation);
  }, [pinnedByConversation]);
  useEffect(() => {
    saveJson(DETAIL_STORAGE_KEY, detailOpen);
  }, [detailOpen]);
  useEffect(() => {
    saveJson(SIDEBAR_STORAGE_KEY, sidebarCollapsed);
  }, [sidebarCollapsed]);
  useEffect(() => {
    saveJson(SELECTED_CATEGORY_STORAGE_KEY, category);
  }, [category]);
  useEffect(() => {
    saveJson(SELECTED_CUSTOM_CATEGORY_STORAGE_KEY, selectedCustomCategoryId);
  }, [selectedCustomCategoryId]);
  useEffect(() => {
    saveJson(AMOLED_STORAGE_KEY, amoled);
  }, [amoled]);
  useEffect(() => {
    saveJson(TEXT_SCALE_STORAGE_KEY, textScale);
  }, [textScale]);
  useEffect(() => {
    saveJson(DENSITY_STORAGE_KEY, density);
  }, [density]);
  useEffect(() => {
    saveJson(SHOW_AVATARS_STORAGE_KEY, showAvatars);
  }, [showAvatars]);
  useEffect(() => {
    saveJson(SHOW_CATEGORIES_STORAGE_KEY, showCategories);
  }, [showCategories]);
  useEffect(() => {
    saveJson(PREVIEW_LINES_STORAGE_KEY, previewLines);
  }, [previewLines]);
  useEffect(() => {
    saveJson(USE_ADDRESS_BOOK_PHOTOS_STORAGE_KEY, useAddressBookPhotos);
  }, [useAddressBookPhotos]);
  useEffect(() => {
    saveJson(SIGNATURE_STORAGE_KEY, signature);
  }, [signature]);
  useEffect(() => {
    saveJson(NOTIFICATIONS_STORAGE_KEY, notificationsEnabled);
  }, [notificationsEnabled]);
  useEffect(() => {
    saveJson(PREVIEW_MODE_STORAGE_KEY, previewMode);
  }, [previewMode]);
  useEffect(() => {
    saveJson(MAPS_PROVIDER_STORAGE_KEY, mapsProvider);
  }, [mapsProvider]);
  useEffect(() => {
    saveJson(MAPS_PROVIDER_UPDATED_AT_STORAGE_KEY, mapsProviderUpdatedAt);
  }, [mapsProviderUpdatedAt]);
  useEffect(() => {
    saveJson(MUTED_CATEGORIES_STORAGE_KEY, mutedCategories);
  }, [mutedCategories]);
  useEffect(() => {
    saveJson(SCHEDULED_STORAGE_KEY, scheduled);
    // Round 62, item 10 — the SQLite mirror of the Scheduled view
    // (the durable copy; localStorage stays as the pre-sync cache
    // and the non-Tauri fallback).
    if (isTauri()) {
      void replaceScheduledMessages(scheduled).catch(() => {});
    }
  }, [scheduled]);
  useEffect(() => {
    saveJson(DELAYED_SEND_SECONDS_STORAGE_KEY, delayedSendSeconds);
  }, [delayedSendSeconds]);
  useEffect(() => {
    saveVoiceCompatMode(voiceCompatMode);
  }, [voiceCompatMode]);
  useEffect(() => {
    saveVoiceLimitLength(voiceLimitLength);
  }, [voiceLimitLength]);

  // Round 62, item 10 — the SQLite stores, loaded once at startup:
  // scheduled records (SQLite wins when it has rows; a localStorage
  // list written after the last SQLite save keeps its local-only
  // rows, and the save effect above converges the two) and held
  // delayed sends (past-due rows fire through the ticker below;
  // future rows resume their countdown). A failure leaves the
  // localStorage state untouched — the stores are a mirror, never
  // a gate on launch.
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void listScheduledMessages()
      .then((stored) => {
        if (cancelled || stored.length === 0) return;
        setScheduled((prev) => {
          const known = new Set(stored.map((s) => s.id));
          return [...stored, ...prev.filter((s) => !known.has(s.id))];
        });
        // The engine mounted with the localStorage list — restore
        // the SQLite rows too (tracked keys are skipped, so this
        // is safe to run after the mount restore).
        void engineRef.current?.restoreSchedules(stored);
      })
      .catch(() => {});
    void listDelayedSends()
      .then((stored) => {
        if (!cancelled) setDelayedSends(stored);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const dark = theme === "dark" || (theme === "system" && systemDark);

  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);

  // Category per conversation, from its latest message (like the
  // mobile app). A note files under its assigned category (the
  // first builtin key), defaulting to Personal — a note is the
  // user's own writing, never a stranger's message. The row ids
  // are namespaced (`note:<id>`), so they can't collide with
  // conversation ids here.
  const categoryById = useMemo(() => {
    const map = new Map<string, MessageCategory>();
    for (const conversation of conversations) {
      map.set(conversation.id, classifyConversation(conversation));
    }
    for (const note of notes) {
      const builtin = noteCategoryKeys(note).find((k) =>
        k.startsWith("builtin:"),
      );
      map.set(
        noteRowId(note.id),
        (builtin?.slice("builtin:".length) as MessageCategory) ?? "personal",
      );
    }
    return map;
  }, [conversations, notes]);

  // Round 67 item 14 — one conversation's effective membership
  // keys: the hub's assignment when it has one, otherwise the
  // single classifier category (the phone's rule — a conversation
  // with no explicit assignment shows in its classifier tab).
  // Notes carry their assigned keys (default Personal); a custom
  // key naming a category the phone no longer lists drops, so the
  // note never files under a vanished tab.
  const effectiveCategoryKeysById = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const conversation of conversations) {
      map.set(
        conversation.id,
        resolveEffectiveCategoryKeys(
          conversation.id,
          customAssignments,
          classifyConversation(conversation),
        ),
      );
    }
    const knownCustom = new Set(
      customCategories.map((c) => customCategoryKey(c.id)),
    );
    for (const note of notes) {
      const keys = noteCategoryKeys(note).filter(
        (k) => k.startsWith("builtin:") || knownCustom.has(k),
      );
      map.set(
        noteRowId(note.id),
        new Set(keys.length > 0 ? keys : [builtinCategoryKey("personal")]),
      );
    }
    return map;
  }, [conversations, notes, customAssignments, customCategories]);

  // The list rows: conversations + notes interleaved by recency (the
  // note rows are mapped fresh every render — see `noteToConversation`).
  // The display-layer copy of the conversations (list + thread +
  // details render from this, never from the raw frame state).
  // Round 74 — the peer-title override (the mirror of the
  // phone's list override): a 1:1 with NO contact entry shows
  // the peer's pushed display name as its title. A contact name
  // always wins (the raw engine resolver — contact-only — is
  // the test, not the peer-falling-back wrapper below); groups
  // keep the phone's title. Re-runs when the peer profiles land
  // or the contact directory changes (a new contact name wins
  // over a pushed name).
  const displayConversations = useMemo(
    () => [
      ...conversations.map((c) => {
        if (c.isGroup) return c;
        const address = c.phoneNumber ?? c.addresses?.[0] ?? null;
        if (address === null) return c;
        const pushed = peerProfilesRef.current[peerProfileKey(address)]?.displayName;
        if (!pushed?.trim()) return c;
        if (
          useAddressBookPhotos &&
          engineRef.current?.resolveContactName(address) !== null
        ) {
          return c;
        }
        return { ...c, title: pushed };
      }),
      ...notes.map((note) => noteToConversation(note)),
    ],
    [conversations, notes, peerProfiles, contactsVersion, useAddressBookPhotos],
  );

  // Total unread across everything except archived conversations —
  // the app-icon badge total, and the sidebar's All tally.
  const allUnread = useMemo(() => {
    let total = 0;
    for (const conversation of conversations) {
      if (archivedSet.has(conversation.id)) continue;
      total += conversation.unread;
    }
    return total;
  }, [conversations, archivedSet]);

  // App-icon badge: one effect on the unread total covers new
  // messages, mark-read, and archive (0 clears the badge via null).
  useEffect(() => {
    if (!isTauri()) return;
    void syncBadgeCount(allUnread);
  }, [allUnread]);

  // Sidebar rows: All plus every category with at least one visible
  // conversation, each with its unread tally (shown only when > 0).
  // Notes count toward their assigned category (they're unread 0,
  // so they add the tab, never a tally); Vault notes count
  // nowhere here. A conversation the hub assigned to two
  // built-ins counts in both; one assigned only to a custom
  // category counts in none.
  const tabs = useMemo<CategoryTabData[]>(() => {
    const unreadByKey = new Map<string, number>();
    for (const conversation of displayConversations) {
      if (archivedSet.has(conversation.id)) continue;
      if (conversation.inVault) continue;
      const keys = effectiveCategoryKeysById.get(conversation.id);
      if (keys) {
        for (const key of keys) {
          unreadByKey.set(key, (unreadByKey.get(key) ?? 0) + conversation.unread);
        }
      }
    }
    const list: CategoryTabData[] = [
      { category: null, unread: allUnread, muted: false },
    ];
    for (const cat of CATEGORY_ORDER) {
      const key = builtinCategoryKey(cat);
      if (unreadByKey.has(key)) {
        list.push({
          category: cat,
          unread: unreadByKey.get(key) ?? 0,
          muted: mutedCategories.includes(cat),
        });
      }
    }
    // Round 67 item 14 — the custom tabs, after the built-ins, in
    // the phone's order: one per custom category holding at least
    // one visible conversation (the same empty-category rule as the
    // built-ins — a brand-new category appears once it has a
    // conversation). Custom mutes do not sync, so `muted` is false.
    for (const custom of customCategories) {
      const key = customCategoryKey(custom.id);
      if (unreadByKey.has(key)) {
        list.push({
          category: null,
          unread: unreadByKey.get(key) ?? 0,
          muted: false,
          customCategoryId: custom.id,
          label: custom.name,
          color: custom.color,
        });
      }
    }
    return list;
  }, [
    displayConversations,
    effectiveCategoryKeysById,
    archivedSet,
    allUnread,
    mutedCategories,
    customCategories,
  ]);

  const sortedConversations = useMemo(() => {
    const visible =
      listView === "vault"
        ? displayConversations.filter((c) => c.inVault === true)
        : listView === "archived"
          ? displayConversations.filter(
              (c) => archivedSet.has(c.id) && !c.inVault,
            )
          : displayConversations.filter(
              (c) => !archivedSet.has(c.id) && !c.inVault,
            );
    const byTime = (a: Conversation, b: Conversation) => b.lastMessageAt - a.lastMessageAt;
    if (sort === "unread") {
      return [...visible].sort((a, b) => {
        const aUnread = a.unread > 0 ? 0 : 1;
        const bUnread = b.unread > 0 ? 0 : 1;
        return aUnread - bUnread || byTime(a, b);
      });
    }
    return [...visible].sort(byTime);
  }, [displayConversations, listView, archivedSet, sort]);

  const selected = displayConversations.find((c) => c.id === selectedId) ?? null;
  // The open thread's messages: a note thread maps its entries to
  // bubbles (`noteMessageToMessage`); a conversation reads its
  // synced messages. Both render through the same ThreadView.
  const selectedMessages = useMemo(() => {
    if (selectedId === null) return [];
    if (isNoteRowId(selectedId)) {
      const entries =
        noteMessagesById[rawNoteId(selectedId)] ?? [];
      return entries.map((entry) =>
        noteMessageToMessage(rawNoteId(selectedId), entry),
      );
    }
    return messagesById[selectedId] ?? [];
  }, [selectedId, noteMessagesById, messagesById]);
  // The selected conversation's per-chat accent override (null = no
  // override = the app accent). Read fresh every render — the detail
  // pane bumps `chatColorVersion` after a pick, so a change lands on
  // the next render with no other state to keep in sync. A note's
  // color comes from the phone's row (`bubbleColorArgb`), not from a
  // desktop override — the detail pane has no color picker in note
  // mode.
  const selectedChatColor =
    selected !== null
      ? selected.isNote
        ? noteBubbleColorHex(
            notes.find((n) => noteRowId(n.id) === selected.id),
          )
        : getChatColor(selected.id)
      : null;
  // Round 71, items 14–15 — the selected thread's effective
  // gradient (the per-chat override wins over the app accent) and
  // its custom background (+ brightness). Read fresh every render
  // like `selectedChatColor` above. A note has neither — the detail
  // pane has no color/background picker in note mode.
  const selectedChatGradient =
    selected !== null && !selected.isNote
      ? resolveAccentGradient(selectedChatColor ?? accent)
      : null;
  const selectedChatBackground =
    selected !== null && !selected.isNote
      ? getChatBackground(selected.id)
      : null;
  const selectedChatBrightness =
    selected !== null && !selected.isNote
      ? getChatBrightness(selected.id)
      : null;
  // The contact-photo failure for the SELECTED 1:1 conversation (the
  // detail pane shows it under the name): the stored error's address
  // and the conversation's address can differ in form (+1 or not),
  // so the match is the normalized / NANP-suffix comparison, not a
  // string equality. A failure for another conversation shows
  // nothing here — it reappears when that conversation is selected.
  const selectedContactAddress =
    selected !== null && !selected.isGroup
      ? (selected.phoneNumber ?? selected.addresses?.[0])
      : undefined;
  const contactPhotoErrorForSelected =
    contactPhotoError !== null &&
    selectedContactAddress !== undefined &&
    samePhoneNumber(selectedContactAddress, contactPhotoError.address)
      ? contactPhotoError.message
      : null;
  // Round 42 — the selected 1:1 peer's safety-number row + this
  // thread's E2E notices. The peer lookup is by the conversation's
  // address; the phone keys its set on the same addresses, but the
  // forms can differ (+1 or not — the contact-photo match has the
  // same problem), so an exact miss falls back to the normalized
  // comparison. Round 48 — when several keys match, the one WITH
  // a safety number wins over the first match (a keyless legacy
  // +1 row must not hide the number — see resolveE2ePeerAddress).
  // A group or a note has neither (E2E is 1:1 only).
  // The resolved address (the peer map's key) is what the dialog
  // opens with, so its lookup can't miss.
  const selectedE2eAddress =
    selected !== null &&
    !selected.isGroup &&
    !selected.isNote &&
    selectedContactAddress !== undefined
      ? (resolveE2ePeerAddress(selectedContactAddress, e2ePeers) ??
        selectedContactAddress)
      : undefined;
  const selectedE2ePeer =
    selectedE2eAddress !== undefined
      ? (e2ePeers[selectedE2eAddress] ?? null)
      : null;
  const selectedE2eNotices =
    selected !== null && !selected.isNote
      ? (e2eNotices[selected.id] ?? [])
      : [];

  /**
   * PDF export: a snapshot of the selected conversation + its messages
   * (oldest first), rendered into a print-only root outside .app that
   * window.print() sends to the system print dialog — "Print to File
   * (PDF)" saves it. Cleared on afterprint, which fires when the
   * dialog closes; never cleared on a timeout, since removing the
   * nodes while the dialog is open would blank the print.
   */
  const [exportData, setExportData] = useState<{
    conversation: Conversation;
    messages: Message[];
  } | null>(null);

  const startExportPdf = useCallback(() => {
    if (!selected) return;
    const messages = [...selectedMessages].sort(
      (a, b) => a.timestamp - b.timestamp,
    );
    setExportData({ conversation: selected, messages });
  }, [selected, selectedMessages]);

  useEffect(() => {
    if (!exportData) return;
    let cancelled = false;
    const clear = () => {
      if (!cancelled) setExportData(null);
    };
    window.addEventListener("afterprint", clear);
    // Two frames: the print DOM must be painted before the dialog opens.
    const raf = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (cancelled) return;
        try {
          window.print();
        } catch {
          clear();
        }
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      window.removeEventListener("afterprint", clear);
    };
  }, [exportData]);

  /**
   * True only while the phone is connected right now. (The thread
   * empty state does NOT use this — it decides from the connection
   * state + linked record + suppression via `threadEmptyState`, so a
   * linked-but-reconnecting phone shows a spinner instead of the
   * Link prompt.)
   */
  const isConnected = connection.state === "connected";

  /**
   * Whether a phone was linked before, for the thread empty state:
   * the cache owner record (`relay.cacheHubId`) holds the hub id
   * once a sync request has gone out, `""` after a wipe, `null`
   * when never recorded — only a real id counts as linked before
   * (the same reading the auto-connect watch uses).
   */
  const hasLinkedPhone = (loadCacheHubId() ?? "") !== "";

  /**
   * The Connection lost banner waits ~10s after the connection
   * drops before showing: a connect takes a few seconds, and the
   * banner must not flash on every slow handshake. The clock starts
   * when the connection LEAVES "connected" and keeps running
   * through the connecting/failed flapping of the reconnect watch —
   * only a successful connect resets it. A phone that was never
   * linked shows nothing (there is no connection to lose).
   */
  const [showConnectionLost, setShowConnectionLost] = useState(false);
  const connectionDownSinceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!hasLinkedPhone || connection.state === "connected") {
      connectionDownSinceRef.current = null;
      setShowConnectionLost(false);
      return;
    }
    if (connectionDownSinceRef.current === null) {
      connectionDownSinceRef.current = Date.now();
    }
    const remaining =
      10_000 - (Date.now() - connectionDownSinceRef.current);
    if (remaining <= 0) {
      setShowConnectionLost(true);
      return;
    }
    const timer = setTimeout(() => setShowConnectionLost(true), remaining);
    return () => clearTimeout(timer);
  }, [connection.state, hasLinkedPhone]);

  /**
   * Why the composer is disabled, if it is (Slice 3 refuses offline
   * sends instead of queueing — an SMS going out hours after it was
   * typed violates what "send" means). The preview (no bridge) always
   * sends via the mock, so it is never disabled. An unknown default
   * status (`null`) does not disable: the phone refuses with
   * `hub_not_default_sms` if it isn't the default, and the failure
   * explains itself inline.
   */
  const sendDisabledReason: SendDisabledReason | null = !isTauri()
    ? null
    : connection.state === "connected"
      ? syncUi.isDefaultSms === false
        ? "hub-not-default"
        : null
      : connection.state === "connecting" || connection.state === "failed"
        ? "reconnecting"
        : "not-connected";

  const retryableIdSet = useMemo(
    () => new Set(retryableIds),
    [retryableIds],
  );

  const failedAttachmentSet = useMemo(
    () => new Set(failedAttachmentIds),
    [failedAttachmentIds],
  );

  const emptyAttachmentSet = useMemo(
    () => new Set(emptyAttachmentIds),
    [emptyAttachmentIds],
  );

  const stickerIdSet = useMemo(() => new Set(stickerIds), [stickerIds]);

  // A tile's photo classified as a sticker by its real dimensions.
  const onReportSticker = useCallback((attachmentId: string) => {
    setStickerIds((prev) =>
      prev.includes(attachmentId) ? prev : [...prev, attachmentId],
    );
  }, []);

  /**
   * Open the lightbox on an attachment — unless it is a sticker or
   * a GIF. A sticker floats on the thread; tapping one opens
   * nothing (there is no photo to view). A GIF plays inline in the
   * thread; tapping one opens nothing either (GIFs are not in the
   * lightbox rotation). The check runs here, at the one choke
   * point both the thread tap and the detail-pane tile tap funnel
   * through — the lightbox's own list filter can't catch a direct
   * tap, because the open item is pinned into the list. An
   * UNCLASSIFIED sticker still opens (nothing has measured it yet)
   * — the thread / tile / lightbox on-load reports classify it on
   * sight, so the next tap is refused.
   */
  const openLightbox = useCallback(
    (attachmentId: string) => {
      // Round 36: the open thread first — a note attachment id can
      // collide with an MMS id in another thread, so the global
      // search below could find the wrong file. A note photo opens
      // directly: it is never a sticker, and the metadata arms
      // would misread it.
      const selId = selectedIdRef.current;
      if (selId !== null && isNoteRowId(selId)) {
        const entries =
          noteMessagesByIdRef.current[rawNoteId(selId)] ?? [];
        const noteAtt = entries
          .flatMap((m) => m.syncAttachments ?? [])
          .find((a) => a.id === attachmentId);
        if (
          noteAtt !== undefined &&
          isLightboxMimeType(noteAtt.mimeType)
        ) {
          setLightboxAttachmentId(attachmentId);
          return;
        }
        // Not a lightbox file in this note — fall through to the
        // global search (a stale tap from the previous thread).
      }
      const owner = Object.values(messagesByIdRef.current)
        .flat()
        .find((m) =>
          m.syncAttachments?.some((a) => a.id === attachmentId),
        );
      const att = owner?.syncAttachments?.find(
        (a) => a.id === attachmentId,
      );
      if (
        owner !== undefined &&
        att !== undefined &&
        (stickerIds.includes(attachmentId) ||
          isStickerAttachment(att, owner.body) ||
          !isLightboxMimeType(att.mimeType))
      ) {
        return;
      }
      setLightboxAttachmentId(attachmentId);
    },
    [stickerIds],
  );

  // Stable wrappers for the thread's request-on-render effect (an
  // inline closure would re-fire it on every render).
  const requestAttachment = useCallback(
    (attachmentId: string, messageId: string, isNote?: boolean) => {
      void engineRef.current?.requestAttachment(
        attachmentId,
        messageId,
        isNote,
      );
    },
    [],
  );
  const retryAttachment = useCallback((attachmentId: string) => {
    // Round 36: the downloader keys note attachments on `note:<id>`
    // — the retry originates in the open thread, so the open
    // thread decides the namespace (the raw id alone is ambiguous:
    // the MMS and note id spaces collide).
    const id =
      selectedIdRef.current !== null &&
      isNoteRowId(selectedIdRef.current)
        ? noteAttachmentId(attachmentId)
        : attachmentId;
    engineRef.current?.retryAttachment(id);
  }, []);

  // Slice 5: stable wrappers for the engine's contact resolvers (the
  // directory lives in the engine; these read it live on each render
  // — the `contactsVersion` bump above is what re-renders the app
  // when it changes, so the callbacks themselves never go stale).
  // Round 74 — both resolvers fall back to the peer's PUSHED
  // profile when there is no contact entry (the override rule,
  // desktop half — mirrors the phone's `PeerProfileResolver`):
  // contact photo > pushed avatar > null (initial disc);
  // contact name > pushed display name > null (the number).
  // Each half resolves independently: a contact with a name but
  // no photo shows the contact name + the pushed avatar. The
  // pushed avatar rides as a data URL (`src`, no `path` — there
  // is no downloaded file for it, and the notification icon
  // path stays contact-only).
  const peerProfileFor = useCallback(
    (address: string) => peerProfilesRef.current[peerProfileKey(address)] ?? null,
    [],
  );
  const resolveContactName = useCallback(
    (address: string) => {
      const contact = engineRef.current?.resolveContactName(address) ?? null;
      const pushed = peerProfileFor(address)?.displayName;
      const pushedName = pushed?.trim() ? pushed : null;
      return useAddressBookPhotosRef.current
        ? (contact ?? pushedName)
        : (pushedName ?? contact);
    },
    [peerProfileFor],
  );
  const avatarFor = useCallback(
    (address: string) => {
      const contact = engineRef.current?.avatarFor(address) ?? null;
      const peer = peerProfileFor(address);
      const src = peerAvatarSrc(peer);
      const pushed =
        src === null
          ? null
          : { src, path: null, version: peer?.updatedAtMs ?? null };
      return useAddressBookPhotosRef.current
        ? (contact ?? pushed)
        : (pushed ?? contact);
    },
    [peerProfileFor],
  );
  const requestAvatar = useCallback((address: string) => {
    void engineRef.current?.requestAvatar(address);
  }, []);
  const retryContacts = useCallback(() => {
    void engineRef.current?.requestContacts();
  }, []);

  /**
   * Change a 1:1 contact's photo (round 3, item 9 — the detail
   * pane's camera badge): native file picker (images only), the
   * picked file read back through Rust (the fs plugin is scoped to
   * $APPDATA and cannot read a user-picked path), auto-cropped to a
   * centered 512 px square, then applied locally at once and sent to
   * the phone by the engine. Cancel = the dialog returns null and
   * nothing happens. A non-image pick, an unreadable file, or a
   * failed crop shows in the detail pane under the name (never a
   * crash); the phone's own refusal arrives later via the engine
   * callback and shows the same way.
   */
  const handleSetContactPhoto = useCallback((address: string) => {
    void (async () => {
      setContactPhotoError((prev) =>
        prev !== null && samePhoneNumber(prev.address, address) ? null : prev,
      );
      let picked: string | string[] | null;
      try {
        picked = await openFileDialog({
          multiple: false,
          filters: [
            {
              name: "Images",
              extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"],
            },
          ],
        });
      } catch {
        setContactPhotoError({
          address,
          message: "Couldn't open the file picker — try again.",
        });
        return;
      }
      if (picked === null) return;
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (path === undefined) return;
      let photoBase64url: string;
      try {
        photoBase64url = await invoke<string>("read_picked_photo", { path });
      } catch {
        // TEMP-DIAG: the read failed (message only, no paths).
        diag("error", "contact photo read failed");
        setContactPhotoError({
          address,
          message: "Couldn't read that file — try another image.",
        });
        return;
      }
      let bytes: Uint8Array;
      try {
        bytes = base64urlDecode(photoBase64url);
      } catch {
        setContactPhotoError({
          address,
          message: "Couldn't read that file — try another image.",
        });
        return;
      }
      const prepared = await prepareContactPhoto(new Blob([bytes as BlobPart]));
      if (!prepared.ok) {
        setContactPhotoError({ address, message: prepared.message });
        return;
      }
      await engineRef.current?.setContactPhoto(address, prepared.bytes);
    })();
  }, []);

  // Mirror mobile: with "Show categories" off, filtering is off too and
  // the list shows every conversation unfiltered. The stored category is
  // kept, so filtering resumes with it when the toggle comes back on.
  const effectiveCategory = showCategories ? category : null;
  // Round 67 item 14 — the same for the custom selection.
  const effectiveCustomCategoryId = showCategories ? selectedCustomCategoryId : null;

  /**
   * Round 57 — pick a maps provider (Settings → Maps app).
   * Optimistic, like the category mutes: the choice applies at once
   * and the pick writes through to the phone with its marker — but
   * unlike the mutes it is last-write-wins, so a refusal reverts
   * via `onActionReverted` and the phone's `maps_provider` frame
   * confirms a success. A pick made offline stays pending locally
   * and the next `maps_provider` frame pushes it (the engine does
   * not revert a frame that never left). Outside Tauri (web
   * preview) there is no phone, so the pick stays local-only.
   */
  const changeMapsProvider = (provider: MapsProvider) => {
    const updatedAt = Date.now();
    setMapsProvider(provider);
    setMapsProviderUpdatedAt(updatedAt);
    if (isTauri()) {
      void engineRef.current?.setMapsProvider(provider, updatedAt);
    }
  };

  /**
   * Toggle a category mute (Settings → Notifications). Optimistic,
   * like the conversation flags: the list updates at once and the
   * toggle writes through to the phone, which is the source of truth
   * — a refusal reverts via `onActionReverted`, and the phone's
   * `category_mutes` frame confirms a success. Outside Tauri (web
   * preview) there is no phone, so the toggle stays local-only.
   */
  const toggleMutedCategory = (category: MessageCategory) => {
    const next = !mutedCategoriesRef.current.includes(category);
    setMutedCategories((prev) =>
      prev.includes(category)
        ? prev.filter((c) => c !== category)
        : [...prev, category],
    );
    if (isTauri()) {
      void engineRef.current?.setCategoryMuted(category, next);
    }
  };

  /**
   * GAP 12-desktop — flip one Encryption toggle (Settings →
   * Encryption). Optimistic, like the category mutes: the row
   * flips at once and the toggle writes through to the phone,
   * which is the source of truth — a refusal reverts via
   * `onActionReverted`, and the phone's `encryption_settings`
   * frame confirms a success. Outside Tauri (web preview) there
   * is no phone, so the toggle stays local-only. The toggles are
   * send-only on the phone; this gap does not gate the desktop's
   * own senders on them.
   */
  const toggleEncryptionSetting = (setting: EncryptionSettingKey) => {
    const key: keyof EncryptionSettings =
      setting === "auto_discover_relay_contacts"
        ? "autoDiscoverRelayContacts"
        : setting === "typing_indicators"
          ? "typingIndicators"
          : setting === "presence_indicators"
            ? "presenceIndicators"
            : "readReceipts";
    const next = !encryptionSettingsRef.current[key];
    setEncryptionSettings((prev) => ({ ...prev, [key]: next }));
    if (isTauri()) {
      void engineRef.current?.setEncryptionSetting(setting, next);
    }
  };

  /**
   * Round 73 follow-up — change one Display setting (Settings →
   * Conversation list). Optimistic, like the Encryption toggles:
   * the row flips at once and the change writes through to the
   * phone, which is the source of truth — a refusal reverts via
   * `onActionReverted`, and the phone's `display_settings` frame
   * confirms a success. The localStorage keys stay as a last-known
   * cache (the save effects persist every state change), so the
   * list never flickers to defaults on launch before the snapshot
   * arrives. Outside Tauri (web preview) there is no phone, so the
   * change stays local-only.
   */
  const changeDisplaySetting = (
    setting: DisplaySettingKey,
    value: boolean | 1 | 2,
  ) => {
    if (setting === "show_avatars") {
      setShowAvatars(value as boolean);
    } else if (setting === "show_categories") {
      setShowCategories(value as boolean);
    } else if (setting === "use_address_book_photos") {
      setUseAddressBookPhotos(value as boolean);
    } else {
      setPreviewLines(value as 1 | 2);
    }
    if (isTauri()) {
      void engineRef.current?.setDisplaySetting(setting, value);
    }
  };

  /**
   * Round 74 — edit the phone's OWN profile (Settings → profile
   * section). Optimistic, like the display settings: the name /
   * avatar applies at once and the edit writes through to the
   * phone with `set_profile`, which is the source of truth — a
   * refusal reverts via `onActionReverted`, and the phone's
   * `own_profile` frame confirms a success. The avatar is the
   * 96 px thumbnail as base64 (or null to leave it unchanged —
   * there is no "clear avatar" in this frame). Outside Tauri
   * (web preview) there is no phone, so the edit stays local-only.
   */
  const changeOwnProfile = (
    displayName: string | null,
    avatarBase64: string | null,
  ) => {
    setOwnProfile((current) => ({
      ...current,
      displayName,
      ...(avatarBase64 !== null
        ? { avatarBase64, avatarHash: current.avatarHash }
        : {}),
    }));
    if (isTauri()) {
      void engineRef.current?.setProfile(displayName, avatarBase64);
    }
  };

  /**
   * Round 42 — mark a 1:1 peer's safety number verified (or clear
   * it). Optimistic, like the category mutes: the dialog flips at
   * once and the toggle writes through to the phone, which is the
   * source of truth — a refusal reverts via `onActionReverted`,
   * and the phone's `e2e_safety_numbers` frame confirms a success.
   * Outside Tauri (web preview) there is no phone, so the toggle
   * stays local-only.
   */
  const setE2eVerified = (address: string, verified: boolean) => {
    setE2ePeers((prev) => {
      const current = prev[address];
      if (!current) return prev;
      return { ...prev, [address]: { ...current, verified } };
    });
    if (isTauri()) {
      void engineRef.current?.setE2eVerified(address, verified);
    }
  };

  /**
   * Round 42 — ask the phone to re-probe a 1:1 peer for Relay E2E.
   * No optimistic change (there is nothing to flip — the phone's
   * `e2e_safety_numbers` frame carries the result); a refusal
   * reports via `onActionReverted`. `method` is the box's popup
   * choice (standard = data-SMS probe, alternate = regular-SMS
   * RLYH: probe).
   */
  const retryE2eProbe = (address: string, method: E2eProbeMethod) => {
    if (isTauri()) {
      void engineRef.current?.retryE2eProbe(address, method);
    }
  };

  const selectConversation = (id: string) => {
    setSelectedId(id);
    // TEMP-DIAG: id only, never the title or any message text.
    diag("info", `conversation selected ${id}`);
    setView("chat");
    // Round 36: a note opens without the SMS machinery — no
    // mark-read (notes are never unread), no thread fetch. An
    // empty or incomplete note pulls its history from the phone
    // instead of sitting empty; a complete note re-pulls its
    // newest page so attachments the live push predated still
    // land (the engine refuses quietly when offline).
    if (isNoteRowId(id)) {
      if (isTauri()) {
        void engineRef.current?.fetchNoteMessages(rawNoteId(id));
      }
      return;
    }
    // Opening a thread marks it read on the phone (Slice 3 write-back),
    // once the unread count is backed up for a revert. The local clear
    // below is optimistic; the phone confirms via `conversation_updated`.
    const prevUnread =
      conversations.find((c) => c.id === id)?.unread ?? 0;
    if (prevUnread > 0) {
      readBackupRef.current.set(id, prevUnread);
      if (isTauri()) markThreadRead(id);
    }
    setConversations((prev) =>
      prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)),
    );
    setMessagesById((prev) => ({
      ...prev,
      [id]: (prev[id] ?? []).map((m) => ({ ...m, read: true })),
    }));
    // The cache update keeps the next launch consistent.
    if (isTauri()) void markConversationRead(id).catch(() => {});
    // Fetch-on-open: an empty or incomplete thread pulls its history
    // from the phone instead of sitting empty (the engine no-ops when
    // the thread is complete, and refuses quietly when offline).
    if (isTauri()) void engineRef.current?.fetchThread(id);
  };
  // Keep the engine-callback mirror current (see its declaration
  // above the engine mount effect).
  selectConversationRef.current = selectConversation;

  /**
   * Round 69, item 3(a) + gap 4b — mark one thread read on the phone
   * AND send its read receipt: the phone marks the thread read
   * (`mark_read`) and, for an encrypted thread, sends the "read up
   * to" data SMS to the peer(s) — 0x07 for 1:1 (`send_read_receipt`),
   * 0x08 for groups (`send_group_read_receipt`). The receipt's
   * watermark is `max(now, newest incoming date)` (mobile's
   * `maybeSendReadReceipt`); the engine dedups by watermark, so a
   * call with nothing new to report sends nothing. Unencrypted
   * threads send no receipt — a peer without a session hasn't
   * proven it runs Relay. The phone owns the final gates (its own
   * toggle, live session, group membership), so this only narrows
   * to encrypted here.
   *
   * Call sites: opening a thread (prevUnread > 0), a live incoming
   * message in the open thread, and the reconnect re-mark (open
   * thread with unread). The `mark_all_read` path sends no receipts
   * — that is a phone-side decision for a later round.
   */
  const markThreadRead = useCallback((conversationId: string) => {
    void engineRef.current?.markRead(conversationId);
    const conversation = conversationsRef.current.find(
      (c) => c.id === conversationId,
    );
    if (!conversation || !conversation.encrypted) {
      return;
    }
    const thread = messagesByIdRef.current[conversationId] ?? [];
    const readUpTo = computeReadUpTo(Date.now(), thread);
    if (conversation.isGroup) {
      void engineRef.current?.sendGroupReadReceipt(
        conversationId,
        readUpTo,
      );
      return;
    }
    void engineRef.current?.sendReadReceipt(conversationId, readUpTo);
  }, []);
  markThreadReadRef.current = markThreadRead;

  /**
   * Gap 13 — the leave-time read receipt (mobile round 70b's
   * `maybeSendLeaveReadReceipt`): when the user leaves a thread,
   * send a receipt if the thread holds an incoming message newer
   * than the last receipt sent for it. That covers the hole the
   * open + live-incoming triggers miss: an open receipt that
   * failed (sent while offline, so the watermark never landed)
   * and messages read without a mark-read episode firing. The
   * gate (`hasNewIncomingSince`) keeps it silent when the open /
   * live-incoming receipts already covered everything — the
   * engine dedups by watermark as a second guard. Same encrypted
   * narrowing as `markThreadRead` (gap 4b added the group branch):
   * a group read goes out as a group receipt (0x08), a 1:1 read
   * as the 1:1 receipt (0x07); the phone owns the final gates
   * (its own toggle, live session).
   */
  const maybeSendLeaveReadReceipt = useCallback((conversationId: string) => {
    const conversation = conversationsRef.current.find(
      (c) => c.id === conversationId,
    );
    if (!conversation || !conversation.encrypted) {
      return;
    }
    const thread = messagesByIdRef.current[conversationId] ?? [];
    const lastSent =
      engineRef.current?.getReadReceiptLastSentUpTo(conversationId) ?? 0;
    if (!hasNewIncomingSince(thread, lastSent)) return;
    const readUpTo = computeReadUpTo(Date.now(), thread);
    if (conversation.isGroup) {
      void engineRef.current?.sendGroupReadReceipt(conversationId, readUpTo);
    } else {
      void engineRef.current?.sendReadReceipt(conversationId, readUpTo);
    }
  }, []);

  // Gap 2 + gap 13 — thread viewing, driven by the selected
  // thread: opening a thread sends VIEWING (once, plus the
  // sender's 20 s heartbeat while it stays open); leaving it —
  // switching conversations, deselecting, resync / forget —
  // sends STOP and a leave-time read receipt when the thread
  // holds an incoming message the open / live-incoming receipts
  // never covered. Opening Settings with a thread selected is a
  // detour, not a leave: VIEWING stops (the thread is no longer
  // visible) but no leave receipt goes out, and returning to the
  // chat re-opens the VIEWING. Notes open without the SMS
  // machinery (like `selectConversation`), so they neither view
  // nor receipt. The previous id is tracked in a ref because the
  // effect only sees the new selection.
  const prevSelectedIdRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevSelectedIdRef.current;
    prevSelectedIdRef.current = selectedId;
    const viewing =
      view === "chat" && selectedId !== null && !isNoteRowId(selectedId);
    if (prev !== null && prev !== selectedId) {
      presenceSenderRef.current?.stop();
      maybeSendLeaveReadReceipt(prev);
    }
    if (viewing && selectedId !== null) {
      presenceSenderRef.current?.open(selectedId);
    } else if (prev === selectedId && selectedId !== null) {
      // Same thread, but no longer visible (Settings opened, or a
      // note took the pane): STOP without a leave receipt.
      presenceSenderRef.current?.stop();
    }
  }, [selectedId, view, maybeSendLeaveReadReceipt]);

  /**
   * Round 70 — report composer typing to the hub (typing SEND):
   * ThreadView's draft effect calls this on every draft change
   * with whether the draft holds text; the `TypingSender` owns
   * the debounce (START once, 4s heartbeat, STOP on idle /
   * send / clear / conversation-switch). Stable identity, so
   * ThreadView's effect doesn't re-run on App renders. The
   * sender is null only before its mount effect runs — ThreadView
   * can't type before that (its mount effect fires with an empty
   * draft, a no-op STOP).
   */
  const reportComposerTyping = useCallback(
    (conversationId: string, hasText: boolean) => {
      typingSenderRef.current?.input(conversationId, hasText);
    },
    [],
  );

  const selectCategory = (next: MessageCategory | null) => {
    setCategory(next);
    // The two selections are mutually exclusive: picking a built-in
    // clears the custom tab, like the phone's list.
    setSelectedCustomCategoryId(null);
    // Picking a category returns to the conversation list.
    setListView("conversations");
  };

  /**
   * Round 67 item 14 — pick a custom tab (the twin of
   * [selectCategory]): picking a custom tab clears the built-in
   * selection, and tapping the selected tab again clears back to
   * All (the Sidebar calls with null for that tap).
   */
  const selectCustomCategory = (next: string | null) => {
    setSelectedCustomCategoryId(next);
    setCategory(null);
    setListView("conversations");
  };

  const markAllRead = () => {
    // Back up every unread count for a revert, then clear optimistically
    // and tell the phone (Slice 3 write-back).
    for (const c of conversations) {
      if (c.unread > 0) readBackupRef.current.set(c.id, c.unread);
    }
    setConversations((prev) => prev.map((c) => ({ ...c, unread: 0 })));
    setMessagesById((prev) => {
      const next: Record<string, Message[]> = {};
      for (const [id, list] of Object.entries(prev)) {
        next[id] = list.map((m) => ({ ...m, read: true }));
      }
      return next;
    });
    if (isTauri()) {
      void engineRef.current?.markAllRead();
      for (const c of conversations) {
        void markConversationRead(c.id).catch(() => {});
      }
    }
  };

  /**
   * Send a text message (Slice 3): the engine builds the optimistic
   * row, sends the frame, and reconciles on the ack / live push. The
   * body goes as typed — the phone appends the signature itself, so
   * the desktop must NOT (the old mock did, and keeping that in the
   * real send would double it). Outside the desktop app there is no
   * phone, so the preview keeps the old mock send, signature included
   * — the preview of what the phone does for a real send.
   *
   * This is the immediate send. `sendMessage` (below) is the entry
   * point the composer calls: it holds a text-only send for the
   * delayed-sending delay first, and calls this when the hold ends.
   */
  const sendMessageNow = (
    conversationId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
    attachment?: Message["attachment"],
  ) => {
    // Round 48 — the optimistic row carries the conversation's
    // encrypted flag, so a message sent in an encrypted thread
    // renders blue with its lock at once instead of flashing green
    // until the phone's echo reconciles it.
    const encryptedThread =
      conversations.find((c) => c.id === conversationId)?.encrypted ===
      true;
    if (!isTauri()) {
      const now = Date.now();
      // Mirror mobile (SendSmsUseCase): a non-blank signature is
      // appended to every outgoing TEXT message after a "--" separator
      // line. Media sends carry no signature, so a message with an
      // attachment keeps its body as typed — a GIF-only send stays
      // caption-free.
      const sig = signature.trim();
      const finalBody =
        attachment === undefined && sig.length > 0
          ? `${body}\n--\n${sig}`
          : body;
      const message: Message = {
        id: `local-${now}`,
        conversationId,
        body: finalBody,
        isOutgoing: true,
        timestamp: now,
        status: "sent",
        ...(encryptedThread ? { encrypted: true } : {}),
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(attachment !== undefined ? { attachment } : {}),
      };
      setMessagesById((prev) => ({
        ...prev,
        [conversationId]: [...(prev[conversationId] ?? []), message],
      }));
      // An attachment-only message has no text for the list preview —
      // the kind label stands in (like mobile's attachment labels).
      const preview =
        finalBody.trim().length > 0
          ? finalBody
          : attachment?.kind === "sticker"
            ? "Sticker"
            : attachment?.kind === "gif"
              ? "GIF"
              : finalBody;
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, lastMessage: preview, lastMessageAt: now }
            : c,
        ),
      );
      return;
    }
    void engineRef.current?.send(
      conversationId,
      body,
      replyToMessageId,
      replyTo,
      encryptedThread,
    );
  };

  /**
   * Round 62, item 10 — the composer's send entry point: a text-only
   * send waits out the delayed-sending delay (Settings → Sending)
   * so it can be cancelled from the thread before it goes. The hold
   * is persisted in SQLite before it shows, so a restart mid-delay
   * never loses the message — on launch, past-due holds fire through
   * the ticker below and future holds resume their countdown. A send
   * with an attachment goes at once (its bytes can't wait in the
   * same row), and a blank body never holds (there is nothing to
   * cancel — the composer blocks it anyway). A held reply keeps its
   * quoted message id; the quote snapshot itself is not persisted,
   * so the fired message shows its quote once the real row lands.
   */
  const sendMessage = (
    conversationId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
    attachment?: Message["attachment"],
  ) => {
    if (
      attachment === undefined &&
      delayedSendSeconds > 0 &&
      body.trim().length > 0
    ) {
      const pending = makePendingDelayedSend(
        conversationId,
        body,
        delayedSendSeconds,
        Date.now(),
        replyToMessageId,
      );
      setDelayedSends((prev) => [...prev, pending]);
      if (isTauri()) void saveDelayedSendToDb(pending).catch(() => {});
      return;
    }
    sendMessageNow(conversationId, body, replyToMessageId, replyTo, attachment);
  };

  // Round 62, item 10 — the held-send clock: a 1s tick while any
  // hold is pending, driving the thread's countdown + the fire
  // ticker below. No holds, no timer.
  useEffect(() => {
    if (delayedSends.length === 0) return;
    const timer = window.setInterval(
      () => setDelayedNowMs(Date.now()),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [delayedSends.length]);

  // Round 62, item 10 — fire the held sends whose time has come.
  // Only while sending is possible (connected + the hub is the
  // default SMS app); while offline the holds wait — the clock
  // above retries every second, so nothing is lost and nothing
  // fails silently into the void.
  useEffect(() => {
    if (delayedSends.length === 0) return;
    const due = dueDelayedSends(delayedSends, delayedNowMs);
    if (due.length === 0) return;
    if (sendDisabledReason !== null) return;
    for (const send of due) {
      setDelayedSends((prev) => prev.filter((s) => s.id !== send.id));
      if (isTauri()) void deleteDelayedSendFromDb(send.id).catch(() => {});
      sendMessageNow(send.conversationId, send.body, send.replyToMessageId);
    }
  }, [delayedSends, delayedNowMs, sendDisabledReason]);

  /**
   * Cancel a held delayed send: drop it from the thread bar and
   * the SQLite queue — the message never goes. A send that already
   * fired is gone from the list, so cancelling it is a no-op.
   */
  const cancelDelayedSend = (id: string) => {
    setDelayedSends((prev) => prev.filter((s) => s.id !== id));
    if (isTauri()) void deleteDelayedSendFromDb(id).catch(() => {});
  };

  /**
   * Send a message with media (Slice 4): the engine prepares, uploads,
   * and sends. A refusal (budget) comes back as `{ok: false}` and the
   * composer shows it; anything later fails the optimistic row.
   * Outside the desktop app there is no phone, so the preview keeps a
   * mock media send — the first staged item rides along as the message
   * attachment, like the old mock send.
   */
  const sendMediaMessage = async (
    conversationId: string,
    body: string,
    staged: StagedItem[],
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    // Round 48 — the optimistic row carries the conversation's
    // encrypted flag (see `sendMessage`): media sent in an
    // encrypted thread renders blue at once.
    const encryptedThread =
      conversations.find((c) => c.id === conversationId)?.encrypted ===
      true;
    if (!isTauri()) {
      const attachment = staged
        .map(stagedAttachment)
        .find((a) => a !== undefined);
      const now = Date.now();
      const message: Message = {
        id: `local-${now}`,
        conversationId,
        body,
        isOutgoing: true,
        timestamp: now,
        status: "sent",
        ...(encryptedThread ? { encrypted: true } : {}),
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(attachment !== undefined ? { attachment } : {}),
      };
      setMessagesById((prev) => ({
        ...prev,
        [conversationId]: [...(prev[conversationId] ?? []), message],
      }));
      // An attachment-only message has no text for the list preview —
      // the kind label stands in (like mobile's attachment labels).
      const preview =
        body.trim().length > 0
          ? body
          : attachment?.kind === "sticker"
            ? "Sticker"
            : attachment?.kind === "gif"
              ? "GIF"
              : attachment?.kind === "photo"
                ? "Photo"
                : attachment?.kind === "file"
                  ? "File"
                  : body;
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, lastMessage: preview, lastMessageAt: now }
            : c,
        ),
      );
      return { ok: true };
    }
    const engine = engineRef.current;
    if (!engine) {
      return { ok: false, message: "Couldn't reach your phone." };
    }
    return engine.sendMedia(
      conversationId,
      body,
      staged,
      replyToMessageId,
      replyTo,
      encryptedThread,
    );
  };
  // Keep the engine-callback mirror current (see its declaration
  // above the engine mount effect).
  sendMediaMessageRef.current = sendMediaMessage;

  /**
   * A cached attachment as a staged item for the send path: the bytes
   * read back into a `File`, staged as a photo (images recompress to
   * the MMS budget at send time, like a photo attached from disk) or
   * a file (videos go as-is — over the cap the send refuses with the
   * phone's words, like the composer). Null when the file can't be
   * read (deleted out from under the cache).
   */
  const stagedFileForForward = async (
    attachment: SyncAttachment,
  ): Promise<StagedItem | null> => {
    if (attachment.localPath === null) return null;
    // Round 60 — a note attachment's cached file holds the
    // AES-256-GCM envelope, not the media: forwarding the raw file
    // would send ciphertext as an MMS attachment (which is why the
    // lightbox hid Forward for notes in round 36). Decrypt to the
    // temp plaintext file first and stage THOSE bytes, then wipe
    // the temp file — the plaintext window is transient by design,
    // like the system-viewer open.
    let plainPath: string | null = null;
    try {
      let bytes: Uint8Array;
      if (attachment.isNote) {
        plainPath = await decryptNoteFileToTemp(attachment.localPath);
        bytes = await readCachedFile(plainPath);
      } else {
        bytes = await readCachedFile(attachment.localPath);
      }
      const file = new File(
        [bytes as BlobPart],
        attachment.fileName ?? `relay-${attachment.id}`,
        { type: attachment.mimeType },
      );
      return attachment.mimeType.startsWith("image/")
        ? { kind: "photo", file }
        : { kind: "file", file };
    } catch {
      return null;
    } finally {
      if (plainPath !== null) {
        void deleteAttachmentFile(plainPath);
      }
    }
  };

  /**
   * Forward a cached file from the lightbox: send it to the target
   * conversation via the Slice 4 send-attachment path (no caption —
   * the file is the message). An address target first looks for an
   * existing 1:1 (no duplicate threads); without one it creates the
   * 1:1 via `create_conversation` and the send goes out when the
   * phone answers (see the conversation-created callback above —
   * this promise resolves then). A refusal — the MMS cap, the phone
   * unreachable — comes back as `{ok: false}` and the picker shows
   * it. The file must be cached; the lightbox downloads first.
   */
  const forwardAttachment = async (
    target: ForwardTarget,
    attachment: SyncAttachment,
  ): Promise<
    { ok: true; conversationId: string } | { ok: false; message: string }
  > => {
    if (!isTauri()) {
      return { ok: false, message: "Forwarding needs the desktop app." };
    }
    const staged = await stagedFileForForward(attachment);
    if (staged === null) {
      return { ok: false, message: "Couldn't read this file." };
    }
    let conversationId: string | null = null;
    if ("conversationId" in target) {
      conversationId = target.conversationId;
    } else {
      const existing = findDirectConversation(conversations, target.address);
      if (existing) {
        conversationId = existing.id;
      } else {
        const created = await engineRef.current?.createConversation([
          target.address,
        ]);
        if (!created || !created.ok) {
          return {
            ok: false,
            message:
              created && !created.ok && created.message !== "not connected"
                ? created.message
                : "Couldn't reach your phone — the conversation wasn't created.",
          };
        }
        // The frame left — the answer arrives via the callbacks.
        return new Promise((resolve) => {
          pendingForwardRef.current = { staged, resolve };
        });
      }
    }
    const result = await sendMediaMessage(conversationId, "", [staged]);
    return result.ok
      ? { ok: true, conversationId }
      : { ok: false, message: result.message };
  };

  // Save-as (Fix 10, shared): one hook instance for the detail pane's
  // tiles/rows AND the lightbox's Download button.
  const {
    requestSave,
    requestSaveMany,
    pendingSaveId,
    saveFailedId,
  } = useAttachmentSave({
    messages: selectedMessages,
    failedAttachments: failedAttachmentSet,
    onRequestAttachment: requestAttachment,
    onRetryAttachment: retryAttachment,
  });

  // The lightbox's items: the open conversation's images + videos,
  // minus stickers and GIFs (the same exclusion as the Photos tab).
  // The open item is pinned in the list, so a sticker classification
  // landing mid-view can't vanish the lightbox under it.
  const lightboxList = useMemo(
    () =>
      lightboxItems(selectedMessages, {
        stickerIds: stickerIdSet,
        pinId: lightboxAttachmentId,
      }),
    [selectedMessages, stickerIdSet, lightboxAttachmentId],
  );
  const lightboxIndex = lightboxList.findIndex(
    (item) => item.attachment.id === lightboxAttachmentId,
  );

  /**
   * Retry a failed send with the same client key (the phone's dedup
   * re-dispatches instead of double-sending). The row flips back to
   * `sending` at once; the engine re-marks it failed if the invoke
   * itself fails.
   */
  const retrySend = (messageId: string) => {
    setMessagesById((prev) => {
      const next: Record<string, Message[]> = {};
      for (const [id, list] of Object.entries(prev)) {
        next[id] = list.map((m) =>
          m.id === messageId
            ? { ...m, status: "sending", sendError: undefined }
            : m,
        );
      }
      return next;
    });
    void engineRef.current?.retrySend(messageId);
  };

  /**
   * Forwarding is a send to another conversation (same path as the
   * composer, no reply quote). Attachments only ride along in the
   * preview mock — the linked app has no media send path yet, and the
   * thread blocks forwarding a media message there.
   */
  const forwardMessage = (
    conversationId: string,
    body: string,
    attachment?: Message["attachment"],
  ) => {
    sendMessage(conversationId, body, undefined, undefined, attachment);
  };

  // Tapping the same emoji again removes the reaction — but only
  // the user's own (round 54): a tap on someone else's same emoji
  // is a no-op and the picker stays open, so the user can pick a
  // different emoji instead. In the linked app the toggle writes
  // through to the phone (a reaction is one SMS, exactly as
  // reacting on the phone); the previous reaction is backed up so
  // a refusal can revert it. Returns whether the tap applied.
  const reactToMessage = (
    conversationId: string,
    messageId: string,
    emoji: string,
  ): boolean => {
    const current = (messagesById[conversationId] ?? []).find(
      (m) => m.id === messageId,
    );
    if (!current) return false;
    const { reaction, changed } = toggleReaction(
      current.reaction,
      emoji,
      current.reactionIsOwn === true,
    );
    if (!changed) return false;
    // The hub is the source of truth: the phone's `setReaction`
    // choke point stores the new reaction as the user's own. The
    // optimistic set mirrors that — own, authorless.
    reactionBackupRef.current.set(messageId, {
      reaction: current.reaction,
      reactionBy: current.reactionBy,
      reactionIsOwn: current.reactionIsOwn,
    });
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: (prev[conversationId] ?? []).map((m) =>
        m.id === messageId
          ? {
              ...m,
              reaction,
              reactionBy: undefined,
              reactionIsOwn: reaction === undefined ? undefined : true,
            }
          : m,
      ),
    }));
    if (isTauri()) {
      void engineRef.current?.setReaction(
        conversationId,
        messageId,
        reaction ?? null,
      );
    }
    return true;
  };

  /**
   * Edit one of the user's own encrypted text messages (the bubble
   * menu, E2E only — the menu gates eligibility, the hub validates
   * again). Optimistic like a note edit: the bubble + preview show
   * the new text at once, backed up for a revert. An invoke failure
   * reverts here and returns the error so the composer keeps the
   * edit open; a later hub refusal reverts via `onActionReverted`.
   */
  const editMessage = async (
    conversationId: string,
    messageId: string,
    body: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    if (!isTauri()) {
      return { ok: false, message: "Editing a message needs the desktop app." };
    }
    const thread = messagesById[conversationId] ?? [];
    const current = thread.find((m) => m.id === messageId);
    if (current === undefined) {
      return { ok: false, message: "That message is gone." };
    }
    if (!messageEditBackupRef.current.has(messageId)) {
      messageEditBackupRef.current.set(messageId, current);
    }
    const trimmed = body.trim();
    const optimistic: Message = {
      ...current,
      body: trimmed,
      edited: true,
      editedAt: Date.now(),
      editRevision: (current.editRevision ?? 0) + 1,
    };
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: (prev[conversationId] ?? []).map((m) =>
        m.id === messageId ? optimistic : m,
      ),
    }));
    refreshConversationPreview(
      conversationId,
      thread.map((m) => (m.id === messageId ? optimistic : m)),
      { timestamp: current.timestamp, previousBody: current.body },
    );
    const result = await engineRef.current?.editMessage(current, trimmed);
    if (!result || !result.ok) {
      const backup = messageEditBackupRef.current.get(messageId);
      messageEditBackupRef.current.delete(messageId);
      if (backup !== undefined) {
        setMessagesById((prev) => ({
          ...prev,
          [conversationId]: (prev[conversationId] ?? []).map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  body: backup.body,
                  edited: backup.edited,
                  editedAt: backup.editedAt,
                  editRevision: backup.editRevision,
                  e2eMessageId: backup.e2eMessageId,
                }
              : m,
          ),
        }));
        refreshConversationPreview(
          conversationId,
          thread,
          { timestamp: backup.timestamp, previousBody: "" },
        );
      }
      return {
        ok: false,
        message:
          result && !result.ok && result.message !== "not connected"
            ? result.message
            : "Couldn't reach your phone — the edit wasn't saved.",
      };
    }
    return { ok: true };
  };

  /**
   * Delete one message. A note entry deletes through the note
   * path. An unsent (`local-`) row is dropped locally and its
   * pending send with it — if the send lands anyway the engine
   * deletes it for me on the hub instead of resurrecting it. A
   * synced message deletes through the hub: `me` removes it from
   * the user's own devices, `everyone` also for the peer (own
   * encrypted text only). Optimistic, backed up for a revert; an
   * invoke failure restores here and returns the error (the
   * delete dialog stays open), a hub refusal reverts via
   * `onActionReverted`.
   */
  const deleteMessage = async (
    conversationId: string,
    messageId: string,
    scope: DeleteMessageScope = "me",
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    if (isNoteRowId(conversationId)) {
      deleteNoteMessage(conversationId, messageId);
      return { ok: true };
    }
    const thread = messagesById[conversationId] ?? [];
    const current = thread.find((m) => m.id === messageId);
    if (current === undefined) return { ok: true };
    if (messageId.startsWith("local-")) {
      setMessagesById((prev) => ({
        ...prev,
        [conversationId]: (prev[conversationId] ?? []).filter(
          (m) => m.id !== messageId,
        ),
      }));
      clearDeletedMessageState(conversationId, messageId, []);
      refreshConversationPreview(
        conversationId,
        thread.filter((m) => m.id !== messageId),
        { timestamp: current.timestamp, previousBody: current.body },
      );
      engineRef.current?.dropPendingSend(messageId);
      return { ok: true };
    }
    if (!isTauri()) {
      return {
        ok: false,
        message: "Deleting a message needs the desktop app.",
      };
    }
    if (!messageDeleteBackupRef.current.has(messageId)) {
      const pinned = pinnedByConversation[conversationId];
      messageDeleteBackupRef.current.set(messageId, {
        message: current,
        ...(pinned?.messageId === messageId ? { pinned } : {}),
      });
    }
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: (prev[conversationId] ?? []).filter(
        (m) => m.id !== messageId,
      ),
    }));
    clearDeletedMessageState(
      conversationId,
      messageId,
      (current.syncAttachments ?? []).map((a) => a.id),
    );
    refreshConversationPreview(
      conversationId,
      thread.filter((m) => m.id !== messageId),
      { timestamp: current.timestamp, previousBody: current.body },
    );
    const result = await engineRef.current?.deleteMessage(current, scope);
    if (!result || !result.ok) {
      const backup = messageDeleteBackupRef.current.get(messageId);
      messageDeleteBackupRef.current.delete(messageId);
      if (backup !== undefined) {
        setMessagesById((prev) => {
          const list = prev[conversationId] ?? [];
          return {
            ...prev,
            [conversationId]: list.some((m) => m.id === messageId)
              ? list
              : [...list, backup.message].sort(
                  (a, b) => a.timestamp - b.timestamp,
                ),
          };
        });
        if (backup.pinned !== undefined) {
          const pinned = backup.pinned;
          setPinnedByConversation((prev) =>
            prev[conversationId] === undefined
              ? { ...prev, [conversationId]: pinned }
              : prev,
          );
        }
        refreshConversationPreview(conversationId, thread, {
          timestamp: current.timestamp,
          previousBody: "",
        });
      }
      return {
        ok: false,
        message:
          result && !result.ok && result.message !== "not connected"
            ? result.message
            : "Couldn't reach your phone — the message wasn't deleted.",
      };
    }
    return { ok: true };
  };

  /** Pin a message in its thread (Slice 3 write-back, second tier). */
  const pinMessage = (conversationId: string, messageId: string) => {
    setPinnedByConversation((prev) => ({
      ...prev,
      [conversationId]: { messageId, pinnedAt: Date.now() },
    }));
    if (isTauri()) {
      void engineRef.current?.setPinnedMessage(conversationId, messageId);
    }
  };

  /** Unpin the conversation's pinned message (Slice 3 write-back). */
  const unpinMessage = (conversationId: string) => {
    setPinnedByConversation((prev) => {
      if (!(conversationId in prev)) return prev;
      const next = { ...prev };
      delete next[conversationId];
      return next;
    });
    if (isTauri()) {
      void engineRef.current?.setPinnedMessage(conversationId, null);
    }
  };

  const deleteConversation = (id: string) => {
    // Round 36: a note deletes through the note path (the phone
    // deletes it too — unlike a conversation, which is local-only).
    if (isNoteRowId(id)) {
      deleteNote(id);
      return;
    }
    setConversations((prev) => prev.filter((c) => c.id !== id));
    setMessagesById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setPinnedIds((prev) => prev.filter((v) => v !== id));
    setMutedIds((prev) => prev.filter((v) => v !== id));
    setArchivedIds((prev) => prev.filter((v) => v !== id));
    setBlockedIds((prev) => prev.filter((v) => v !== id));
    setSelectedId((prev) => (prev === id ? null : prev));
    // Local-only: the phone still has the conversation, so the next
    // sync brings it back. Deleting from the desktop is out of Slice 3
    // (it would delete the phone's messages permanently).
    if (isTauri()) void deleteConversationFromDb(id).catch(() => {});
  };

  /**
   * Toggle a phone-synced flag (pin / archive / mute / block).
   * Optimistic: the list and the cache update at once. Pin, archive,
   * mute, and block write through to the phone (Slice 3); a refusal
   * reverts the toggle via `onActionReverted`, and the live
   * `conversation_updated` confirms it.
   */
  const toggleConversationFlag = (
    ids: string[],
    setIds: React.Dispatch<React.SetStateAction<string[]>>,
    id: string,
    flag: keyof ConversationFlags,
  ) => {
    const next = !ids.includes(id);
    setIds((prev) => toggleInList(prev, id));
    if (isTauri()) {
      const flags: ConversationFlags = {};
      flags[flag] = next;
      void updateConversationFlags(id, flags).catch(() => {});
      const action =
        flag === "pinned"
          ? "set_pin"
          : flag === "archived"
            ? "set_archived"
            : flag === "muted"
              ? "set_muted"
              : "set_blocked";
      void engineRef.current?.setFlag(action, id, next);
    }
  };

  const listActions: ConversationListActions = {
    onTogglePin: (id) =>
      isNoteRowId(id)
        ? toggleNoteFlag(id, "pinned")
        : toggleConversationFlag(pinnedIds, setPinnedIds, id, "pinned"),
    onToggleArchive: (id) => {
      // Archiving the open conversation closes its thread.
      if (id === selectedId && !archivedIds.includes(id)) setSelectedId(null);
      if (isNoteRowId(id)) {
        toggleNoteFlag(id, "archived");
        return;
      }
      // Round 62, item 14 — archiving marks the conversation read
      // at the same time: back the unread count up for a revert,
      // clear it optimistically (row + messages + cache), and tell
      // the phone — the engine's `setFlag` sends the `mark_read`
      // frame alongside `set_archived`, and the phone marks read
      // when it applies the archive, so the read converges on every
      // linked device through the item-2 signal. Unarchiving never
      // touches read state.
      if (!archivedIds.includes(id)) {
        const prevUnread =
          conversations.find((c) => c.id === id)?.unread ?? 0;
        if (prevUnread > 0) {
          readBackupRef.current.set(id, prevUnread);
        }
        setConversations((prev) =>
          prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)),
        );
        setMessagesById((prev) => ({
          ...prev,
          [id]: (prev[id] ?? []).map((m) => ({ ...m, read: true })),
        }));
        if (isTauri()) void markConversationRead(id).catch(() => {});
      }
      toggleConversationFlag(archivedIds, setArchivedIds, id, "archived");
    },
    onToggleMute: (id) => toggleConversationFlag(mutedIds, setMutedIds, id, "muted"),
    onToggleUnread: (id) =>
      setConversations((prev) =>
        prev.map((c) =>
          c.id === id ? { ...c, unread: c.unread > 0 ? 0 : 1 } : c,
        ),
      ),
    onToggleBlock: (id) => toggleConversationFlag(blockedIds, setBlockedIds, id, "blocked"),
    onDelete: deleteConversation,
    onRequestDelete: (id) => setDialog({ kind: "delete-conversation", id }),
  };

  const deleteTarget = dialog?.kind === "delete-conversation"
    ? displayConversations.find((c) => c.id === dialog.id)
    : undefined;

  const scheduleTarget = dialog?.kind === "schedule"
    ? conversations.find((c) => c.id === dialog.conversationId)
    : undefined;

  /**
   * Schedule a message through the hub phone (text only — scheduled
   * media is out of this phase): the engine sends the
   * `schedule_message` frame, and the local entry records it in the
   * Scheduled view (the list switches there so it can be seen
   * landing) until it fires or fails. The entry is created only once
   * the frame is on the wire. Offline, refuse like a send — no
   * queueing. Resolves false when the schedule didn't go through
   * (the composer's draft is kept then). Outside the desktop app
   * there is no phone, so the preview keeps the old local-only entry.
   */
  const scheduleMessage = async (
    conversationId: string,
    body: string,
    sendAt: number,
  ): Promise<boolean> => {
    const target = conversations.find((c) => c.id === conversationId);
    if (!target) return false;
    if (!isTauri()) {
      setScheduled((prev) => [
        ...prev,
        {
          id: `scheduled-${Date.now()}`,
          conversationId,
          title: target.title,
          body,
          sendAt,
        },
      ]);
      setListView("scheduled");
      return true;
    }
    if (sendDisabledReason !== null) {
      setDialog({
        kind: "action-error",
        title: "Couldn't schedule message",
        body:
          sendDisabledReason === "hub-not-default"
            ? HUB_NOT_DEFAULT_SCHEDULE_ERROR
            : "Your phone isn't connected — the message wasn't scheduled.",
      });
      return false;
    }
    const result = await engineRef.current?.scheduleMessage(
      conversationId,
      body,
      sendAt,
    );
    if (!result || !result.ok) {
      setDialog({
        kind: "action-error",
        title: "Couldn't schedule message",
        body:
          result && !result.ok && result.message !== "not connected"
            ? result.message
            : "Couldn't reach your phone — the message wasn't scheduled.",
      });
      return false;
    }
    setScheduled((prev) => [
      ...prev,
      {
        id: `scheduled-${result.key}`,
        conversationId,
        title: target.title,
        body,
        sendAt,
        clientMessageId: result.key,
      },
    ]);
    setListView("scheduled");
    return true;
  };

  /**
   * Create a group (the New Group dialog): the engine sends
   * `create_conversation` to the phone, which answers asynchronously
   * — success opens the group via `onConversationCreated`, a refusal
   * shows in the dialog via `onConversationCreateFailed`. This only
   * reports whether the frame LEFT: offline, the invoke fails and the
   * dialog shows the honest refusal (the raw "not connected" becomes
   * a sentence, like the schedule flow) — the dialog stays open with
   * the picks intact, so the user can retry. The dialog still opens
   * while offline; the refusal is visible on Create, never a hidden
   * button.
   */
  const createGroup = async (
    addresses: string[],
    customName?: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    setCreateGroupError(null);
    if (!isTauri()) {
      return {
        ok: false,
        message: "Creating a group needs the desktop app.",
      };
    }
    const result = await engineRef.current?.createConversation(
      addresses,
      customName,
    );
    if (!result || !result.ok) {
      return {
        ok: false,
        message:
          result && !result.ok && result.message !== "not connected"
            ? result.message
            : "Couldn't reach your phone — the group wasn't created.",
      };
    }
    return { ok: true };
  };

  /**
   * Create a note (the New Note dialog, round 36): the engine sends
   * `create_note` to the phone, which answers asynchronously —
   * success opens the note via `onNoteCreated`, a refusal shows in
   * the dialog via `onNoteCreateFailed`. Like `createGroup`, this
   * only reports whether the frame LEFT.
   */
  const createNote = async (
    title: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    setCreateNoteError(null);
    if (!isTauri()) {
      return {
        ok: false,
        message: "Creating a note needs the desktop app.",
      };
    }
    const result = await engineRef.current?.createNote(title);
    if (!result || !result.ok) {
      return {
        ok: false,
        message:
          result && !result.ok && result.message !== "not connected"
            ? result.message
            : "Couldn't reach your phone — the note wasn't created.",
      };
    }
    return { ok: true };
  };

  /**
   * Save an entry in a note (the note composer, round 36): the
   * engine builds the optimistic row, sends the frame, and
   * reconciles on the ack / live push. The row id arrives as the
   * list-row id (`note:<id>`) — ThreadView passes
   * `conversation.id` — so the prefix is stripped here. Outside
   * the desktop app there is no phone and no note to open, so the
   * preview never reaches this.
   */
  const saveNoteMessage = (
    rowId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: NoteMessage["replyTo"],
  ) => {
    if (!isTauri()) return;
    void engineRef.current?.saveNoteMessage(
      rawNoteId(rowId),
      body,
      replyToMessageId,
      replyTo,
    );
  };

  /**
   * Round 69 — save a note entry WITH staged attachments (the note
   * composer with the attach + / drop / mic): the engine prepares,
   * uploads, and saves, like `sendMediaMessage` for messages. In
   * the browser preview there is no phone and no upload, so the
   * entry is appended locally — a voice-only entry shows the
   * phone's voice label (`🎤 0:04`), like a synced voice entry
   * with its player still loading.
   */
  const saveNoteMedia = async (
    rowId: string,
    body: string,
    staged: StagedItem[],
    replyToMessageId?: string,
    replyTo?: NoteMessage["replyTo"],
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    const noteId = rawNoteId(rowId);
    if (!isTauri()) {
      const voice = staged.find((item) => item.kind === "voice");
      const now = Date.now();
      const entry: NoteMessage = {
        id: `local-${now}`,
        noteId,
        body:
          body.trim().length > 0
            ? body.trim()
            : voice !== undefined
              ? voiceLabel(voice.durationMs)
              : "",
        timestamp: now,
        ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
        ...(replyTo !== undefined ? { replyTo } : {}),
      };
      setNoteMessagesById((prev) => ({
        ...prev,
        [noteId]: [...(prev[noteId] ?? []), entry],
      }));
      return { ok: true };
    }
    const engine = engineRef.current;
    if (!engine) {
      return { ok: false, message: "Couldn't reach your phone." };
    }
    return engine.saveNoteMedia(noteId, body, staged, replyToMessageId, replyTo);
  };

  /**
   * Edit one note entry's text (the note composer in edit mode).
   * Optimistic: the bubble shows the new text at once, backed up
   * for a revert. The engine does NOT revert on an invoke failure
   * (it has no optimistic state to restore) — so a `{ok: false}`
   * return reverts here, and the composer keeps the edit open with
   * the phone's message. A later refusal (the frame left, the
   * phone said no) reverts via `onNoteActionReverted`.
   */
  const editNoteMessage = async (
    rowId: string,
    messageId: string,
    body: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    const noteId = rawNoteId(rowId);
    if (!isTauri()) {
      return { ok: false, message: "Editing a note needs the desktop app." };
    }
    const current = (noteMessagesById[noteId] ?? []).find(
      (m) => m.id === messageId,
    );
    if (current === undefined) {
      return { ok: false, message: "That entry is gone." };
    }
    if (!noteEditBackupRef.current.has(messageId)) {
      noteEditBackupRef.current.set(messageId, current.body);
    }
    setNoteMessagesById((prev) => ({
      ...prev,
      [noteId]: (prev[noteId] ?? []).map((m) =>
        m.id === messageId ? { ...m, body: body.trim() } : m,
      ),
    }));
    const result = await engineRef.current?.editNoteMessage(
      noteId,
      messageId,
      body,
    );
    if (!result || !result.ok) {
      const backup = noteEditBackupRef.current.get(messageId);
      noteEditBackupRef.current.delete(messageId);
      if (backup !== undefined) {
        setNoteMessagesById((prev) => ({
          ...prev,
          [noteId]: (prev[noteId] ?? []).map((m) =>
            m.id === messageId ? { ...m, body: backup } : m,
          ),
        }));
      }
      return {
        ok: false,
        message:
          result && !result.ok && result.message !== "not connected"
            ? result.message
            : "Couldn't reach your phone — the edit wasn't saved.",
      };
    }
    return { ok: true };
  };

  /**
   * Rename a note (the detail pane's inline editor). Optimistic:
   * the title changes at once (list + cache), backed up for a
   * revert. The engine fires `onNoteActionReverted` on an invoke
   * failure and on a phone refusal, so this only reports whether
   * the frame LEFT — the pane shows the message and keeps the
   * editor open when it didn't.
   */
  const renameNote = async (
    rowId: string,
    title: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    const noteId = rawNoteId(rowId);
    if (!isTauri()) {
      return { ok: false, message: "Renaming a note needs the desktop app." };
    }
    const current = notes.find((n) => n.id === noteId);
    if (current === undefined) {
      return { ok: false, message: "That note is gone." };
    }
    if (!noteTitleBackupRef.current.has(noteId)) {
      noteTitleBackupRef.current.set(noteId, current.title);
    }
    const name = title.trim();
    setNotes((prev) =>
      prev.map((n) => (n.id === noteId ? { ...n, title: name } : n)),
    );
    void updateNoteFields(noteId, { title: name }).catch(() => {});
    const result = await engineRef.current?.renameNote(noteId, title);
    if (!result || !result.ok) {
      return {
        ok: false,
        message:
          result && !result.ok && result.message !== "not connected"
            ? result.message
            : "Couldn't reach your phone — the note wasn't renamed.",
      };
    }
    return { ok: true };
  };

  /**
   * Delete one note entry (the bubble menu). An unsent (`local-`)
   * row is dropped locally and its pending save is dropped with
   * it — no frame, the phone never had it. A saved entry is
   * removed optimistically (backed up for a revert) and the frame
   * goes to the phone; the engine fires `onNoteActionReverted` on
   * an invoke failure and on a phone refusal.
   */
  const deleteNoteMessage = (rowId: string, messageId: string) => {
    const noteId = rawNoteId(rowId);
    if (messageId.startsWith("local-")) {
      setNoteMessagesById((prev) => ({
        ...prev,
        [noteId]: (prev[noteId] ?? []).filter((m) => m.id !== messageId),
      }));
      engineRef.current?.dropPendingNoteSave(messageId);
      return;
    }
    const current = (noteMessagesById[noteId] ?? []).find(
      (m) => m.id === messageId,
    );
    if (current === undefined) return;
    if (!noteMessageBackupRef.current.has(messageId)) {
      noteMessageBackupRef.current.set(messageId, {
        noteId,
        message: current,
      });
    }
    setNoteMessagesById((prev) => ({
      ...prev,
      [noteId]: (prev[noteId] ?? []).filter((m) => m.id !== messageId),
    }));
    if (isTauri()) {
      void engineRef.current?.deleteNoteMessage(noteId, messageId);
    }
  };

  /**
   * Delete a note (the delete dialog, round 36). Unlike a
   * conversation delete — which is local-only — this deletes on
   * the phone too: the frame goes to the phone, and the phone's
   * `note_deleted` push confirms it. Optimistic: the note and its
   * thread leave the state at once, backed up for a revert (the
   * engine fires `onNoteActionReverted` on an invoke failure and
   * on a phone refusal). No optimistic cache write — a full
   * refresh landing between the tap and the push resurrects the
   * note until the push arrives (a seconds-long flicker, the same
   * class as the flag flicker).
   */
  const deleteNote = (rowId: string) => {
    const noteId = rawNoteId(rowId);
    const current = notes.find((n) => n.id === noteId);
    if (current === undefined) return;
    if (!noteBackupRef.current.has(noteId)) {
      noteBackupRef.current.set(noteId, {
        note: current,
        messages: noteMessagesById[noteId] ?? [],
      });
    }
    setNotes((prev) => prev.filter((n) => n.id !== noteId));
    setNoteMessagesById((prev) => {
      if (!(noteId in prev)) return prev;
      const next = { ...prev };
      delete next[noteId];
      return next;
    });
    setPinnedIds((prev) => prev.filter((v) => v !== rowId));
    setArchivedIds((prev) => prev.filter((v) => v !== rowId));
    setSelectedId((prev) => (prev === rowId ? null : prev));
    if (isTauri()) {
      void engineRef.current?.deleteNote(noteId);
    }
  };

  /**
   * Toggle a note's pin / archive (the list menu, round 36):
   * optimistic like the conversation flags — the row, the flag
   * lists and the cache update at once, and the toggle writes
   * through to the phone; a refusal reverts via
   * `onNoteActionReverted`, and the live `note_updated` confirms
   * it.
   */
  const toggleNoteFlag = (
    rowId: string,
    flag: "pinned" | "archived",
  ) => {
    const noteId = rawNoteId(rowId);
    const current = notes.find((n) => n.id === noteId);
    if (current === undefined) return;
    const next = !current[flag];
    if (!noteFlagBackupRef.current.has(noteId)) {
      noteFlagBackupRef.current.set(noteId, {
        pinned: current.pinned,
        archived: current.archived,
      });
    }
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId
          ? flag === "pinned"
            ? { ...n, pinned: next }
            : { ...n, archived: next }
          : n,
      ),
    );
    const setIds = flag === "pinned" ? setPinnedIds : setArchivedIds;
    setIds((prev) =>
      next
        ? prev.includes(rowId)
          ? prev
          : [...prev, rowId]
        : prev.filter((v) => v !== rowId),
    );
    if (isTauri()) {
      const patch: NoteFieldPatch =
        flag === "pinned" ? { pinned: next } : { archived: next };
      void updateNoteFields(noteId, patch).catch(() => {});
      void engineRef.current?.setNoteFlag(
        flag === "pinned" ? "set_note_pin" : "set_note_archived",
        noteId,
        next,
      );
    }
  };

  /**
   * Open a 1:1 from the New Message dialog: an existing one opens at
   * once (no wire call, no duplicate — the same lookup the forward
   * picker uses); otherwise the engine sends `create_conversation`
   * with the single address and the phone answers asynchronously —
   * success opens it via `onConversationCreated`, a refusal (or the
   * 20 s timeout) shows in the dialog via
   * `onConversationCreateFailed`. The phone's findOrCreate semantics
   * cover the race (a 1:1 created on the phone meanwhile just
   * opens). Like `createGroup`, this only reports whether the frame
   * LEFT when there is no existing conversation. The existing check
   * runs first so the browser preview (mock data, no engine) can
   * still open a thread.
   */
  const openDirectMessage = async (
    address: string,
  ): Promise<
    | { ok: true; opened: boolean }
    | { ok: false; message: string }
  > => {
    setCreateMessageError(null);
    const existing = findDirectConversation(conversations, address);
    if (existing) {
      // The dialog closes with its exit animation (the open, not a
      // tap, is what closes it).
      closeDialogWithExit();
      selectConversation(existing.id);
      return { ok: true, opened: true };
    }
    if (!isTauri()) {
      return {
        ok: false,
        message: "Starting a conversation needs the desktop app.",
      };
    }
    const result = await engineRef.current?.createConversation([address]);
    if (!result || !result.ok) {
      return {
        ok: false,
        message:
          result && !result.ok && result.message !== "not connected"
            ? result.message
            : "Couldn't reach your phone — the conversation wasn't created.",
      };
    }
    return { ok: true, opened: false };
  };

  /**
   * Start an outgoing call for a contact picked in the call picker:
   * the existing 1:1 (if any) rides along so the popup's message
   * button can open it at once; otherwise the button creates it
   * when tapped. An unnamed pick (a typed number) shows the
   * formatted number as its name. The dial itself goes through the
   * engine (Wi-Fi first, HFP fallback); with no engine (browser
   * preview) the popup just opens with no dial.
   */
  const startCallToContact = (address: string, displayName: string) => {
    // A live call that's hidden (dismissed) comes back instead of
    // dialing a second call — there is no call waiting, and
    // `dialCall` would no-op anyway while a call is live.
    if (
      call.dismissed &&
      (call.state === "incoming" ||
        call.state === "outgoing" ||
        call.state === "active")
    ) {
      showCall();
      return;
    }
    const existing = findDirectConversation(conversations, address);
    const party: CallParty = {
      conversationId: existing?.id ?? null,
      displayName:
        displayName !== ""
          ? displayName
          : formatPhoneNumberForDisplay(address),
      phoneNumber: address,
      avatar: avatarFor(address),
    };
    const engine = engineRef.current;
    if (engine) void engine.dialCall(party);
    else startOutgoingCall(party);
  };

  /**
   * The call popup's message button: open the party's thread, or
   * create a fresh 1:1 when there is none (the same create path as
   * the New Message dialog — the phone's findOrCreate semantics
   * mean no duplicate). A failed create shows here, since the
   * dialog that would normally carry the refusal isn't open. The
   * call popup stays up — the call goes on while messaging.
   */
  const openCallThread = (party: CallParty) => {
    if (party.conversationId !== null) {
      selectConversation(party.conversationId);
      return;
    }
    void openDirectMessage(party.phoneNumber).then((result) => {
      if (!result.ok) {
        setDialog({
          kind: "action-error",
          title: "Couldn't open conversation",
          body: result.message,
        });
      }
    });
  };

  /**
   * Cancel a scheduled message: the engine sends `cancel_scheduled`
   * to the phone, and the entry disappears only when the
   * `schedule_cancelled` ack arrives. Offline, refuse like a send —
   * no queueing, and the entry stays: the schedule lives on the
   * phone, so dropping the record would leave a message that fires
   * with no way to cancel it. A failed cancel (invoke or
   * `message_failed`) shows an error and also keeps the entry. The
   * hub-not-default rule does NOT apply here — cancelling sends
   * nothing, so only the connection is checked. Legacy entries
   * without a client key (local-only, from before phone scheduling,
   * or the browser preview) have no phone record and still delete
   * locally. Round 71, item 19 — a phone-originated entry (a phone
   * row id, no client key) cancels through the phone by its row id
   * (`cancel_scheduled_by_id`), with the same ack / error rules.
   */
  const cancelScheduled = async (id: string) => {
    const entry = scheduled.find((s) => s.id === id);
    if (!entry) return;
    if (!entry.clientMessageId) {
      if (entry.messageId) {
        // Phone-originated: the schedule lives on the phone, so
        // cancelling deletes nothing locally — the entry clears when
        // the `schedule_cancelled` ack arrives (via
        // `onPhoneScheduleCancelled`).
        if (!isConnected) {
          setDialog({
            kind: "action-error",
            title: "Couldn't cancel scheduled message",
            body: "Your phone isn't connected — the message is still scheduled.",
          });
          return;
        }
        const result =
          await engineRef.current?.cancelScheduleById(entry.messageId);
        if (!result || !result.ok) {
          setDialog({
            kind: "action-error",
            title: "Couldn't cancel scheduled message",
            body:
              result && !result.ok && result.message !== "not connected"
                ? `${result.message} The message is still scheduled.`
                : "Couldn't reach your phone — the message is still scheduled.",
          });
        }
        return;
      }
      setScheduled((prev) => prev.filter((s) => s.id !== id));
      return;
    }
    if (!isConnected) {
      setDialog({
        kind: "action-error",
        title: "Couldn't cancel scheduled message",
        body: "Your phone isn't connected — the message is still scheduled.",
      });
      return;
    }
    const result =
      await engineRef.current?.cancelSchedule(entry.clientMessageId);
    if (!result || !result.ok) {
      setDialog({
        kind: "action-error",
        title: "Couldn't cancel scheduled message",
        body:
          result && !result.ok && result.message !== "not connected"
            ? `${result.message} The message is still scheduled.`
            : "Couldn't reach your phone — the message is still scheduled.",
      });
    }
    // On success the entry clears when the `schedule_cancelled` ack
    // arrives (via `onScheduleCancelled`).
  };

  return (
    <div
      className={`app${amoled ? " amoled" : ""}`}
      data-theme={dark ? "dark" : "light"}
      data-text-scale={textScale}
      data-density={density}
      style={
        accent !== null
          ? (deriveAccentVars(accent) as React.CSSProperties)
          : undefined
      }
    >
      <div className={`sidebar-wrap${sidebarCollapsed ? " collapsed" : ""}`}>
        <Sidebar
          tabs={tabs}
          selectedCategory={category}
          onSelectCategory={selectCategory}
          selectedCustomCategoryId={selectedCustomCategoryId}
          onSelectCustomCategory={selectCustomCategory}
          showCategories={showCategories}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
          listView={listView}
          onMarkAllRead={markAllRead}
          onNewMessage={() => setDialog({ kind: "new-message" })}
          onNewGroup={() => setDialog({ kind: "new-group" })}
          onNewNote={() => setDialog({ kind: "new-note" })}
          onStartCall={() => setDialog({ kind: "call-picker" })}
          onOpenScheduled={() => setListView("scheduled")}
          onOpenArchived={() => setListView("archived")}
          onOpenVault={() => setListView("vault")}
          scheduledCount={scheduled.length}
          archivedCount={
            archivedIds.filter(
              (id) =>
                !notes.some((n) => n.inVault && noteRowId(n.id) === id),
            ).length
          }
          vaultCount={notes.filter((n) => n.inVault).length}
          onOpenSettings={() => openSettings(null)}
        />
      </div>

      <div className="left-pane">
        <ConversationList
          conversations={listView === "scheduled" ? [] : sortedConversations}
          sort={sort}
          onSortChange={setSort}
          listView={listView}
          selectedId={selectedId}
          query={query}
          onQueryChange={setQuery}
          category={effectiveCategory}
          categoryById={categoryById}
          customCategoryId={effectiveCustomCategoryId}
          effectiveCategoryKeysById={effectiveCategoryKeysById}
          pinnedIds={pinnedIds}
          mutedIds={mutedIds}
          blockedIds={blockedIds}
          showAvatars={showAvatars}
          previewLines={previewLines}
          onSelect={selectConversation}
          onCloseView={() => setListView("conversations")}
          actions={listActions}
          scheduled={scheduled}
          onCancelScheduled={cancelScheduled}
          showDefaultSmsWarning={
            connection.state === "connected" && syncUi.isDefaultSms === false
          }
          showConnectionLost={showConnectionLost}
          onOpenConnectionSettings={() => openSettings("linked-devices")}
          avatarFor={avatarFor}
          onRequestAvatar={requestAvatar}
          resolveContactName={resolveContactName}
          typingByConversation={typingByConversation}
        />
      </div>

      {view === "settings" ? (
        <SettingsView
          theme={theme}
          onThemeChange={setTheme}
          accent={accent}
          onAccentChange={setAccent}
          amoled={amoled}
          onAmoledChange={setAmoled}
          textScale={textScale}
          onTextScaleChange={setTextScale}
          density={density}
          onDensityChange={setDensity}
          showAvatars={showAvatars}
          onShowAvatarsChange={(value) =>
            changeDisplaySetting("show_avatars", value)
          }
          useAddressBookPhotos={useAddressBookPhotos}
          onUseAddressBookPhotosChange={(value) =>
            changeDisplaySetting("use_address_book_photos", value)
          }
          showCategories={showCategories}
          onShowCategoriesChange={(value) =>
            changeDisplaySetting("show_categories", value)
          }
          previewLines={previewLines}
          onPreviewLinesChange={(value) =>
            changeDisplaySetting("preview_lines", value)
          }
          ownProfile={ownProfile}
          onOwnProfileChange={changeOwnProfile}
          signature={signature}
          onSignatureChange={setSignature}
          delayedSendSeconds={delayedSendSeconds}
          onDelayedSendSecondsChange={setDelayedSendSeconds}
          voiceCompatMode={voiceCompatMode}
          onVoiceCompatModeChange={setVoiceCompatMode}
          voiceLimitLength={voiceLimitLength}
          onVoiceLimitLengthChange={setVoiceLimitLength}
          notificationsEnabled={notificationsEnabled}
          onNotificationsEnabledChange={setNotificationsEnabled}
          previewMode={previewMode}
          onPreviewModeChange={setPreviewMode}
          mapsProvider={mapsProvider}
          onMapsProviderChange={changeMapsProvider}
          mutedCategories={mutedCategories}
          onToggleMutedCategory={toggleMutedCategory}
          encryptionSettings={encryptionSettings}
          onToggleEncryptionSetting={toggleEncryptionSetting}
          connection={connection}
          onConnectionChange={setConnection}
          autoConnectSuppressed={autoConnectSuppressed}
          onUserDisconnect={() => setAutoConnectSuppressed(true)}
          contactsAvailable={syncUi.contactsAvailable}
          contactsError={syncUi.contactsError}
          onRetryContacts={retryContacts}
          onResync={handleResync}
          onForget={handleForget}
          onBackupRestored={handleBackupRestored}
          onBack={() => setView("chat")}
          initialSection={settingsSection}
        />
      ) : (
        <>
          {/* Per-chat accent: the override's variables cascade into
              the thread only (own bubbles etc.) — the list and
              detail pane keep the app accent. Mirrors how .app
              applies deriveAccentVars(accent) above; the wrapper is
              layout-neutral (.thread-accent-wrap replicates
              .thread-pane's flex-item role) and always rendered, so
              picking a color never remounts ThreadView. */}
          <div
            className="thread-accent-wrap"
            style={
              selectedChatColor !== null
                ? (deriveAccentVars(selectedChatColor) as React.CSSProperties)
                : undefined
            }
          >
          <ThreadView
            conversation={selected}
            messages={selectedMessages}
            conversations={conversations.filter((c) => !archivedSet.has(c.id))}
            showAvatars={showAvatars}
            dark={dark}
            chatGradient={selectedChatGradient}
            chatBackground={selectedChatBackground}
            chatBackgroundBrightness={selectedChatBrightness}
            onRenameConversation={async (id, name) => {
              // Round 71, group UI — the header rename sends the
              // frame; the phone's `conversation_updated` echo
              // carries the new name back. A refusal reports via
              // `onActionReverted` (App shows the error dialog).
              const result =
                await engineRef.current?.renameConversation(id, name);
              return result ?? { ok: false, message: "Couldn't reach your phone." };
            }}
            isConnected={isConnected}
            connectionState={connection.state}
            connectionError={connection.error}
            hasLinkedPhone={hasLinkedPhone}
            autoConnectSuppressed={autoConnectSuppressed}
            onSend={sendMessage}
            onSendMedia={sendMediaMessage}
            delayedSends={delayedSends}
            delayedNowMs={delayedNowMs}
            onCancelDelayedSend={cancelDelayedSend}
            onSaveNoteMessage={saveNoteMessage}
            onSaveNoteMedia={saveNoteMedia}
            onEditNoteMessage={editNoteMessage}
            onEditMessage={editMessage}
            attachmentProgress={attachmentProgress}
            failedAttachments={failedAttachmentSet}
            emptyAttachments={emptyAttachmentSet}
            onRequestAttachment={requestAttachment}
            onRetryAttachment={retryAttachment}
            onSaveAttachment={requestSave}
            onSaveAttachmentsMany={requestSaveMany}
            onReact={reactToMessage}
            onDeleteMessage={deleteMessage}
            onForward={forwardMessage}
            onScheduleMessage={scheduleMessage}
            // Round 71, item 21 — this thread's pending schedules
            // render inline as 50%-opacity bubbles (both origins:
            // desktop-created and phone-originated via the item-19
            // snapshot). Cancel routes by origin in `cancelScheduled`.
            scheduledMessages={scheduled.filter(
              (s) => selected !== null && s.conversationId === selected.id,
            )}
            onCancelScheduled={cancelScheduled}
            onOpenConversation={selectConversation}
            onOpenLightbox={openLightbox}
            onReportSticker={onReportSticker}
            stickerIds={stickerIdSet}
            detailOpen={detailOpen}
            onToggleDetail={() => setDetailOpen((v) => !v)}
            // Round 69, item 3(c) — the header name tap OPENS details.
            onOpenDetail={() => setDetailOpen(true)}
            onOpenSettings={() => openSettings(null)}
            sendDisabledReason={sendDisabledReason}
            retryableIds={retryableIdSet}
            onRetrySend={retrySend}
            pinnedByConversation={pinnedByConversation}
            onPinMessage={pinMessage}
            onUnpinMessage={unpinMessage}
            e2eNotices={selectedE2eNotices}
            avatarFor={avatarFor}
            onRequestAvatar={requestAvatar}
            resolveContactName={resolveContactName}
            typingByConversation={typingByConversation}
            // Round 70 — typing SEND: ThreadView's draft effect
            // reports composer activity here; the TypingSender
            // debounces it into `send_typing` frames.
            onComposerTyping={reportComposerTyping}
            // Round 69, item 3(b) — the live presence snapshot for
            // the open thread's header ("Active now" / "Last seen …").
            presenceByConversation={presenceByConversation}
            // Round 72, item 3 — the live group-presence snapshot
            // for the open group's header (per member).
            groupPresenceByConversation={groupPresenceByConversation}
            onCall={(party) => {
              // A live call that's hidden (dismissed) comes back
              // instead of dialing — the phone icon is how a
              // dismissed popup is re-shown (Bluetooth connected
              // mid-call still reaches the hangup button that way).
              if (
                call.dismissed &&
                (call.state === "incoming" ||
                  call.state === "outgoing" ||
                  call.state === "active")
              ) {
                showCall();
                return;
              }
              const engine = engineRef.current;
              if (engine) void engine.dialCall(party);
              else startOutgoingCall(party);
            }}
            liveCallDismissed={
              call.dismissed &&
              (call.state === "incoming" ||
                call.state === "outgoing" ||
                call.state === "active")
            }
            mapsProvider={mapsProvider}
          />
          </div>
          <div className={`detail-wrap${detailOpen && selected ? "" : " closed"}`}>
            <DetailPane
              conversation={selected}
              blocked={selected ? blockedIds.includes(selected.id) : false}
              muted={selected ? mutedIds.includes(selected.id) : false}
              onToggleMute={() =>
                selected &&
                toggleConversationFlag(mutedIds, setMutedIds, selected.id, "muted")
              }
              appAccent={accent}
              dark={dark}
              onChatColorChange={() => setChatColorVersion((v) => v + 1)}
              onChatColorPick={(id, color) => {
                // Round 62 — the popup already applied the pick
                // locally; write it through to the phone. The
                // phone's `conversation_updated` echo confirms it
                // (and carries it to the other linked devices); a
                // refusal reverts it via `onActionReverted`.
                void engineRef.current?.setChatColor(id, color);
              }}
              onChatBackgroundChange={() =>
                setChatBackgroundVersion((v) => v + 1)
              }
              onChatBackgroundPick={(id, pick) => {
                // Round 72 — background sync: the popup already
                // applied the pick locally; send it to the hub. The
                // hub's `set_chat_background` echo confirms it (and
                // carries it to the other linked devices). A pick
                // made while offline stays local-only until
                // re-picked (no revert, no error — see the engine).
                void engineRef.current?.setChatBackground(id, pick);
              }}
              showAvatars={showAvatars}
              scheduleDisabled={sendDisabledReason !== null}
              isOpen={detailOpen}
              avatarFor={avatarFor}
              onRequestAvatar={requestAvatar}
              resolveContactName={resolveContactName}
              onSetContactPhoto={handleSetContactPhoto}
              contactPhotoError={contactPhotoErrorForSelected}
              messages={selectedMessages}
              isConnected={isConnected}
              attachmentProgress={attachmentProgress}
              failedAttachments={failedAttachmentSet}
              onRequestAttachment={requestAttachment}
              onRetryAttachment={retryAttachment}
              onOpenLightbox={openLightbox}
              stickerIds={stickerIdSet}
              onReportSticker={onReportSticker}
              onSave={requestSave}
              savePendingId={pendingSaveId}
              saveFailedId={saveFailedId}
              onSchedule={() =>
                selected &&
                setDialog({ kind: "schedule", conversationId: selected.id })
              }
              onExportPdf={startExportPdf}
              onToggleBlock={() =>
                selected &&
                toggleConversationFlag(blockedIds, setBlockedIds, selected.id, "blocked")
              }
              onDelete={() =>
                selected && setDialog({ kind: "delete-conversation", id: selected.id })
              }
              onRenameNote={renameNote}
              e2ePeer={selectedE2ePeer}
              e2ePeers={e2ePeers}
              onOpenSafetyNumber={
                selected !== null && !selected.isNote
                  ? (address?: string) => {
                      // Gap 6 — a group member row passes its own
                      // (peer-map) address; 1:1 passes none and the
                      // resolved peer address is used. Without a
                      // target there is nothing to open.
                      const target = address ?? selectedE2eAddress;
                      if (target === undefined) return;
                      setDialog({
                        kind: "safety-number",
                        address: target,
                      });
                    }
                  : undefined
              }
              onRetryEncryption={
                selectedContactAddress !== undefined
                  ? (method) => retryE2eProbe(selectedContactAddress, method)
                  : undefined
              }
              e2eProbeResultKey={e2eProbeResultKey}
            />
          </div>
        </>
      )}

      {/* The media lightbox: images/videos open in the app (thread +
          detail-pane tiles both open it). A stale id (the attachment
          vanished while open) renders nothing — the id clears when
          the user closes or navigates. */}
      {lightboxAttachmentId !== null && lightboxIndex !== -1 && (
        <MediaLightbox
          items={lightboxList}
          index={lightboxIndex}
          onNavigate={(next) => {
            const item = lightboxList[next];
            if (item) setLightboxAttachmentId(item.attachment.id);
          }}
          onClose={() => setLightboxAttachmentId(null)}
          onDownload={requestSave}
          downloadPendingId={pendingSaveId}
          downloadFailedId={saveFailedId}
          conversations={conversations.filter((c) => !archivedSet.has(c.id))}
          currentConversationId={selectedId ?? ""}
          contacts={engineRef.current?.listContacts() ?? []}
          showAvatars={showAvatars}
          avatarFor={avatarFor}
          sendDisabledReason={sendDisabledReason}
          onForwardAttachment={forwardAttachment}
          onOpenConversation={selectConversation}
          isConnected={isConnected}
          attachmentProgress={attachmentProgress}
          failedAttachments={failedAttachmentSet}
          emptyAttachments={emptyAttachmentSet}
          onRequestAttachment={requestAttachment}
          onRetryAttachment={retryAttachment}
          onReportSticker={onReportSticker}
        />
      )}
      {dialog?.kind === "new-group" && (
        <NewGroupDialog
          contacts={engineRef.current?.listContacts() ?? []}
          avatarFor={avatarFor}
          error={createGroupError}
          onCreate={createGroup}
          onClose={() => {
            setDialog(null);
            setCreateGroupError(null);
          }}
          closing={dialogClosing}
        />
      )}
      {dialog?.kind === "new-message" && (
        <NewMessageDialog
          contacts={engineRef.current?.listContacts() ?? []}
          avatarFor={avatarFor}
          error={createMessageError}
          onSelect={openDirectMessage}
          onClose={() => {
            setDialog(null);
            setCreateMessageError(null);
          }}
          closing={dialogClosing}
        />
      )}
      {dialog?.kind === "new-note" && (
        <NewNoteDialog
          error={createNoteError}
          onCreate={createNote}
          onClose={() => {
            setDialog(null);
            setCreateNoteError(null);
          }}
          closing={dialogClosing}
        />
      )}
      {dialog?.kind === "call-picker" && (
        <ContactPicker
          contacts={engineRef.current?.listContacts() ?? []}
          avatarFor={avatarFor}
          onPick={startCallToContact}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "schedule" && scheduleTarget && (
        <ScheduleDialog
          conversationTitle={scheduleTarget.title}
          onSchedule={(body, sendAt) =>
            scheduleMessage(scheduleTarget.id, body, sendAt)
          }
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "delete-conversation" && deleteTarget && (
        <Dialog
          title={
            deleteTarget.isNote ? "Delete note?" : "Delete conversation?"
          }
          body={
            deleteTarget.isNote
              ? `Delete the note “${deleteTarget.title}”? It will be deleted on all your devices.`
              : `Delete the conversation with ${deleteTarget.title}? It will be removed from this device.`
          }
          confirmLabel="Delete"
          destructive
          onConfirm={() => deleteConversation(deleteTarget.id)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "action-error" && (
        <Dialog
          title={dialog.title}
          body={dialog.body}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "safety-number" && (
        <SafetyNumberDialog
          contactName={
            resolveContactName(dialog.address) ??
            // Gap 6 — the selected title is the contact's name for
            // a 1:1, but the GROUP's name for a member; a member
            // with no contact falls through to the number below.
            (selected !== null && !selected.isGroup
              ? selected.title
              : undefined) ??
            formatPhoneNumberForDisplay(dialog.address)
          }
          safetyNumber={e2ePeers[dialog.address]?.safetyNumber ?? null}
          verified={e2ePeers[dialog.address]?.verified ?? false}
          onToggleVerified={() =>
            setE2eVerified(
              dialog.address,
              !(e2ePeers[dialog.address]?.verified ?? false),
            )
          }
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "e2e-budget-exhausted" && (
        <Dialog
          title="Encryption check limit reached"
          body={`The retry went through, but the encryption check limit for ${resolveContactName(dialog.address) ?? formatPhoneNumberForDisplay(dialog.address)} is now reached. You can reset it on your phone in Settings → Advanced → “Reset encryption timing”.`}
          onClose={() => setDialog(null)}
        />
      )}
      {shouldShowSyncDialog(syncUi, deltaSyncElapsed) &&
        syncUi.progress && (
          <SyncDialog
            imported={syncUi.progress.imported}
            total={syncUi.progress.total}
          />
        )}
      {syncUi.phase === "error" && syncUi.error && !syncErrorDismissed && (
        <SyncDialog
          imported={0}
          total={0}
          error={syncUi.error}
          onRetry={handleSyncRetry}
          onDismiss={() => setSyncErrorDismissed(true)}
        />
      )}
      {syncUi.phase === "prompting" && (
        <SyncModePrompt
          onChoose={(mode) => void engineRef.current?.chooseMode(mode)}
        />
      )}
      {/* Call popups (calls UI round, live triggers in the
          live-audio round): the small incoming popup and the large
          outgoing/active one. Each portals itself to #overlay-root
          below. `ended` renders no live popup — the store
          auto-resets to idle shortly after — but the leaving popup
          stays mounted for one exit slide (`closingCall`), so a
          call slides up out of view instead of snapping away.
          Mounted at the App root (not inside the chat branch) so a
          call shows even while Settings is open. Both popups read
          the HFP session state: without Bluetooth the incoming
          popup's Accept disables — Decline and the large popup's
          hangup fall back to the sync link — and the large popup's
          mutes disable. The large popup's message button disables
          when the party's thread is already open
          (`isPartyThreadOpen`). A dismissed call (`dismissCall`,
          the large popup's close button, no Bluetooth only) hides
          the popup while the call continues on the phone — the
          live popups render only while `!dismissed`, and the
          dismiss slides out through the same closing path. */}
      {call.state === "incoming" &&
        call.party !== null &&
        !call.dismissed && (
          <IncomingCallPopup
            snapshot={call}
            hfpConnected={hfp.connected}
          />
        )}
      {(call.state === "outgoing" || call.state === "active") &&
        call.party !== null &&
        !call.dismissed && (
          <CallPopup
            snapshot={call}
            hfpConnected={hfp.connected}
            echoCancelled={hfp.aec}
            messageDisabled={
              view === "chat" &&
              isPartyThreadOpen(call.party, selectedId)
            }
            onMessage={openCallThread}
            onDismiss={dismissCall}
          />
        )}
      {closingCall !== null && closingCall.kind === "incoming" && (
        <IncomingCallPopup
          snapshot={closingCall.snapshot}
          hfpConnected={hfp.connected}
          closing
        />
      )}
      {closingCall !== null && closingCall.kind === "active" && (
        <CallPopup
          snapshot={closingCall.snapshot}
          hfpConnected={hfp.connected}
          echoCancelled={hfp.aec}
          messageDisabled={
            view === "chat" &&
            isPartyThreadOpen(closingCall.snapshot.party, selectedId)
          }
          onMessage={openCallThread}
          onDismiss={dismissCall}
          closing
        />
      )}
      {/* Overlay root for portaled popups (the bubble menu). It must
          live INSIDE .app, not on document.body: every theme color
          is a custom property scoped to .app[data-theme], so a popup
          portaled to body loses its background, border and text
          colors entirely. Inside .app it keeps the theme — and as a
          direct child of .app it is still outside the thread pane's
          layer tree, so the scrolling message list can't paint over
          it (the reason for the portal in the first place). */}
      {/* Vault PIN gate: an opaque overlay while the Vault (or an
          open Vault note) is showing and this session has not
          unlocked it. No synced/enabled PIN = no gate. Cancel
          leaves the Vault and closes any open Vault note. */}
      {vaultPinGateActive(vaultPinSettings) &&
        !vaultUnlocked &&
        (listView === "vault" || selected?.inVault === true) &&
        vaultPinSettings?.verifier && (
          <VaultPinGate
            // Keyed by verifier identity: an unchanged verifier
            // (the frame re-sends after every snapshot) keeps the
            // gate's failure count / lockout; a changed verifier
            // remounts it and resets the backoff.
            key={vaultPinVerifierKey(vaultPinSettings.verifier)}
            verifier={vaultPinSettings.verifier}
            onUnlock={() => setVaultUnlocked(true)}
            onCancel={() => {
              setListView("conversations");
              if (selected?.inVault) setSelectedId(null);
            }}
          />
        )}
      <div id="overlay-root" />
      {/* PDF export: the print-only transcript, portaled to the body
          so it sits OUTSIDE .app (a child of .app would vanish with
          it in print — theme.css hides .app in @media print). The
          never-portal-to-body rule is about themed content losing
          .app's custom properties; the transcript uses explicit
          black-on-white print colors, so it needs no theme. */}
      {exportData &&
        createPortal(
          <ExportPrintView
            conversation={exportData.conversation}
            messages={exportData.messages}
            resolveContactName={resolveContactName}
          />,
          document.body,
        )}
    </div>
  );
}

export default App;
