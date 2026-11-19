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
import { NewGroupDialog } from "./components/NewGroupDialog";
import { NewMessageDialog } from "./components/NewMessageDialog";
import { CallPopup, useClosingCallPopup } from "./components/CallPopup";
import { ContactPicker } from "./components/ContactPicker";
import { IncomingCallPopup } from "./components/IncomingCallPopup";
import { ScheduleDialog } from "./components/ScheduleDialog";
import { SyncDialog } from "./components/SyncDialog";
import { SyncModePrompt } from "./components/SyncModePrompt";
import "./components/ChatColors.css";
import { deriveAccentVars, parseAccentColor } from "./lib/accent";
import {
  absolutePathFor,
  base64urlDecode,
  readCachedFile,
} from "./lib/attachments";
import { useAttachmentSave } from "./lib/attachmentSave";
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
import { getChatColor } from "./lib/chatColors";
import { prepareContactPhoto } from "./lib/contactPhoto";
import { DIALOG_EXIT_MS, prefersReducedMotion } from "./lib/dialogExit";
import { isDownloadedSticker, isStickerAttachment } from "./lib/stickers";
import { samePhoneNumber } from "./lib/contacts";
import {
  findDirectConversation,
  isLightboxMimeType,
  lightboxItems,
} from "./lib/lightbox";
import { MOCK_CONVERSATIONS, MOCK_MESSAGES } from "./lib/mockData";
import type { SettingsSectionId } from "./lib/settingsSections";
import { CATEGORY_ORDER, classifyConversation, type MessageCategory } from "./lib/categories";
import {
  deleteConversation as deleteConversationFromDb,
  markConversationRead,
  updateConversationFlags,
  type ConversationFlags,
} from "./lib/db";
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
  shouldShowSyncDialog,
  type SyncUiState,
} from "./lib/sync";
import {
  listenForNotificationClicks,
  notificationAvatarAddress,
  resolveNotificationIcon,
  sendCallNotification,
  sendMessageNotification,
  shouldNotify,
  shouldNotifyCall,
  syncBadgeCount,
  type NotificationIconReason,
} from "./lib/notifications";
import { diag } from "./lib/diag"; // Error log (local-only, see src/lib/diag.ts)
import {
  dismissCall,
  isPartyThreadOpen,
  showCall,
  startOutgoingCall,
  useCallState,
  type CallParty,
} from "./lib/calls";
import { initHfp, useHfpStatus } from "./lib/hfp";
import { formatPhoneNumberForDisplay } from "./lib/phoneFormat";
import { loadJson, loadStringArray, saveJson } from "./lib/prefs";
import type {
  Conversation,
  ListDensityOption,
  ListView,
  Message,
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

type View = "chat" | "settings";

type DialogState =
  | { kind: "new-group" }
  | { kind: "new-message" }
  | { kind: "call-picker" }
  | { kind: "schedule"; conversationId: string }
  | { kind: "delete-conversation"; id: string }
  | { kind: "action-error"; title: string; body: string };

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
const SIGNATURE_STORAGE_KEY = "relay.signature";
const NOTIFICATIONS_STORAGE_KEY = "relay.notifications";
const PREVIEW_MODE_STORAGE_KEY = "relay.previewMode";
const MUTED_CATEGORIES_STORAGE_KEY = "relay.mutedCategories";
const SELECTED_CATEGORY_STORAGE_KEY = "relay.selectedCategory";
const SCHEDULED_STORAGE_KEY = "relay.scheduled";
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

/** Titles for the action-error dialog, per write-back action. */
const ACTION_ERROR_TITLES: Record<string, string> = {
  set_pin: "Couldn't change the pin",
  set_archived: "Couldn't change the archive",
  set_muted: "Couldn't change the mute",
  set_blocked: "Couldn't change the block",
  set_reaction: "Couldn't send the reaction",
  set_pinned_message: "Couldn't pin this message",
};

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
    return parseAccentColor(stored);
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
  // Nothing selected on load — the middle column shows the branded empty
  // state until the user picks a conversation.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<MessageCategory | null>(loadSelectedCategory);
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
  const [signature, setSignature] = useState<string>(() =>
    loadJson<string>(SIGNATURE_STORAGE_KEY, ""),
  );
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(() =>
    loadJson<boolean>(NOTIFICATIONS_STORAGE_KEY, true),
  );
  const [previewMode, setPreviewMode] = useState<PreviewModeOption>(loadPreviewMode);
  const [mutedCategories, setMutedCategories] = useState<MessageCategory[]>(
    loadMutedCategories,
  );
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
  // popup is display-only and the large popup's mutes disable.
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
    if (kind !== "new-group" && kind !== "new-message") {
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
  const reactionBackupRef = useRef<Map<string, string | undefined>>(
    new Map(),
  );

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
  // directory. The value is never read.
  const [, setContactsVersion] = useState(0);
  const [syncErrorDismissed, setSyncErrorDismissed] = useState(false);
  // True once a delta (reconnect) sync has run past
  // `DELTA_SYNC_DIALOG_DELAY_MS` — the "lasts more than a moment"
  // half of the dialog rule in `shouldShowSyncDialog`. A first sync
  // shows at once and never waits on this; a delta with announced
  // work (`total > 0`) shows at once too.
  const [deltaSyncElapsed, setDeltaSyncElapsed] = useState(false);
  const engineRef = useRef<SyncEngine | null>(null);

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
        // reflect them).
        setPinnedIds(list.filter((c) => c.pinned).map((c) => c.id));
        setMutedIds(list.filter((c) => c.muted).map((c) => c.id));
        setArchivedIds(list.filter((c) => c.archived).map((c) => c.id));
        setBlockedIds(list.filter((c) => c.blocked).map((c) => c.id));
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
        // requested (no list row asked for it), so no icon can
        // resolve for THIS call — ask now, fire-and-forget, so the
        // next call from them can show it. Never blocks the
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
          // Windows ignore the `icon` field). A missing photo, or
          // any failure resolving the path, just means no icon —
          // the popup itself always shows.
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
          sendCallNotification(
            party,
            conversation ? conversation.id : null,
            icon,
          );
        })();
      },
      onMessageNew: (message) => {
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
          // doesn't know about yet.
          const merged =
            existing.reaction && !message.reaction
              ? { ...message, reaction: existing.reaction }
              : message;
          return {
            ...prev,
            [message.conversationId]: thread.map((m) =>
              m.id === message.id ? merged : m,
            ),
          };
        });
        // An incoming message in the open thread is read at once —
        // the user is looking at it.
        if (
          !message.isOutgoing &&
          message.conversationId === selectedIdRef.current
        ) {
          void engineRef.current?.markRead(message.conversationId);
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
            // yet (its `conversation_updated` hasn't landed) has no
            // title, mute state, or category to decide on — skip it.
            const conversation = conversationsRef.current.find(
              (c) => c.id === message.conversationId,
            );
            if (!conversation) return;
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
              })
            ) {
              return;
            }
            // Notification avatars: the popup shows the sender's photo
            // when one is cached — the contact's photo in a 1:1, the
            // sender's in a group (see `notificationAvatarAddress`).
            // Only Linux renders it; macOS and Windows ignore the
            // `icon` field. A missing photo, or any failure resolving
            // the path, just means no icon — the popup itself always
            // shows.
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
      onMessageUpdated: (conversationId, messageId, patch) =>
        setMessagesById((prev) => ({
          ...prev,
          [conversationId]: (prev[conversationId] ?? []).map((m) =>
            m.id === messageId ? { ...m, ...patch } : m,
          ),
        })),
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
              m.id === messageId ? { ...m, reaction: prevReaction } : m,
            ),
          }));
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
  // the incoming-call popup is already on screen there.
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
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
    return () => {
      cancelled = true;
      unlisten?.();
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
      void engineRef.current?.markRead(selectedIdRef.current);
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
    saveJson(SIGNATURE_STORAGE_KEY, signature);
  }, [signature]);
  useEffect(() => {
    saveJson(NOTIFICATIONS_STORAGE_KEY, notificationsEnabled);
  }, [notificationsEnabled]);
  useEffect(() => {
    saveJson(PREVIEW_MODE_STORAGE_KEY, previewMode);
  }, [previewMode]);
  useEffect(() => {
    saveJson(MUTED_CATEGORIES_STORAGE_KEY, mutedCategories);
  }, [mutedCategories]);
  useEffect(() => {
    saveJson(SCHEDULED_STORAGE_KEY, scheduled);
  }, [scheduled]);

  const dark = theme === "dark" || (theme === "system" && systemDark);

  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);

  // Category per conversation, from its latest message (like the mobile app).
  const categoryById = useMemo(() => {
    const map = new Map<string, MessageCategory>();
    for (const conversation of conversations) {
      map.set(conversation.id, classifyConversation(conversation));
    }
    return map;
  }, [conversations]);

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
  const tabs = useMemo<CategoryTabData[]>(() => {
    const unreadByCategory = new Map<MessageCategory, number>();
    for (const conversation of conversations) {
      if (archivedSet.has(conversation.id)) continue;
      const cat = categoryById.get(conversation.id);
      if (cat) {
        unreadByCategory.set(cat, (unreadByCategory.get(cat) ?? 0) + conversation.unread);
      }
    }
    const list: CategoryTabData[] = [{ category: null, unread: allUnread }];
    for (const cat of CATEGORY_ORDER) {
      if (unreadByCategory.has(cat)) {
        list.push({ category: cat, unread: unreadByCategory.get(cat) ?? 0 });
      }
    }
    return list;
  }, [conversations, categoryById, archivedSet, allUnread]);

  const sortedConversations = useMemo(() => {
    const visible =
      listView === "archived"
        ? conversations.filter((c) => archivedSet.has(c.id))
        : conversations.filter((c) => !archivedSet.has(c.id));
    const byTime = (a: Conversation, b: Conversation) => b.lastMessageAt - a.lastMessageAt;
    if (sort === "unread") {
      return [...visible].sort((a, b) => {
        const aUnread = a.unread > 0 ? 0 : 1;
        const bUnread = b.unread > 0 ? 0 : 1;
        return aUnread - bUnread || byTime(a, b);
      });
    }
    return [...visible].sort(byTime);
  }, [conversations, listView, archivedSet, sort]);

  const selected = conversations.find((c) => c.id === selectedId) ?? null;
  const selectedMessages = selectedId ? (messagesById[selectedId] ?? []) : [];
  // The selected conversation's per-chat accent override (null = no
  // override = the app accent). Read fresh every render — the detail
  // pane bumps `chatColorVersion` after a pick, so a change lands on
  // the next render with no other state to keep in sync.
  const selectedChatColor =
    selected !== null ? getChatColor(selected.id) : null;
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
    (attachmentId: string, messageId: string) => {
      void engineRef.current?.requestAttachment(attachmentId, messageId);
    },
    [],
  );
  const retryAttachment = useCallback((attachmentId: string) => {
    engineRef.current?.retryAttachment(attachmentId);
  }, []);

  // Slice 5: stable wrappers for the engine's contact resolvers (the
  // directory lives in the engine; these read it live on each render
  // — the `contactsVersion` bump above is what re-renders the app
  // when it changes, so the callbacks themselves never go stale).
  const resolveContactName = useCallback(
    (address: string) =>
      engineRef.current?.resolveContactName(address) ?? null,
    [],
  );
  const avatarFor = useCallback(
    (address: string) => engineRef.current?.avatarFor(address) ?? null,
    [],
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

  const toggleMutedCategory = (muted: MessageCategory) =>
    setMutedCategories((prev) =>
      prev.includes(muted)
        ? prev.filter((c) => c !== muted)
        : [...prev, muted],
    );

  const selectConversation = (id: string) => {
    setSelectedId(id);
    // TEMP-DIAG: id only, never the title or any message text.
    diag("info", `conversation selected ${id}`);
    setView("chat");
    // Opening a thread marks it read on the phone (Slice 3 write-back),
    // once the unread count is backed up for a revert. The local clear
    // below is optimistic; the phone confirms via `conversation_updated`.
    const prevUnread =
      conversations.find((c) => c.id === id)?.unread ?? 0;
    if (prevUnread > 0) {
      readBackupRef.current.set(id, prevUnread);
      if (isTauri()) void engineRef.current?.markRead(id);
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

  const selectCategory = (next: MessageCategory | null) => {
    setCategory(next);
    // Picking a category returns to the conversation list.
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
   */
  const sendMessage = (
    conversationId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
    attachment?: Message["attachment"],
  ) => {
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
    );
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
    try {
      const bytes = await readCachedFile(attachment.localPath);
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

  // Tapping the same emoji again removes the reaction. In the linked
  // app the toggle writes through to the phone (a reaction is one SMS,
  // exactly as reacting on the phone); the previous reaction is backed
  // up so a refusal can revert it.
  const reactToMessage = (conversationId: string, messageId: string, emoji: string) => {
    const current = (messagesById[conversationId] ?? []).find(
      (m) => m.id === messageId,
    )?.reaction;
    reactionBackupRef.current.set(messageId, current);
    const next = current === emoji ? undefined : emoji;
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: (prev[conversationId] ?? []).map((m) =>
        m.id === messageId ? { ...m, reaction: next } : m,
      ),
    }));
    if (isTauri()) {
      void engineRef.current?.setReaction(
        conversationId,
        messageId,
        next ?? null,
      );
    }
  };

  const deleteMessage = (conversationId: string, messageId: string) => {
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: (prev[conversationId] ?? []).filter((m) => m.id !== messageId),
    }));
    // Deleting the pinned message clears the pin with it (local-only —
    // message deletion doesn't sync in Slice 3).
    setPinnedByConversation((prev) => {
      if (prev[conversationId]?.messageId !== messageId) return prev;
      const next = { ...prev };
      delete next[conversationId];
      return next;
    });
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
    onTogglePin: (id) => toggleConversationFlag(pinnedIds, setPinnedIds, id, "pinned"),
    onToggleArchive: (id) => {
      // Archiving the open conversation closes its thread.
      if (id === selectedId && !archivedIds.includes(id)) setSelectedId(null);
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
    ? conversations.find((c) => c.id === dialog.id)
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
   * locally.
   */
  const cancelScheduled = async (id: string) => {
    const entry = scheduled.find((s) => s.id === id);
    if (!entry) return;
    if (!entry.clientMessageId) {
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
          showCategories={showCategories}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
          listView={listView}
          onMarkAllRead={markAllRead}
          onNewMessage={() => setDialog({ kind: "new-message" })}
          onNewGroup={() => setDialog({ kind: "new-group" })}
          onStartCall={() => setDialog({ kind: "call-picker" })}
          onOpenScheduled={() => setListView("scheduled")}
          onOpenArchived={() => setListView("archived")}
          scheduledCount={scheduled.length}
          archivedCount={archivedIds.length}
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
          onShowAvatarsChange={setShowAvatars}
          showCategories={showCategories}
          onShowCategoriesChange={setShowCategories}
          previewLines={previewLines}
          onPreviewLinesChange={setPreviewLines}
          signature={signature}
          onSignatureChange={setSignature}
          notificationsEnabled={notificationsEnabled}
          onNotificationsEnabledChange={setNotificationsEnabled}
          previewMode={previewMode}
          onPreviewModeChange={setPreviewMode}
          mutedCategories={mutedCategories}
          onToggleMutedCategory={toggleMutedCategory}
          connection={connection}
          onConnectionChange={setConnection}
          autoConnectSuppressed={autoConnectSuppressed}
          onUserDisconnect={() => setAutoConnectSuppressed(true)}
          contactsAvailable={syncUi.contactsAvailable}
          contactsError={syncUi.contactsError}
          onRetryContacts={retryContacts}
          onResync={handleResync}
          onForget={handleForget}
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
            isConnected={isConnected}
            connectionState={connection.state}
            connectionError={connection.error}
            hasLinkedPhone={hasLinkedPhone}
            autoConnectSuppressed={autoConnectSuppressed}
            onSend={sendMessage}
            onSendMedia={sendMediaMessage}
            attachmentProgress={attachmentProgress}
            failedAttachments={failedAttachmentSet}
            emptyAttachments={emptyAttachmentSet}
            onRequestAttachment={requestAttachment}
            onRetryAttachment={retryAttachment}
            onReact={reactToMessage}
            onDeleteMessage={deleteMessage}
            onForward={forwardMessage}
            onScheduleMessage={scheduleMessage}
            onOpenConversation={selectConversation}
            onOpenLightbox={openLightbox}
            onReportSticker={onReportSticker}
            detailOpen={detailOpen}
            onToggleDetail={() => setDetailOpen((v) => !v)}
            onOpenSettings={() => openSettings(null)}
            sendDisabledReason={sendDisabledReason}
            retryableIds={retryableIdSet}
            onRetrySend={retrySend}
            pinnedByConversation={pinnedByConversation}
            onPinMessage={pinMessage}
            onUnpinMessage={unpinMessage}
            avatarFor={avatarFor}
            onRequestAvatar={requestAvatar}
            resolveContactName={resolveContactName}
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
              onChatColorChange={() => setChatColorVersion((v) => v + 1)}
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
          title="Delete conversation?"
          body={`Delete the conversation with ${deleteTarget.title}? It will be removed from this device.`}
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
          popup is display-only and the large popup's mutes and
          hangup disable. The large popup's message button disables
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
