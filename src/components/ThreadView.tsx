import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow, type DragDropEvent } from "@tauri-apps/api/window";
import type {
  AvatarSource,
  Conversation,
  E2eNotice,
  Message,
  MessageAttachment,
  PackStickerRef,
  PinnedEntry,
  ScheduledMessage,
  SendDisabledReason,
  StagedItem,
  SyncAttachment,
} from "../lib/types";
import { formatScheduledFor } from "../lib/scheduleTime";
import { formatTime, startOfDay, threadDateLabel } from "../lib/dateGroups";
import {
  chatBackgroundStyle,
  type ChatBackground,
} from "../lib/chatBackground";
import { chatBackgroundImageUrl } from "../lib/chatBackgroundFiles";
import {
  gradientSliceColors,
  type ChatGradient,
} from "../lib/chatGradients";
import {
  DECRYPT_FAILED_TEXT,
  composerPlaceholderForConversation,
  e2eNoticeName,
  e2eNoticeText,
  showComposerLock,
} from "../lib/e2e";
import {
  computeThreadPrefixes,
  type ThreadPrefixRow,
} from "../lib/threadRows";
import { detectOtpCode } from "../lib/categories";
import {
  dragCarriesFiles,
  insertPastedText,
  splitPastedFiles,
} from "../lib/composerPaste";
import { readClipboardPaste } from "../lib/clipboardPaste";
import { droppedPathsToFiles } from "../lib/fileDrop";
import { isTauri } from "../lib/link";
import { type MapsProvider } from "../lib/smartActions";
import {
  anchorContentTop,
  computeAnchoredScrollTop,
  findAnchorRow,
} from "../lib/scrollAnchor";
import {
  formatNewBelowCount,
  nextNewBelowCount,
  scrollDownArrowLabel,
  shouldShowScrollDownArrow,
} from "../lib/scrollDownArrow";
import {
  delayedSendCountdownLabel,
  type PendingDelayedSend,
} from "../lib/delayedSend";
import { planJumpToMessage } from "../lib/messageJump";
import {
  canEditOrDeleteForEveryone,
  type DeleteMessageScope,
} from "../lib/messageEditDelete";
import { groupRunFlags } from "../lib/groupRuns";
import { computeAttachMenuPosition } from "../lib/attachMenuPosition";
import { isImageGroupLastOfRun, isLastOfRun } from "../lib/messageRuns";
import { noteAttachmentId } from "../lib/attachments";
import { micButtonClassName, voiceLabel } from "../lib/voiceRecorder";
import { VoiceRecorder } from "./VoiceRecorder";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import { reactionByName } from "../lib/reactions";
import { isEmojiOnlyMessage, stickerSvgUrl } from "../lib/twemoji";
import { isStickerAttachment } from "../lib/stickers";
import { loadJson, saveJson } from "../lib/prefs";
import { startOutgoingCall, type CallParty } from "../lib/calls";
import type { KlipyGif } from "../lib/klipy";
import {
  collectWarmPreviewImageUrls,
  getCachedLinkPreview,
  warmPreviewImage,
} from "../lib/linkPreview";
import {
  MMS_CAP_MESSAGE,
  MMS_PAYLOAD_CAP_BYTES,
} from "../lib/mediaPrep";
import {
  EMOJI_GRID_EMOJIS,
  EMOJI_SECTIONS,
  emojiMatchesQuery,
} from "../lib/emojiData";
import { Avatar } from "./Avatar";
import { TypingDots } from "./TypingDots";
import { formatTypingText, resolveTypingNames, type TypingSendersByConversation } from "../lib/typing";
import {
  PRESENCE_ACTIVE_TICK_MS,
  PRESENCE_TICK_MS,
  resolveGroupPresenceStatus,
  resolvePresenceStatus,
  type GroupPresenceByConversation,
  type PresenceByConversation,
} from "../lib/presence";
import { formatReadLabel, isReadOutgoing } from "../lib/readReceipts";
import { BubbleHoverActions } from "./BubbleHoverActions";
import { BubbleText } from "./BubbleText";
import { Dialog } from "./Dialog";
import { ThreadPill } from "./ThreadPill";
import { LinkPreviewCard } from "./LinkPreviewCard";
import { ScheduleDialog } from "./ScheduleDialog";
import { SyncAttachmentView, syncAttachmentLabel } from "./SyncAttachmentView";
import {
  ChunkedStackLayer,
  SignalStickerPackBubble,
  StickerPackBubble,
} from "./StickerPackBubble";
import {
  hideSignalPackLink,
  parseSignalPackMessage,
} from "../lib/stickerPacks";
import { ensureChunkedMediaFile } from "../lib/chunkedMediaFile";
import {
  isReceivingCardExpired,
  stickerPackTransfersByMessageId,
  type StickerPackTransferEntry,
} from "../lib/stickerPackOffer";
import { PickerDrawer, type PickerTab } from "./PickerDrawer";
import { StickerArt } from "./StickerArt";
import { hoverActionsFor } from "../lib/bubbleHover";
import {
  MAX_STACK_LAYERS,
  computeImageGroups,
  imageGroupLabel,
  type ImageGroup,
} from "../lib/imageGroups";
import {
  threadEmptyState,
  type AutoConnectState,
} from "../lib/autoConnect";
import {
  AddCircleIcon,
  ArrowBackIcon,
  ChevronDownIcon,
  CloseCircleIcon,
  CopyIcon,
  DownloadIcon,
  SavedCheckmarkIcon,
  EmojiIcon,
  EncryptedLockIcon,
  GifIcon,
  MicIcon,
  MoreVertIcon,
  NewGroupIcon,
  PhoneIcon,
  RelayLogo,
  ScheduleIcon,
  SearchIcon,
  StickerIcon,
} from "./icons";

interface ThreadViewProps {
  conversation: Conversation | null;
  messages: Message[];
  /** Unarchived conversations, for the Forward picker. */
  conversations: Conversation[];
  /** Settings → Conversations: hide avatars in the thread header and forward picker when off. */
  showAvatars: boolean;
  /** Round 71, item 15 — the current theme (dark = the dimming
   * overlay over an image background is black; light = white). */
  dark?: boolean;
  /** Round 71, item 14 — the thread's effective gradient (the
   * per-chat override wins over the app accent), or null for a
   * solid accent. ThreadView samples it per visible outgoing
   * bubble (see the gradient effect below). */
  chatGradient?: ChatGradient | null;
  /** Round 71, group UI — rename a group (any member can). The
   * header name opens the rename dialog for groups; the phone's
   * `conversation_updated` echo carries the new name back. Absent
   * in the browser preview (no engine to send through). */
  onRenameConversation?: (
    conversationId: string,
    name: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** Round 71, item 15 — the thread's custom background (null =
   * the theme background), and its brightness override (null =
   * the per-theme default). Local-only, per conversation. */
  chatBackground?: ChatBackground | null;
  chatBackgroundBrightness?: number | null;
  /**
   * True only while the phone is connected right now. Passed down to
   * the attachment views (they only request bytes while connected).
   * The empty state does NOT use this — it uses `connectionState` +
   * `hasLinkedPhone` + `autoConnectSuppressed` via
   * `threadEmptyState`, so a linked-but-reconnecting phone shows a
   * spinner instead of the Link prompt.
   */
  isConnected: boolean;
  /**
   * The live connection state — what the empty state decides on
   * (see `threadEmptyState` in `autoConnect.ts`).
   */
  connectionState: AutoConnectState;
  /** The live connection error, when any — a revocation means
   * nothing is trying to connect, so the empty state shows the Link
   * prompt (re-pairing is the only way back). */
  connectionError?: string;
  /**
   * True when a phone was linked before (the cache owner record
   * holds a hub id — App reads `relay.cacheHubId`). Decides whether
   * the empty state shows "Connecting..." or the Link prompt while
   * disconnected: a linked phone is being reached, a never-linked
   * install has nothing to reach.
   */
  hasLinkedPhone: boolean;
  /**
   * True after the user deliberately disconnected this session —
   * the app is disconnected BY CHOICE then, so the empty state
   * shows the Link prompt ("Connecting..." would be a lie).
   */
  autoConnectSuppressed: boolean;
  /**
   * Send a text message. `replyToMessageId` is the quoted message's
   * phone id (for the wire); `replyTo` is the quote snapshot for the
   * optimistic row. `attachment` only rides along in the browser
   * preview — the linked app sends media via `onSendMedia`.
   */
  onSend: (
    conversationId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
    attachment?: MessageAttachment,
  ) => void;
  /**
   * Send a message with media (Slice 4). Returns a refusal (the
   * phone's exact words) when the staged items can't fit the MMS
   * budget — the composer shows it and keeps the staged items. Any
   * later failure (upload, send) fails the optimistic row instead.
   */
  onSendMedia: (
    conversationId: string,
    body: string,
    staged: StagedItem[],
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** Download progress per attachment id (received / total bytes). */
  attachmentProgress: Record<string, { received: number; total: number }>;
  /** Attachment ids whose download failed for good (tap-to-retry). */
  failedAttachments: Set<string>;
  /** Attachment ids a download attempt confirmed empty (no retry). */
  emptyAttachments: Set<string>;
  /** Request one attachment's bytes (the thread's request-on-render). */
  onRequestAttachment: (
    attachmentId: string,
    messageId: string,
    isNote?: boolean,
  ) => void;
  /** Tap-to-retry a failed download. */
  onRetryAttachment: (attachmentId: string, messageId: string) => void;
  /**
   * Save a copy of a synced attachment (App-owned `requestSave` —
   * the same plumbing the detail pane and lightbox use). The thread
   * file rows' download icon calls it. Absent outside the desktop
   * app — the icon then does not render.
   */
  onSaveAttachment?: (
    attachment: SyncAttachment,
  ) => Promise<boolean> | void;
  /**
   * Save every attachment into one chosen folder (the grouped
   * images' save-all button). Resolves how many copies landed.
   */
  onSaveAttachmentsMany?: (
    attachments: SyncAttachment[],
  ) => Promise<number>;
  /**
   * React to a message. Returns whether the tap applied — a tap on
   * someone else's same emoji is a no-op (round 54) and the caller
   * must not record it as a recent or close the picker.
   */
  onReact: (conversationId: string, messageId: string, emoji: string) => boolean;
  /** Open an image/video in the in-app lightbox (App-owned). */
  onOpenLightbox?: (attachmentId: string) => void;
  /** Report a synced attachment as a sticker (App-owned). */
  onReportSticker?: (attachmentId: string) => void;
  /**
   * Attachments classified as stickers after download (App-owned —
   * the same set DetailPane and the lightbox use, so a sticker
   * leaves every place at once). ThreadView needs it so a synced
   * sticker renders like a local one: 240×240, square, no bubble
   * radius — instead of the 350px rounded media treatment.
   */
  stickerIds?: ReadonlySet<string>;
  /**
   * Delete one message. Notes ignore `scope` (an entry delete is
   * always everywhere); a conversation message deletes for `me`
   * (own devices) or `everyone` (own encrypted text only). A
   * refusal resolves `{ok: false}` — the delete dialog stays open
   * with the message.
   */
  onDeleteMessage: (
    conversationId: string,
    messageId: string,
    scope: DeleteMessageScope,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** Forward is a send to another conversation (text only when linked). */
  onForward: (
    conversationId: string,
    body: string,
    attachment?: MessageAttachment,
  ) => void;
  /**
   * Schedule the composer's text (the alarm-clock button when typing).
   * Resolves false when the schedule didn't go through — the draft is
   * kept then, so the user can retry.
   */
  onScheduleMessage: (
    conversationId: string,
    body: string,
    sendAt: number,
  ) => Promise<boolean>;
  /**
   * Round 71, item 21 — this conversation's pending scheduled
   * messages (App-owned, already filtered by conversation). They
   * render inline at the bottom of the thread as 50%-opacity
   * bubbles with a Cancel pill below each — both phone-originated
   * (item-19 snapshot) and desktop-originated. Empty / absent
   * outside the app (the browser preview has no schedules).
   */
  scheduledMessages?: ScheduledMessage[];
  /** Cancel one of `scheduledMessages` by its id (App-owned — routes by origin). */
  onCancelScheduled?: (id: string) => void;
  /**
   * Round 62, item 10 — text messages held before sending
   * (Settings → Sending → Delayed sending), for this thread's bar
   * above the composer: the held rows, the clock their countdowns
   * read, and the cancel tap. All optional — the browser preview
   * has no holds.
   */
  delayedSends?: PendingDelayedSend[];
  delayedNowMs?: number;
  onCancelDelayedSend?: (id: string) => void;
  /** Open a conversation (used after forwarding). */
  onOpenConversation: (conversationId: string) => void;
  detailOpen: boolean;
  onToggleDetail: () => void;
  onOpenSettings: () => void;
  /** Why the composer is disabled, if it is (`null` = ready to send). */
  sendDisabledReason: SendDisabledReason | null;
  /** Ids of messages this session sent — tap a failed one to retry. */
  retryableIds: Set<string>;
  onRetrySend: (messageId: string) => void;
  /** Pinned message per conversation (App-owned; synced from the phone). */
  pinnedByConversation: Record<string, PinnedEntry>;
  onPinMessage: (conversationId: string, messageId: string) => void;
  onUnpinMessage: (conversationId: string) => void;
  /**
   * Resolve a 1:1 address to its cached avatar (Slice 5) — null when
   * there is no contact, no photo, or no downloaded file yet.
   * Absent outside the desktop app (the preview has no directory).
   */
  avatarFor?: (address: string) => AvatarSource | null;
  /** Request one contact photo (the header's request-on-render). */
  onRequestAvatar?: (address: string) => void;
  /**
   * Resolve a participant address to its contact name (Slice 5) —
   * null when the address is not a known contact. The group subtitle
   * resolves at render time, so a rename shows immediately.
   */
  resolveContactName?: (address: string) => string | null;
  /**
   * Round 66 — the engine's live typing snapshot (App-owned):
   * conversation id → sender addresses currently typing there.
   * Absent outside the desktop app (the preview has no sync).
   * The thread reads only its own conversation's senders.
   */
  typingByConversation?: TypingSendersByConversation;
  /**
   * Round 70 — report composer typing to the hub (typing SEND,
   * App-owned): called on every draft change with whether the
   * draft holds text; the App's `TypingSender` debounces it into
   * `send_typing` frames (START once, 4s heartbeat, STOP on
   * idle / send / clear / conversation-switch). Absent outside
   * the desktop app (the preview has no sync).
   */
  onComposerTyping?: (conversationId: string, hasText: boolean) => void;
  /**
   * Round 69, item 3(b) — the engine's live presence snapshot
   * (App-owned): conversation id → epoch-millis of the peer's last
   * VIEWING signal. Absent outside the desktop app (the preview has
   * no sync). The thread reads only its own conversation's entry,
   * 1:1 only — presence is a 1:1 signal, so groups never show it.
   */
  presenceByConversation?: PresenceByConversation;
  /**
   * Round 72, item 3 — the engine's live group-presence snapshot
   * (App-owned): group conversation id → member address →
   * epoch-millis of that member's last VIEWING signal. Absent
   * outside the desktop app (the preview has no sync). The thread
   * reads only its own conversation's members, groups only — the
   * 1:1 status above covers one-to-ones.
   */
  groupPresenceByConversation?: GroupPresenceByConversation;
  /**
   * Round 69, item 3(c) — open the Details column for the open
   * thread (App-owned: `setDetailOpen(true)`). The header name tap
   * OPENS details — it never toggles them closed, so tapping the
   * name while details are already open is a no-op. Absent outside
   * the desktop app, where the tap falls back to `onToggleDetail`.
   */
  onOpenDetail?: () => void;
  /**
   * Start an outgoing call for the open 1:1 (App-owned — the
   * engine's dial path, Wi-Fi first with the HFP fallback). Absent
   * outside the desktop app, where the header button just opens the
   * popup with no dial. When a live call is hidden (dismissed) the
   * App handler brings its popup back instead of dialing — see
   * `liveCallDismissed`.
   */
  onCall?: (party: CallParty) => void;
  /**
   * Round 53: where an address opens (Settings → Maps app) — the
   * smart-action spans and the map card's "Get directions" button
   * both use it. Round 54: the card follows the provider — Apple
   * Maps gets an Open Graph preview of the Apple Maps link, every
   * other provider gets just the button (no free keyless static
   * image exists for any of them).
   */
  mapsProvider: MapsProvider;
  /**
   * A live call is hidden (dismissed with the popup's close
   * button): the header phone icon re-shows its popup instead of
   * dialing, so the button reads "Show call" rather than "Call".
   */
  liveCallDismissed?: boolean;
  /**
   * Round 36, notes: save an entry in the open note (the composer
   * in note mode — `conversation.isNote`). Text only; attachments
   * go through `onSaveNoteMedia` below. Round 71, item 18 — a reply
   * carries the quoted entry's id + snapshot, like `onSend`: the
   * entry saves as a reply and the quote renders at once.
   */
  onSaveNoteMessage?: (
    noteId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
  ) => void;
  /**
   * Round 69, notes: save an entry in the open note WITH staged
   * attachments (photos, files, voice clips) — the note twin of
   * `onSendMedia`. Returns a refusal (the phone's exact words) when
   * the staged items can't fit the budget — the composer shows it
   * and keeps the staged items. Absent outside the desktop app.
   * Round 71, item 18 — a reply carries the quoted entry's id +
   * snapshot, like `onSaveNoteMessage`.
   */
  onSaveNoteMedia?: (
    noteId: string,
    body: string,
    staged: StagedItem[],
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * Round 36, notes: edit one note entry's text. Resolves
   * `{ok: false}` with the phone's message when the edit didn't go
   * through — the composer shows it and keeps the edit open.
   */
  onEditNoteMessage?: (
    noteId: string,
    messageId: string,
    body: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * E2E edit: edit one of the user's own encrypted text messages.
   * Same contract as `onEditNoteMessage` — `{ok: false}` keeps the
   * composer edit open with the message shown. Absent outside the
   * desktop app (the bubble menu then offers no Edit).
   */
  onEditMessage?: (
    conversationId: string,
    messageId: string,
    body: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * Round 42: this conversation's E2E notices (App-owned — the
   * phone's `e2e_notices` set, filtered to the open thread). They
   * render as centered system pills in the thread at their date
   * position, merged into the message flow like mobile. Absent
   * outside the desktop app (the preview has no sync).
   */
  e2eNotices?: E2eNotice[];
}

const RECENT_REACTIONS_KEY = "relay.recentReactions";
/** Mobile's QuickReactionBar defaults, in mobile's order. */
const DEFAULT_RECENTS = ["❤️", "👍", "😂", "😮", "😢", "🙏"];

/**
 * Mobile's quickReactionEmojis: recents first, topped up with the
 * defaults (skipping any already present), capped at 6.
 */
function quickReactionEmojis(recents: string[]): string[] {
  return [...new Set([...recents, ...DEFAULT_RECENTS])].slice(0, 6);
}

/**
 * Thread windowing: a very long thread mounts every message at once
 * without this and blocks the UI thread for minutes in WebKitGTK (the
 * freeze). Only a bounded window renders — the newest messages on
 * open, sliding as the user scrolls — so a long scroll-up never
 * re-mounts the whole thread.
 */
const INITIAL_WINDOW = 60;
const WINDOW_PAGE = 60;
/** The most messages mounted at once (three pages: the visible page
    plus a buffer each side). Past it the trim effect evicts the far
    end — the window slides instead of growing forever. */
const MAX_WINDOW = 180;
/** Scroll-up / scroll-down loads trigger this far from the edge. */
const LOAD_MORE_THRESHOLD_PX = 600;

/** The message attachment for a staged item (the preview mock's send path — the linked app sends via the engine, which builds its own). */
export function stagedAttachment(item: StagedItem): MessageAttachment | undefined {
  if (item.kind === "gif") {
    return {
      kind: "gif",
      url: item.gif.downloadUrl,
      width: item.gif.width,
      height: item.gif.height,
      title: item.gif.title,
    };
  }
  if (item.kind === "sticker") {
    if (item.pack) {
      return {
        kind: "sticker",
        url: "",
        width: 1,
        height: 1,
        title: item.emoji,
        packSticker: { packId: item.pack.packId, file: item.pack.file },
      };
    }
    return {
      kind: "sticker",
      url: stickerSvgUrl(item.emoji),
      width: 1,
      height: 1,
      title: item.emoji,
    };
  }
  if (item.kind === "photo") {
    return {
      kind: "photo",
      url: URL.createObjectURL(item.prepared?.blob ?? item.file),
      width: item.prepared?.width ?? 0,
      height: item.prepared?.height ?? 0,
      title: item.file.name,
    };
  }
  if (item.kind === "voice") {
    return {
      kind: "file",
      url: "",
      width: 0,
      height: 0,
      title: voiceLabel(item.durationMs),
    };
  }
  return {
    kind: "file",
    url: "",
    width: 0,
    height: 0,
    title: item.file.name,
  };
}

/** List/quote label for an attachment-only message ("GIF" / "Sticker" / "Photo" / "File"). */
function attachmentLabel(attachment: MessageAttachment): string {
  switch (attachment.kind) {
    case "sticker":
      return "Sticker";
    case "photo":
      return "Photo";
    case "file":
      return "File";
    default:
      return "GIF";
  }
}

/** A staged photo chip's thumbnail: a Blob URL for the real file, revoked on unmount. */
function PhotoChipThumb({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  if (url === null) return null;
  return <img className="staged-chip-thumb" src={url} alt={file.name} />;
}

/** Text fallback for a message with no body (quote / pinned preview). */
function messageTextFallback(message: Message): string {
  if (message.body) return hideSignalPackLink(message.body);
  if (message.attachment) return attachmentLabel(message.attachment);
  const first = message.syncAttachments?.[0];
  return first ? syncAttachmentLabel(first) : "";
}

/** Display name for a staged chip. */
function stagedLabel(item: StagedItem): string {
  if (item.kind === "file" || item.kind === "photo") return item.file.name;
  if (item.kind === "voice") return voiceLabel(item.durationMs);
  if (item.kind === "gif") return item.gif.title || "GIF";
  return `Sticker ${item.emoji}`;
}

function loadRecents(): string[] {
  const value = loadJson<unknown>(RECENT_REACTIONS_KEY, DEFAULT_RECENTS);
  return Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => typeof v === "string")
    ? (value as string[]).slice(0, 6)
    : DEFAULT_RECENTS;
}

interface PopupAnchor {
  messageId: string;
  /** Viewport x of the bubble edge the popup aligns to. */
  x: number;
  /** Viewport y of the bubble edge the popup sits against. */
  y: number;
  outgoing: boolean;
  /** Picker mode shows the full emoji grid instead of the menu. */
  picker: boolean;
  /**
   * Reactions-only mode shows just the quick-reaction row (the hover
   * strip's emoji button) — no menu items below it. Picker mode
   * (the row's + button) keeps this set, so Back returns to the row.
   */
  reactionsOnly: boolean;
}

interface ReplyTarget {
  messageId: string;
  sender: string;
  body: string;
}

export function ThreadView({
  conversation,
  messages,
  conversations,
  showAvatars,
  dark = false,
  chatGradient = null,
  chatBackground = null,
  chatBackgroundBrightness = null,
  onRenameConversation,
  isConnected,
  connectionState,
  connectionError,
  hasLinkedPhone,
  autoConnectSuppressed,
  onSend,
  onSendMedia,
  delayedSends = [],
  delayedNowMs = 0,
  onCancelDelayedSend,
  attachmentProgress,
  failedAttachments,
  emptyAttachments,
  onRequestAttachment,
  onRetryAttachment,
  onSaveAttachment,
  onSaveAttachmentsMany,
  onReact,
  onOpenLightbox,
  onReportSticker,
  stickerIds = new Set<string>(),
  onDeleteMessage,
  onForward,
  onScheduleMessage,
  scheduledMessages = [],
  onCancelScheduled,
  onOpenConversation,
  detailOpen,
  onToggleDetail,
  onOpenSettings,
  sendDisabledReason,
  retryableIds,
  onRetrySend,
  pinnedByConversation,
  onPinMessage,
  onUnpinMessage,
  avatarFor,
  onRequestAvatar,
  resolveContactName,
  typingByConversation,
  onComposerTyping,
  presenceByConversation,
  groupPresenceByConversation,
  onOpenDetail,
  onCall,
  mapsProvider,
  liveCallDismissed = false,
  onSaveNoteMessage,
  onSaveNoteMedia,
  onEditNoteMessage,
  onEditMessage,
  e2eNotices = [],
}: ThreadViewProps) {
  // Round 36: note mode — the open row is a note, not a conversation.
  // The composer saves entries, the bubble menu offers Edit and
  // Reply instead of Forward/Pin (round 71, item 18 — notes reply
  // like messages; note content still stays in the note, so no
  // Forward), and there is no call button, no schedule button, no
  // attach, no reactions, no retry. Null-safe: this runs before the
  // empty-state return below.
  const isNote = conversation?.isNote === true;
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  // Last-used picker tab, like mobile: the composer button shows this
  // tab's icon (smiley / GIF / sticker). Persisted so it survives reloads.
  const [pickerTab, setPickerTab] = useState<PickerTab>(() => {
    const saved = loadJson<unknown>("relay.pickerTab", "emoji");
    return saved === "gif" || saved === "sticker" ? saved : "emoji";
  });
  useEffect(() => {
    saveJson("relay.pickerTab", pickerTab);
  }, [pickerTab]);
  const [attachOpen, setAttachOpen] = useState(false);
  // Round 73, item 6 — fixed viewport position of the portaled attach
  // menu, measured from the + button's rect when the menu opens (and
  // re-measured on resize while it stays open). Null while closed.
  const [attachMenuPos, setAttachMenuPos] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [staged, setStaged] = useState<StagedItem[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  // The bubble popup, like mobile's tap: quick reactions + menu
  // (bubble click, or the hover strip's 3-dots), the quick-reaction
  // row only (the hover strip's emoji button — `reactionsOnly`), or
  // the full emoji grid in picker mode. The hover strip itself is
  // CSS-only visibility; it lives in BubbleHoverActions.
  const [popup, setPopup] = useState<PopupAnchor | null>(null);
  const [pickerQuery, setPickerQuery] = useState("");
  const [recents, setRecents] = useState<string[]>(loadRecents);
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  // Round 36: the note entry being edited in the composer (note mode
  // only) — the draft holds its text, and send() saves the edit
  // instead of a new entry. The pre-edit draft restores on cancel,
  // so starting an edit never eats a typed-but-unsent entry.
  const [editingMessage, setEditingMessage] = useState<Message | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const preEditDraftRef = useRef<string | null>(null);
  // E2E edit: the staged items + reply target the edit displaced,
  // restored with the draft on save/cancel (an edit is text-only,
  // so they cannot ride along). Notes keep their old behaviour
  // (staged dropped, draft only).
  const preEditStagedRef = useRef<StagedItem[] | null>(null);
  const preEditReplyRef = useRef<ReplyTarget | null>(null);
  const [forwardMessage, setForwardMessage] = useState<Message | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Message | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingUnpin, setPendingUnpin] = useState(false);
  const [copiedOtpId, setCopiedOtpId] = useState<string | null>(null);
  // Image grouping: the groups the user expanded in THIS thread
  // visit (by leader message id). Leaving the thread regroups —
  // the reset effect below clears it on every conversation switch.
  const [expandedImageGroups, setExpandedImageGroups] = useState<
    ReadonlySet<string>
  >(new Set());
  // Set on expand: the exact scrollTop to hold while the stack
  // expands downward, and when the hold expires. Captured at the
  // tap and restored on every commit until expiry — expansion
  // grows downward and the screen must not move, but the expanded
  // images mount/resolve over several commits (placeholders, then
  // display URLs), and a one-commit hold let those later commits'
  // anchoring/pin adjustments push the tapped image out of view.
  // A user scroll during the hold cancels it (scroll listener).
  const expandHoldRef = useRef<{
    scrollTop: number;
    expiresAt: number;
  } | null>(null);
  // The save confirmation toast ("Image saved" / "All 5 images
  // saved") — desktop's first toast; it floats above the composer
  // and clears itself.
  const [saveToast, setSaveToast] = useState<string | null>(null);
  const saveToastTimerRef = useRef<number | null>(null);
  const showSaveToast = useCallback((text: string) => {
    setSaveToast(text);
    if (saveToastTimerRef.current !== null) {
      window.clearTimeout(saveToastTimerRef.current);
    }
    saveToastTimerRef.current = window.setTimeout(
      () => setSaveToast(null),
      2600,
    );
  }, []);
  useEffect(() => {
    setExpandedImageGroups(new Set());
    setSaveToast(null);
  }, [conversation?.id]);
  const otpCopyTimerRef = useRef<number | null>(null);
  // A send refusal (the phone's exact words — the staged items can't
  // fit the MMS budget, or a file couldn't be prepared). Shown above
  // the composer until dismissed, sent, or the conversation switches;
  // the staged items stay put so the user can remove one and retry.
  const [stageError, setStageError] = useState<string | null>(null);
  // The banner shows the pinned message — or, while it animates out,
  // the last pinned one (mobile's `lastPinned` pattern: unpinning clears
  // the pin immediately, so without this the exit animation would have
  // nothing to draw).
  const [shownPinned, setShownPinned] = useState<{
    message: Message;
    pinnedAt: number;
  } | null>(null);
  const [pinExiting, setPinExiting] = useState(false);
  const pinExitTimer = useRef<number | null>(null);
  const pinWasVisible = useRef(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  // Round 71, group UI — the group-rename dialog (opened by
  // clicking the group name in the header). Prefilled with the
  // current custom name, if one is set.
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  // Round 71, item 15 — the resolved display URL for an image
  // background (an `asset://` URL; null for a solid color or no
  // background, or while the URL is still resolving).
  const [backgroundImageUrl, setBackgroundImageUrl] = useState<
    string | null
  >(null);
  useEffect(() => {
    let cancelled = false;
    if (chatBackground?.kind !== "image") {
      setBackgroundImageUrl(null);
      return;
    }
    void chatBackgroundImageUrl(chatBackground.file).then((url) => {
      if (!cancelled) setBackgroundImageUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [chatBackground]);
  // Round 72 — the thread-pane background for the conversation's
  // custom background (undefined = the theme background). It lives
  // on the whole pane, not the message list, so the background
  // image shows behind the header and composer too instead of
  // being cut off at the list's edges (floating composer +
  // gradient scrim feather). The dimming overlay sits over the
  // image but under the bubbles (they are children of the pane,
  // painted above its own background).
  const paneBackgroundStyle = chatBackgroundStyle(
    chatBackground,
    backgroundImageUrl,
    chatBackgroundBrightness,
    dark,
  );
  // Round 71, item 14 — the viewport gradient: the gradient spans
  // the VISIBLE thread, so each outgoing bubble samples it at its
  // own top/bottom edges (topmost visible = top color, bottommost
  // visible = bottom color). Applied as an inline
  // `background-image` per bubble — the stylesheet's `background:
  // var(--brand)` still shows through nowhere (the slice is
  // opaque), and clearing the gradient removes the inline style so
  // the solid accent returns. Big-emoji, sticker and media bubbles
  // carry no bubble color (transparent by CSS) and are skipped — an
  // inline background would wrongly paint them. Incoming bubbles
  // keep their solid grey. Re-applied on scroll (rAF-throttled, one
  // run per frame), on resize, and whenever the messages or the
  // gradient change — so scrolling re-applies it to the newly
  // visible bubbles.
  const applyThreadGradient = useCallback(() => {
    const list = listRef.current;
    if (list === null) return;
    const bubbles = list.querySelectorAll(
      ".message-row.outgoing .bubble:not(.big-emoji):not(.bubble-sticker):not(.bubble-media)",
    );
    if (chatGradient === null) {
      bubbles.forEach((bubble) => {
        (bubble as HTMLElement).style.backgroundImage = "";
      });
      return;
    }
    const rect = list.getBoundingClientRect();
    bubbles.forEach((bubble) => {
      const el = bubble as HTMLElement;
      const bubbleRect = el.getBoundingClientRect();
      const slice = gradientSliceColors(
        chatGradient,
        bubbleRect.top,
        bubbleRect.bottom,
        rect.top,
        rect.height,
      );
      el.style.backgroundImage = `linear-gradient(180deg, ${slice.top}, ${slice.bottom})`;
    });
  }, [chatGradient]);
  useLayoutEffect(() => {
    applyThreadGradient();
    // Round 71, item 21 — the scheduled bubbles match the same
    // selector, so a schedule added/removed must re-slice too.
  }, [applyThreadGradient, messages, scheduledMessages, conversation?.id]);
  useEffect(() => {
    const list = listRef.current;
    if (list === null || chatGradient === null) return;
    let raf = 0;
    const onScrollOrResize = () => {
      if (raf !== 0) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        applyThreadGradient();
      });
    };
    list.addEventListener("scroll", onScrollOrResize, { passive: true });
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      if (raf !== 0) cancelAnimationFrame(raf);
      list.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [applyThreadGradient, chatGradient, conversation?.id]);
  // Whether the user is pinned to the bottom (within ~40px), tracked
  // by the scroll listener below. The anchoring polyfill and the pin
  // effect read it — a scroll gesture away from the bottom clears it
  // immediately, so a user reading older messages is never yanked.
  const pinnedToBottomRef = useRef(true);
  // Round 62, item 10 — the scroll-down arrow: `scrolledUp` mirrors
  // the pin ref as state (the button renders from it), and
  // `newBelowCount` is the badge — incoming messages that landed
  // while scrolled up. Both reset the moment the user is back at
  // the bottom (see the scroll listener + the counting effect).
  const [scrolledUp, setScrolledUp] = useState(false);
  const [newBelowCount, setNewBelowCount] = useState(0);
  // Round 42 — the floating date pill (mobile's StickyDatePill):
  // the label is the date of the topmost visible message's day
  // (shared `threadDateLabel` with the inline separators, so they
  // can never drift). It shows while scrolling and slides up +
  // fades out 1s after scrolling stops (the CSS transition does the
  // animation; the timer only flips `floatingVisible`). The label
  // ref mirrors the state so the scroll handler re-renders only
  // when the label changes, like mobile's derivedStateOf.
  const [floatingLabel, setFloatingLabel] = useState<string | null>(null);
  const [floatingVisible, setFloatingVisible] = useState(false);
  const floatingLabelRef = useRef<string | null>(null);
  const floatingPillTimerRef = useRef<number | null>(null);
  // The pinned banner's measured height — the pill sits 8px below
  // the banner when one shows (the banner's height varies with the
  // preview text, so it is measured, not assumed).
  const bannerRef = useRef<HTMLDivElement>(null);
  const [bannerHeight, setBannerHeight] = useState(0);
  // Round 72 (overlay fix) — the top and bottom overlay bars are
  // absolute, so their heights are measured (not assumed) and fed
  // to the message list as padding; see the measurement effect
  // below the banner measurement. The top bar holds the header
  // (+ search when open); the bottom bar holds the whole composer
  // block (picker, staged, delayed, voice / reply / typing +
  // the composer form), whose height varies with all of those.
  const topBarRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const [topBarHeight, setTopBarHeight] = useState(0);
  const [bottomBarHeight, setBottomBarHeight] = useState(0);
  // Mirror of the search state for the scroll listener (its effect
  // only re-runs on conversation change, so it must not close over
  // stale state) — while searching no separators render, so no pill
  // either.
  const searchActiveRef = useRef(false);
  const hideFloatingPill = () => {
    if (floatingPillTimerRef.current !== null) {
      window.clearTimeout(floatingPillTimerRef.current);
      floatingPillTimerRef.current = null;
    }
    setFloatingVisible(false);
  };
  // Recompute the floating pill from the scroll container + the row
  // positions (the `message-<id>` rows carry `data-timestamp`). Runs
  // on scroll only — never on mount, so opening a thread never
  // shows the pill unprompted. Cheap: one pass over the mounted
  // rows (at most MAX_WINDOW) plus one separator lookup.
  const updateFloatingPill = () => {
    const el = listRef.current;
    if (!el || searchActiveRef.current) {
      hideFloatingPill();
      return;
    }
    // Pinned to the bottom: the user is at the latest messages, and
    // a new message's auto-scroll must not flash the pill — the
    // pill is for reading history, not for the live edge.
    if (pinnedToBottomRef.current) {
      hideFloatingPill();
      return;
    }
    const listRect = el.getBoundingClientRect();
    // The pinned banner (when shown) covers the list's top rows —
    // the "topmost visible" message is the first one below it.
    const bannerBottom =
      bannerRef.current?.getBoundingClientRect().bottom ?? listRect.top;
    const threshold = Math.max(listRect.top, bannerBottom);
    const rows = el.querySelectorAll(".message-row[data-timestamp]");
    let topTimestamp: number | null = null;
    for (const row of rows) {
      if (row.getBoundingClientRect().bottom > threshold + 1) {
        topTimestamp = Number(row.getAttribute("data-timestamp"));
        break;
      }
    }
    if (topTimestamp === null || !Number.isFinite(topTimestamp)) {
      hideFloatingPill();
      return;
    }
    // Hidden while this day's own inline separator is still on
    // screen, so the two never stack.
    const dayStart = startOfDay(new Date(topTimestamp));
    const separator = document.getElementById(`day-sep-${dayStart}`);
    if (separator !== null) {
      const sepRect = separator.getBoundingClientRect();
      if (sepRect.bottom > threshold && sepRect.top < listRect.bottom) {
        hideFloatingPill();
        return;
      }
    }
    const label = threadDateLabel(topTimestamp, new Date());
    if (floatingLabelRef.current !== label) {
      floatingLabelRef.current = label;
      setFloatingLabel(label);
    }
    setFloatingVisible(true);
    // 1s after scrolling stops the pill slides up and fades out
    // (mobile's 1000ms idle delay); the timer restarts on every
    // scroll, so scrolling again keeps it up.
    if (floatingPillTimerRef.current !== null) {
      window.clearTimeout(floatingPillTimerRef.current);
    }
    floatingPillTimerRef.current = window.setTimeout(() => {
      setFloatingVisible(false);
    }, 1000);
  };
  // The scroll height at the previous commit, for the anchoring
  // polyfill below.
  const prevScrollHeightRef = useRef(0);
  // The conversation the polyfill's baseline belongs to — a switch
  // resets it (the delta between two different threads is meaningless).
  const anchorConversationRef = useRef<string | null>(null);
  // The scroll anchor for the unpinned case (round 60, item t): the
  // topmost visible message row + its distance from the top of the
  // scroll content (see `src/lib/scrollAnchor.ts`). Re-picked after
  // every commit and every scroll gesture, so it always names the
  // row at the viewport top; a row that unmounts (window trim)
  // clears the adjustment for one commit via `isConnected`.
  const anchorRowRef = useRef<Element | null>(null);
  const anchorContentTopRef = useRef<number | null>(null);
  // The conversation the pin effect last scrolled to the bottom
  // for — a switch must pin even when the previous thread was left
  // scrolled up (see the pin effect below).
  const pinConversationRef = useRef<string | null>(null);
  // Re-pick the anchor row: the first row at or below the viewport
  // top, with its content distance. Called after every commit (the
  // polyfill below) and on every scroll gesture (the listener), so
  // the baseline is never older than the last paint or scroll.
  const refreshScrollAnchor = () => {
    const el = listRef.current;
    if (!el) return;
    const row = findAnchorRow(el);
    anchorRowRef.current = row;
    anchorContentTopRef.current =
      row === null ? null : anchorContentTop(el, row);
  };
  // Bumped by a child preview card when its content resolves, so the
  // thread commits and the anchoring polyfill runs (a card's own
  // setState re-renders only the card — the parent's effects would
  // otherwise never run for the growth). The value itself is unused.
  const [, setContentTick] = useState(0);
  const bumpContentTick = useCallback(() => {
    setContentTick((tick) => tick + 1);
  }, []);
  // The mounted window: messages [start, end) of the visible list —
  // a SLIDING window, not a growing one. It opens on the newest
  // INITIAL_WINDOW messages; scrolling up grows it upward and
  // scrolling down grows it downward, and the trim effect evicts the
  // far end past MAX_WINDOW. Keyed by conversation, so the first
  // paint of a newly opened thread always starts at the initial
  // window — never the previous thread's window (the effective
  // window below falls back while the id is stale; the id starts
  // null so the very first mount falls back too).
  const [renderWindow, setRenderWindow] = useState<{
    id: string | null;
    start: number;
    end: number;
  }>({ id: null, start: 0, end: INITIAL_WINDOW });
  // Scroll adjustment for a window change, set before the commit:
  // "compensate" shifts the view by the content-height delta (a
  // prepend above, or an eviction above — the content under the
  // viewport must not move); "hold" leaves scrollTop alone (content
  // added or removed below the viewport). The layout effect below
  // applies it before paint, so neither is ever seen.
  const scrollAdjustRef = useRef<
    | { kind: "compensate"; scrollHeight: number; scrollTop: number }
    | { kind: "hold" }
    | null
  >(null);
  // A jump to the pinned message that needs the window to slide first.
  const pendingJumpRef = useRef<string | null>(null);
  // Guards duplicate scroll loads while a growth commit is in flight.
  const growPendingRef = useRef(false);
  // Mirror of the live window for the scroll listener (its effect only
  // re-runs on conversation change, so it must not close over stale
  // bounds).
  const windowMirrorRef = useRef({
    start: 0,
    end: INITIAL_WINDOW,
    total: 0,
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachRef = useRef<HTMLDivElement>(null);
  const highlightTimer = useRef<number | null>(null);

  // Scroll anchoring (the polyfill — replaces the ResizeObserver +
  // MutationObserver re-pin, which failed twice on device): after
  // EVERY commit, hold the content under the viewport still while
  // content above it grows or shrinks. While pinned to the bottom
  // the shift is exactly the scrollHeight delta (the pre-round-60
  // behavior — a preview card resolving, an image landing, pushes
  // the view UP with the growth instead of shifting the latest
  // message off-screen). While scrolled UP (round 60, item t) the
  // polyfill used to do nothing at all, so the same growth shifted
  // the visible content — a link preview card mounts text-only and
  // its image lands async (even a disk-cache hit goes through
  // readFile → blob URL), growing the card by the 16:9 image height
  // above the viewport. The unpinned shift is exactly the anchor
  // row's movement inside the scroll content instead (see
  // `src/lib/scrollAnchor.ts`): growth above the viewport moves
  // the row and the view follows it; growth below the viewport
  // leaves the row — and the view — alone. A layout effect with NO
  // dep array: it runs after every ThreadView commit, before paint,
  // so the shift is never seen. Declared BEFORE the pin effect
  // below so it sees a pending windowing adjustment while it is
  // still set — the pin effect owns those commits and this one
  // skips them. The pinned check reads the ref (the pre-growth
  // state): a live geometry read here would see the post-growth
  // height and wrongly read "not pinned". No `overflow-anchor`:
  // WebKitGTK does not implement scroll anchoring. The anchor is
  // re-captured at the end of every run — including windowing
  // commits, whose prepend moves every row's content distance, so
  // a stale baseline would double-compensate.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const currentHeight = el.scrollHeight;
    const prevHeight = prevScrollHeightRef.current;
    prevScrollHeightRef.current = currentHeight;
    const conversationId = conversation?.id ?? null;
    if (anchorConversationRef.current !== conversationId) {
      // A conversation switch: the pin effect below owns the switch
      // (scroll to the bottom); the baseline resets here.
      anchorConversationRef.current = conversationId;
      expandHoldRef.current = null;
      anchorRowRef.current = null;
      anchorContentTopRef.current = null;
      refreshScrollAnchor();
      return;
    }
    const expandHold = expandHoldRef.current;
    if (expandHold !== null && Date.now() < expandHold.expiresAt) {
      // Stack expanding downward: the screen stays exactly where
      // the tap left it, whatever the growth commits do.
      el.scrollTop = expandHold.scrollTop;
    } else if (
      prevHeight !== 0 &&
      scrollAdjustRef.current === null
    ) {
      const anchorEl = anchorRowRef.current;
      const nextAnchorTop =
        anchorEl !== null && anchorEl.isConnected
          ? anchorContentTop(el, anchorEl)
          : null;
      const adjusted = computeAnchoredScrollTop(
        {
          scrollHeight: prevHeight,
          scrollTop: el.scrollTop,
          anchorContentTop: anchorContentTopRef.current,
        },
        {
          scrollHeight: currentHeight,
          scrollTop: el.scrollTop,
          anchorContentTop: nextAnchorTop,
        },
        pinnedToBottomRef.current,
      );
      if (adjusted !== null) el.scrollTop = adjusted;
    }
    if (
      expandHoldRef.current !== null &&
      Date.now() >= expandHoldRef.current.expiresAt
    ) {
      expandHoldRef.current = null;
    }
    refreshScrollAnchor();
  });

  // Keep the thread pinned to the latest message (not while searching).
  // A layout effect, not a plain effect: the scroll position is set
  // BEFORE the first paint, so opening a conversation shows the bottom
  // immediately — never a flash of the top followed by a jump down.
  // It also applies the scroll adjustment for a window change: a
  // prepend above (or an eviction above) shifts the view by exactly
  // the content-height delta, so the content under the viewport does
  // not move; a "hold" leaves the position alone. Both run before
  // paint, so neither is ever seen.
  // Round 60, item t: the plain scroll-to-bottom below used to run
  // on EVERY `messages` change with no pinned check — `messages`
  // gets a new identity on any store change (App memoizes it on
  // `messagesById`), so a new message landing, or a status tick,
  // while the user was reading history yanked the view to the
  // bottom, and the anchoring polyfill above could not hold it
  // (this effect runs after it on the same commit). A user reading
  // older messages is never yanked — the pinned ref's own comment
  // says so — so the scroll-to-bottom now runs only while pinned,
  // or on a conversation switch (a fresh thread opens at the
  // bottom even when the previous one was left scrolled up; the
  // scroll listener has not re-run yet on the switch commit, so
  // the ref still holds the old thread's value and the switch is
  // tracked here instead).
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    growPendingRef.current = false;
    const adjust = scrollAdjustRef.current;
    scrollAdjustRef.current = null;
    const conversationId = conversation?.id ?? null;
    const switched = pinConversationRef.current !== conversationId;
    pinConversationRef.current = conversationId;
    if (adjust?.kind === "compensate") {
      el.scrollTop =
        adjust.scrollTop + (el.scrollHeight - adjust.scrollHeight);
      return;
    }
    if (adjust?.kind === "hold") return;
    // A stack expanding downward holds the screen (see
    // expandHoldRef): a messages commit landing mid-expansion must
    // not pin-scroll the tapped image out of view.
    if (
      expandHoldRef.current !== null &&
      Date.now() < expandHoldRef.current.expiresAt
    ) {
      return;
    }
    if (!searchQuery && (pinnedToBottomRef.current || switched)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, conversation?.id, searchQuery, renderWindow]);

  // Scroll tracking: a listener updates the pinned-to-bottom ref
  // (read by the anchoring polyfill and the pin effect) and grows
  // the sliding window near the edges. Late content growth is
  // handled by the polyfill above — the ResizeObserver +
  // MutationObserver re-pin that used to live here failed twice on
  // device and is gone.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const updatePinned = () => {
      // The user scrolling during a stack expansion takes over:
      // cancel the hold instead of fighting their gesture. (Our
      // own restore sets the exact held value, so it never trips
      // this.) While the hold runs, the pin stays released.
      const expandHold = expandHoldRef.current;
      if (expandHold !== null) {
        if (Math.abs(el.scrollTop - expandHold.scrollTop) > 2) {
          expandHoldRef.current = null;
        } else if (Date.now() < expandHold.expiresAt) {
          pinnedToBottomRef.current = false;
          setScrolledUp(true);
          return;
        }
      }
      pinnedToBottomRef.current =
        el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
      // Round 62, item 10 — the scroll-down arrow follows the pin:
      // scrolled up shows it, back at the bottom hides it and clears
      // the new-below badge (those messages are on screen now).
      // Setting identical state is a React no-op, so this runs on
      // every scroll without re-rendering each time.
      setScrolledUp(!pinnedToBottomRef.current);
      if (pinnedToBottomRef.current) setNewBelowCount(0);
      // Sliding-window loads: within a screenful of the top, with
      // older messages still unmounted, grow the window upward by a
      // page — the scroll position is captured here so the layout
      // effect above can compensate the prepend before paint. Within
      // a screenful of the mounted bottom, with newer messages still
      // unmounted (scrolled back down after going up), grow it
      // downward instead — content lands below the viewport, so the
      // position holds. The mirror holds the effective bounds for
      // this thread (the state's id may still be the previous
      // conversation's). The trim effect evicts the far end past
      // MAX_WINDOW, so neither direction grows the window forever.
      const { start, end, total } = windowMirrorRef.current;
      if (
        !growPendingRef.current &&
        start > 0 &&
        el.scrollTop < LOAD_MORE_THRESHOLD_PX
      ) {
        growPendingRef.current = true;
        scrollAdjustRef.current = {
          kind: "compensate",
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
        };
        setRenderWindow({
          id: conversation?.id ?? null,
          start: Math.max(0, start - WINDOW_PAGE),
          end,
        });
      } else if (
        !growPendingRef.current &&
        end < total &&
        el.scrollHeight - el.scrollTop - el.clientHeight <
          LOAD_MORE_THRESHOLD_PX
      ) {
        growPendingRef.current = true;
        scrollAdjustRef.current = { kind: "hold" };
        setRenderWindow({
          id: conversation?.id ?? null,
          start,
          end: Math.min(total, end + WINDOW_PAGE),
        });
      }
    };
    updatePinned();
    // Round 42: the floating pill updates on scroll only — the
    // initial `updatePinned()` call above deliberately does NOT
    // update it, so opening a thread never shows the pill
    // unprompted (it appears on the first real scroll).
    const onScroll = () => {
      updatePinned();
      // Round 60, item t: the anchor row follows the viewport as
      // the user scrolls, so a later growth commit compensates
      // against the row actually on top — not one scrolled past
      // long ago (its content distance would miss growth between
      // it and the viewport top).
      refreshScrollAnchor();
      updateFloatingPill();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
    };
  }, [conversation?.id]);

  // Round 62, item 10 — the scroll-down arrow's new-message badge:
  // incoming messages appended while scrolled up. The refs hold the
  // previous render's messages for the same conversation; a
  // conversation switch resets the count (and the refs) outright.
  // The tail slice is the appended rows — a window growth at the top
  // prepends, so the appended rows are always the tail.
  const prevMessagesRef = useRef<Message[]>(messages);
  const prevConversationIdRef = useRef<string | null>(
    conversation?.id ?? null,
  );
  useEffect(() => {
    if (prevConversationIdRef.current !== (conversation?.id ?? null)) {
      prevConversationIdRef.current = conversation?.id ?? null;
      prevMessagesRef.current = messages;
      setNewBelowCount(0);
      return;
    }
    const prev = prevMessagesRef.current;
    prevMessagesRef.current = messages;
    if (messages.length <= prev.length) return;
    const incoming = messages
      .slice(prev.length)
      .filter((m) => !m.isOutgoing).length;
    if (incoming === 0) return;
    setNewBelowCount((current) =>
      nextNewBelowCount(current, pinnedToBottomRef.current, incoming),
    );
  }, [messages, conversation?.id]);

  // Round 62, item 10 — the scroll-down arrow's tap: jump to the
  // latest message (the pin effect's own scroll-to-bottom, done
  // directly) and clear the badge — the user is at the bottom now.
  const scrollToLatest = () => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinnedToBottomRef.current = true;
    setScrolledUp(false);
    setNewBelowCount(0);
  };

  // Mirror the search state for the scroll listener (see
  // `searchActiveRef` — the listener's effect only re-runs on
  // conversation change). No dep array, like the window mirror.
  useEffect(() => {
    searchActiveRef.current = searchQuery.trim() !== "";
  });

  // Close the attach menu on an outside click or Escape.
  useEffect(() => {
    if (!attachOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      // Round 73, item 6 — the menu is portaled to #overlay-root,
      // outside `attachRef`: without this exemption a pointerdown on
      // a menu item would unmount the menu before its click fires,
      // so Photos/Files would never open their file picker.
      if (target.closest(".attach-menu")) return;
      if (attachRef.current && !attachRef.current.contains(e.target as Node)) {
        setAttachOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAttachOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [attachOpen]);

  // Round 73, item 6 — re-measure the portaled attach menu on window
  // resize while it is open: the + button moves with the window, and
  // the fixed menu position measured at open time would go stale.
  // (Scrolling cannot move it: the composer is a fixed overlay bar,
  // not part of the scrolling message list.)
  useEffect(() => {
    if (!attachOpen) return;
    const onResize = () => {
      const rect = attachRef.current?.getBoundingClientRect();
      if (rect) {
        setAttachMenuPos(
          computeAttachMenuPosition(rect, {
            width: window.innerWidth,
            height: window.innerHeight,
          }),
        );
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [attachOpen]);

  // Close the bubble popup on Escape, an outside click, or a scroll —
  // except a scroll inside the popup itself (the picker grid scrolls).
  useEffect(() => {
    if (!popup) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopup(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      // The hover strip's buttons and the reaction chip are exempt:
      // they open (or switch) the popup themselves, so closing here
      // would flicker it shut and open again on the click that follows.
      if (
        !target.closest(".bubble-menu") &&
        !target.closest(".bubble") &&
        !target.closest(".bubble-hover-actions") &&
        !target.closest(".reaction-chip")
      ) {
        setPopup(null);
      }
    };
    const onScroll = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target instanceof HTMLElement && target.closest(".bubble-menu")) return;
      setPopup(null);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [popup]);

  // Switching conversations closes the picker, popups, dialogs, and search.
  useEffect(() => {
    setPickerOpen(false);
    setVoiceOpen(false);
    setScheduleOpen(false);
    setStaged([]);
    setDraft("");
    setSearchOpen(false);
    setSearchQuery("");
    setPopup(null);
    setPickerQuery("");
    setReplyTo(null);
    setForwardMessage(null);
    setPendingDelete(null);
    setPendingUnpin(false);
    setHighlightedId(null);
    setStageError(null);
    setEditingMessage(null);
    setEditError(null);
    setDeleteError(null);
    preEditDraftRef.current = null;
    preEditStagedRef.current = null;
    preEditReplyRef.current = null;
    pendingJumpRef.current = null;
    // Round 42: the floating pill belongs to the old thread — a
    // stale label must never float over the new one.
    if (floatingPillTimerRef.current !== null) {
      window.clearTimeout(floatingPillTimerRef.current);
      floatingPillTimerRef.current = null;
    }
    floatingLabelRef.current = null;
    setFloatingLabel(null);
    setFloatingVisible(false);
  }, [conversation?.id]);

  // The message being edited / about to be deleted vanished (a
  // delete from another device, a sync refresh): close the edit /
  // dialog instead of acting on a row that no longer exists. The
  // pre-edit draft/staged/reply restore like a cancel.
  useEffect(() => {
    if (
      editingMessage !== null &&
      !messages.some((m) => m.id === editingMessage.id)
    ) {
      setEditingMessage(null);
      setEditError(null);
      setDraft(preEditDraftRef.current ?? "");
      if (!isNote) {
        setStaged(preEditStagedRef.current ?? []);
        setReplyTo(preEditReplyRef.current);
      }
      preEditDraftRef.current = null;
      preEditStagedRef.current = null;
      preEditReplyRef.current = null;
    }
    if (
      pendingDelete !== null &&
      !deleting &&
      !messages.some((m) => m.id === pendingDelete.id)
    ) {
      setPendingDelete(null);
      setDeleteError(null);
    }
  }, [messages, editingMessage, pendingDelete, deleting, isNote]);

  useEffect(() => {
    return () => {
      if (highlightTimer.current !== null) {
        window.clearTimeout(highlightTimer.current);
      }
      if (floatingPillTimerRef.current !== null) {
        window.clearTimeout(floatingPillTimerRef.current);
      }
    };
  }, []);

  // The header's second line: the member list for a group (names,
  // formatted numbers for unnamed members); the formatted number
  // for a NAMED 1:1. An unnamed 1:1 has no second line — the title
  // IS the number already. "Text messages" only when a named 1:1
  // has no number synced yet. Null-safe: this runs before the
  // empty-state return below, when no conversation is selected yet.
  const threadSubtitle =
    conversation == null
      ? null
      : conversation.isGroup
        ? conversation.participants
            .map(
              (address) =>
                resolveContactName?.(address) ??
                formatPhoneNumberForDisplay(address),
            )
            .join(", ")
        : (conversation.displayName ?? "") !== "" ||
            (conversation.customName ?? "") !== ""
          ? conversation.phoneNumber !== undefined
            ? formatPhoneNumberForDisplay(conversation.phoneNumber)
            : "Text messages"
          : null;
  // Round 69, item 3(b) — the presence status for the open 1:1's
  // header second line (mobile round 67): "Active now" (green) while
  // the peer views the thread, Telegram-style "Last seen …" (grey)
  // after. It REPLACES the phone-number subtitle while a signal is
  // known — a null status keeps the number, like mobile with no
  // presence. 1:1 only: presence is a 1:1 signal, so groups keep
  // their member list. Null-safe: this runs before the empty-state
  // return below, when no conversation is selected yet.
  // `presenceNowMs` is the clock the status resolves against: it
  // re-resolves on a ticker while a status is shown — every 5 s
  // while "Active now" (the 45 s window flips off on the ticker),
  // every 60 s for a last-seen status (the buckets only move on
  // minute boundaries, mobile's PRESENCE_TICK_MS).
  // Presence / last-seen only exists on an ENCRYPTED thread (the
  // signal rides the encrypted channel): a plain 1:1 or group
  // keeps its number / member-list subtitle even when a stale
  // last-seen value is stored for it.
  const presenceLastSeenMs =
    conversation !== null &&
    !conversation.isGroup &&
    conversation.encrypted === true
      ? (presenceByConversation?.[conversation.id] ?? 0)
      : 0;
  const [presenceNowMs, setPresenceNowMs] = useState(() => Date.now());
  const presenceStatus =
    presenceLastSeenMs > 0
      ? resolvePresenceStatus(presenceLastSeenMs, presenceNowMs)
      : null;
  // Round 72, item 3 — the presence status for the open GROUP's
  // header second line, per member: "{names} active now" (green)
  // while members view the thread, the most recently seen member's
  // "Last seen …" (grey) after. Like the 1:1 status, it REPLACES
  // the member-list subtitle while a signal is known — a null
  // status keeps the member list. The header shows one status or
  // the other, never both: `headerPresenceStatus` is the group's
  // status for a group, the 1:1 status otherwise.
  const groupPresenceMembers =
    conversation !== null &&
    conversation.isGroup &&
    conversation.encrypted === true
      ? Object.entries(
          groupPresenceByConversation?.[conversation.id] ?? {},
        ).map(([sender, lastSeenMs]) => ({ sender, lastSeenMs }))
      : [];
  const groupPresenceStatus =
    groupPresenceMembers.length > 0
      ? resolveGroupPresenceStatus(
          groupPresenceMembers,
          presenceNowMs,
          (sender) =>
            resolveContactName?.(sender) ??
            formatPhoneNumberForDisplay(sender),
        )
      : null;
  const headerPresenceStatus =
    conversation?.isGroup === true ? groupPresenceStatus : presenceStatus;
  const headerPresenceActive = headerPresenceStatus?.active ?? false;
  useEffect(() => {
    if (headerPresenceStatus === null) return;
    const intervalMs = headerPresenceActive
      ? PRESENCE_ACTIVE_TICK_MS
      : PRESENCE_TICK_MS;
    const timer = window.setInterval(
      () => setPresenceNowMs(Date.now()),
      intervalMs,
    );
    return () => window.clearInterval(timer);
  }, [headerPresenceStatus !== null, headerPresenceActive]);
  // Request the 1:1 contact photo on render (groups keep title
  // initials). Null-safe: this runs before the empty-state return
  // below, when no conversation is selected yet.
  const threadAddress = !conversation?.isGroup
    ? (conversation?.phoneNumber ?? conversation?.addresses?.[0] ?? null)
    : null;
  // The header avatar's path: the connect-time directory upsert can
  // INVALIDATE a cached avatar (the phone's photo version moved —
  // the file is deleted, the path clears) while the thread stays
  // mounted, and the address doesn't change — without this dep the
  // header never re-requests (the list's bug, same root cause).
  const threadAvatarPath =
    threadAddress !== null
      ? (avatarFor?.(threadAddress)?.path ?? null)
      : null;
  useEffect(() => {
    if (threadAddress !== null) onRequestAvatar?.(threadAddress);
  }, [threadAddress, threadAvatarPath, onRequestAvatar]);

  const visibleMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) => m.body.toLowerCase().includes(q));
  }, [messages, searchQuery]);

  // The effective window: the state's bounds, clamped to the visible
  // list — or the initial window while the state's id is still the
  // previous thread's, so the first paint is always small. While
  // searching, the window applies to the matches, not the whole
  // thread.
  const windowStale = renderWindow.id !== (conversation?.id ?? null);
  const effectiveStart = windowStale
    ? Math.max(0, visibleMessages.length - INITIAL_WINDOW)
    : Math.min(
        Math.max(0, renderWindow.start),
        visibleMessages.length,
      );
  const effectiveEnd = windowStale
    ? visibleMessages.length
    : Math.min(
        Math.max(effectiveStart, renderWindow.end),
        visibleMessages.length,
      );
  const windowedMessages = useMemo(
    () => visibleMessages.slice(effectiveStart, effectiveEnd),
    [visibleMessages, effectiveStart, effectiveEnd],
  );

  // Round 42 — the date separators + E2E notice pills above each
  // mounted message (computed over the rendered window, like mobile
  // computes over its loaded window). While searching the list shows
  // matches, not the thread flow — no separators, no notices (they
  // aren't messages).
  const threadPrefixes = useMemo(() => {
    if (searchQuery.trim() !== "") {
      return {
        byMessageId: new Map<string, ThreadPrefixRow[]>(),
        trailing: [] as ThreadPrefixRow[],
      };
    }
    return computeThreadPrefixes(windowedMessages, e2eNotices, new Date());
  }, [windowedMessages, e2eNotices, searchQuery]);

  // Sticker-pack transfers: a custom pack's chunk messages
  // collapse into ONE pack bubble (see stickerPackOffer.ts).
  // Computed over the FULL thread, not the window, so a transfer
  // sliced by the render window still knows its chunks; the
  // first chunk message inside the window renders the bubble
  // (the acting leader), the rest render nothing. Searching
  // shows matches, not the thread flow — no collapsing there.
  const stickerPackTransfers = useMemo(() => {
    if (searchQuery.trim() !== "")
      return new Map<string, StickerPackTransferEntry>();
    return stickerPackTransfersByMessageId(messages);
  }, [messages, searchQuery]);
  // Image grouping over the rendered window: consecutive
  // image-only messages collapse into a stack (see imageGroups.ts).
  // Searching shows matches, not the thread flow — no grouping
  // there. An E2E notice above a message breaks the run so the
  // notice never hides inside a stack.
  const imageGroups = useMemo(() => {
    if (searchQuery.trim() !== "") return new Map<string, ImageGroup>();
    const breakBefore = new Set<string>();
    for (const [id, rows] of threadPrefixes.byMessageId) {
      if (rows.some((row) => row.kind !== "separator")) breakBefore.add(id);
    }
    return computeImageGroups(
      windowedMessages,
      stickerIds,
      breakBefore,
      stickerPackTransfers,
    );
  }, [windowedMessages, stickerIds, threadPrefixes, searchQuery, stickerPackTransfers]);

  // Incoming images slide up into the stack: when a collapsed
  // group's count grows at the thread tail (a new incoming image
  // forming or joining the stack), the leader row carries
  // `image-stack-arriving` for the animation's length. Seeded on
  // conversation switch and compared against the previous commit,
  // so opening a thread, sliding the window, or clearing a search
  // never replays it — only a genuinely new tail image does.
  const [arrivingStackKey, setArrivingStackKey] = useState<string | null>(
    null,
  );
  const arrivingStackTimerRef = useRef<number | null>(null);
  const stackCountsRef = useRef<{
    conversationId: string | null;
    counts: Map<string, number> | null;
    tailId: string | null;
  }>({ conversationId: null, counts: null, tailId: null });
  useEffect(() => {
    if (searchQuery.trim() !== "") return;
    const conversationId = conversation?.id ?? null;
    const counts = new Map<string, number>();
    for (const group of imageGroups.values()) {
      counts.set(group.key, group.count);
    }
    const tail =
      windowedMessages.length > 0
        ? windowedMessages[windowedMessages.length - 1]
        : null;
    const prev = stackCountsRef.current;
    stackCountsRef.current = {
      conversationId,
      counts,
      tailId: tail?.id ?? null,
    };
    if (
      prev.counts === null ||
      prev.conversationId !== conversationId ||
      tail === null ||
      tail.isOutgoing ||
      prev.tailId === tail.id
    ) {
      return;
    }
    const group = imageGroups.get(tail.id);
    if (
      group === undefined ||
      expandedImageGroups.has(group.key) ||
      (prev.counts.get(group.key) ?? 1) >= group.count
    ) {
      return;
    }
    setArrivingStackKey(group.key);
    if (arrivingStackTimerRef.current !== null) {
      window.clearTimeout(arrivingStackTimerRef.current);
    }
    arrivingStackTimerRef.current = window.setTimeout(
      () => setArrivingStackKey(null),
      400,
    );
  }, [
    imageGroups,
    windowedMessages,
    conversation?.id,
    searchQuery,
    expandedImageGroups,
  ]);

  const packActingLeaderIds = useMemo(() => {
    const acting = new Set<string>();
    const seen = new Set<string>();
    for (const message of windowedMessages) {
      const entry = stickerPackTransfers.get(message.id);
      if (entry === undefined) continue;
      const key = entry.transfer.leaderMessageId;
      if (seen.has(key)) continue;
      seen.add(key);
      acting.add(message.id);
    }
    return acting;
  }, [windowedMessages, stickerPackTransfers]);

  // Expand a stack (Kristin 2026-12-02, mobile parity): first
  // scroll the top photo quickly to the top of the list, THEN
  // expand so the rest flow out below it in the staggered deck
  // animation — she ends at the top photo and scrolls down
  // through the rest. The hold keeps scrollTop at the landed
  // position across the expansion commits; the pin releases
  // (she is reading the expanded images, not the thread tail).
  const expandImageGroup = useCallback(
    (group: ImageGroup) => {
      pinnedToBottomRef.current = false;
      setScrolledUp(true);
      const el = listRef.current;
      const leader = document.getElementById(`message-${group.key}`);
      const expand = () => {
        if (el) {
          expandHoldRef.current = {
            scrollTop: el.scrollTop,
            expiresAt: Date.now() + 2400,
          };
        }
        setExpandedImageGroups((prev) => {
          const next = new Set(prev);
          next.add(group.key);
          return next;
        });
      };
      if (el && leader) {
        const target =
          el.scrollTop +
          (leader.getBoundingClientRect().top -
            el.getBoundingClientRect().top) -
          (topBarHeight + 16);
        if (Math.abs(target - el.scrollTop) > 4) {
          el.scrollTo({ top: target, behavior: "smooth" });
          window.setTimeout(expand, 550);
          return;
        }
      }
      expand();
    },
    [topBarHeight],
  );

  // Save discs already downloaded this session (attachment id,
  // or `group:<key>`): after a save lands the disc disables at
  // 75% circle opacity with Kristin's checkmark on top
  // (2026-12-04).
  const [savedSaveKeys, setSavedSaveKeys] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const markSaved = useCallback((key: string) => {
    setSavedSaveKeys((prev) => new Set(prev).add(key));
  }, []);
  // Save one received image / a whole stack, with the toast
  // confirmation. Cancel resolves 0/false — no toast then.
  const saveOneImage = useCallback(
    async (attachment: SyncAttachment) => {
      if (!onSaveAttachment) return;
      const saved = await onSaveAttachment(attachment);
      if (saved) {
        markSaved(attachment.id);
        showSaveToast(
          attachment.mimeType.startsWith("video/")
            ? "Video saved"
            : "Image saved",
        );
      }
    },
    [onSaveAttachment, showSaveToast, markSaved],
  );
  const saveGroupImages = useCallback(
    async (group: ImageGroup) => {
      if (!onSaveAttachmentsMany) return;
      const attachments = (
        await Promise.all(
          group.images.map(async (image) => {
            if (image.attachment === null) return null;
            if (image.chunkedTransfer === undefined) return image.attachment;
            const path = await ensureChunkedMediaFile(image.chunkedTransfer);
            return path === null
              ? null
              : { ...image.attachment, localPath: path };
          }),
        )
      ).filter((a) => a !== null);
      if (attachments.length === 0) return;
      const saved = await onSaveAttachmentsMany(attachments);
      if (saved === attachments.length && saved > 0) {
        markSaved(`group:${group.key}`);
      }
      if (saved === attachments.length) {
        showSaveToast(`All ${saved} images saved`);
      } else if (saved > 0) {
        showSaveToast(`${saved} of ${attachments.length} images saved`);
      }
    },
    [onSaveAttachmentsMany, showSaveToast, markSaved],
  );

  // The contact name for E2E notice wordings (`%1$s` — resolved
  // locally, never sent over the wire). Null-safe: this runs before
  // the empty-state return below, when no conversation is selected
  // yet. The title is the fallback — for a 1:1 it IS the contact
  // name or the number. Round 49: a GROUP notice names its subject
  // member instead (see `e2eNoticeName`) — this name is only the
  // 1:1 fallback.
  const noticeContactName =
    conversation == null
      ? ""
      : (threadAddress !== null
          ? resolveContactName?.(threadAddress)
          : null) ?? conversation.title;

  // One prefix row (a day separator or an E2E notice pill): both go
  // through the shared ThreadPill, so the inline rows and the
  // floating pill can never drift apart. The separator carries its
  // day's DOM id, so the floating pill can tell whether this day's
  // separator is still on screen.
  const renderPrefixRow = (row: ThreadPrefixRow, key: string) => {
    if (row.kind === "separator") {
      return (
        <div
          key={key}
          id={`day-sep-${row.dayStart}`}
          className="thread-pill-row"
        >
          <ThreadPill label={row.label} />
        </div>
      );
    }
    return (
      <div key={key} className="thread-pill-row">
        <ThreadPill
          label={e2eNoticeText(
            row.notice.kind,
            e2eNoticeName(row.notice, noticeContactName, resolveContactName),
          )}
        />
      </div>
    );
  };

  // Mirror the live window for the scroll listener: its effect only
  // re-runs on conversation change, so the listener reads this ref
  // instead of closing over stale bounds.
  useEffect(() => {
    windowMirrorRef.current = {
      start: effectiveStart,
      end: effectiveEnd,
      total: visibleMessages.length,
    };
  });

  // Round 60, item t — warm preview images for the page either
  // side of the mounted window, so a card scrolling into view
  // mounts with its image already in the session blob cache instead
  // of resolving it async after mount (the async resolve is what
  // grows the card after paint). Only previews this process already
  // fetched are warmed (their image URLs come from the in-process
  // metadata cache — no page fetch is started for a message the
  // user has not seen): a card that mounted earlier in the session
  // — then slid out of the window and back in, or past the trim —
  // re-enters with its image instant. Cards inside the window warm
  // themselves on mount, so they are not warmed here. Fire-and-
  // forget and idempotent (`warmPreviewImage` dedupes by URL); the
  // deps are intentionally coarse (window bounds + list length —
  // a content change with the same length remounts the cards,
  // which warm their own images).
  useEffect(() => {
    if (!conversation) return;
    const warmStart = Math.max(0, effectiveStart - WINDOW_PAGE);
    const warmEnd = Math.min(
      visibleMessages.length,
      effectiveEnd + WINDOW_PAGE,
    );
    const bodies = [
      ...visibleMessages.slice(warmStart, effectiveStart),
      ...visibleMessages.slice(effectiveEnd, warmEnd),
    ].map((message) => message.body);
    const urls = collectWarmPreviewImageUrls(
      bodies,
      (pageUrl) => getCachedLinkPreview(pageUrl)?.imageUrl,
    );
    for (const url of urls) warmPreviewImage(url);
  }, [effectiveStart, effectiveEnd, visibleMessages.length, conversation?.id]);

  // Fill the viewport on open: if the initial window is shorter than
  // the list (short messages, tall window), the user could not scroll
  // up to load more — there would be no scroll range at all. Grow
  // upward until the content exceeds the viewport, or everything is
  // mounted. Only while pinned to the bottom (open, or a new message
  // landing): a user reading older messages must never be yanked by
  // a growth. Capped at MAX_WINDOW: past it the trim effect would
  // cut the growth straight back off, and the two would ping-pong.
  // A layout effect: the growth lands before paint, and the pin effect
  // above re-pins to the bottom in the same pass — no visible jump.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (!pinnedToBottomRef.current) return;
    const size = effectiveEnd - effectiveStart;
    if (
      effectiveStart > 0 &&
      size < MAX_WINDOW &&
      el.scrollHeight <= el.clientHeight + LOAD_MORE_THRESHOLD_PX
    ) {
      setRenderWindow({
        id: conversation?.id ?? null,
        start: Math.max(0, effectiveStart - WINDOW_PAGE),
        end: effectiveEnd,
      });
    }
  }, [effectiveStart, effectiveEnd, visibleMessages.length, conversation?.id]);

  // Keep the window honest across conversation switches and new
  // messages. A stale id resets to the initial window (the fallback
  // above already renders it; this syncs the state). While pinned
  // to the bottom, a new message slides the window down to include
  // it, keeping the same size — without this the newest message
  // would land outside the window and never render. A layout
  // effect: the correction lands before paint.
  useLayoutEffect(() => {
    const total = visibleMessages.length;
    if (renderWindow.id !== (conversation?.id ?? null)) {
      setRenderWindow({
        id: conversation?.id ?? null,
        start: Math.max(0, total - INITIAL_WINDOW),
        end: total,
      });
      return;
    }
    if (pinnedToBottomRef.current && renderWindow.end < total) {
      const size = renderWindow.end - renderWindow.start;
      setRenderWindow({
        id: conversation?.id ?? null,
        start: Math.max(0, total - size),
        end: total,
      });
    }
  }, [visibleMessages.length, conversation?.id, renderWindow]);

  // Evict the far end past MAX_WINDOW: the window slides instead of
  // growing forever. The far end is whichever is farther from the
  // viewport — trimming the top shifts everything below it, so it
  // compensates by the height delta; trimming the bottom touches
  // nothing above it, so the scroll position just holds. A layout
  // effect, so the overgrown window is never painted.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const size = effectiveEnd - effectiveStart;
    if (size <= MAX_WINDOW) return;
    const distToBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distToBottom < el.scrollTop) {
      // Viewport nearer the bottom: evict from the top.
      scrollAdjustRef.current = {
        kind: "compensate",
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      setRenderWindow({
        id: conversation?.id ?? null,
        start: effectiveEnd - MAX_WINDOW,
        end: effectiveEnd,
      });
    } else {
      // Viewport nearer the top: evict from the bottom.
      scrollAdjustRef.current = { kind: "hold" };
      setRenderWindow({
        id: conversation?.id ?? null,
        start: effectiveStart,
        end: effectiveStart + MAX_WINDOW,
      });
    }
  }, [effectiveStart, effectiveEnd, conversation?.id]);

  // Complete a jump to the pinned message once the window has grown to
  // include it. Declared after the pin-to-bottom effect above so this
  // scroll wins when both run in the same commit.
  useLayoutEffect(() => {
    const targetId = pendingJumpRef.current;
    if (targetId === null) return;
    const el = document.getElementById(`message-${targetId}`);
    if (!el) return;
    pendingJumpRef.current = null;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    setHighlightedId(targetId);
    if (highlightTimer.current !== null) {
      window.clearTimeout(highlightTimer.current);
    }
    highlightTimer.current = window.setTimeout(
      () => setHighlightedId(null),
      1500,
    );
  }, [renderWindow]);

  // Picker-mode search: same keyword matching as the drawer.
  const pickerSearchResults = useMemo(() => {
    const q = pickerQuery.trim();
    if (!q) return null;
    return EMOJI_GRID_EMOJIS.filter((e) => emojiMatchesQuery(e, q));
  }, [pickerQuery]);

  // Detected login codes per message — incoming only, like mobile (a code
  // the user sent needs no copying). Memoized so the scan runs once per
  // message list, not on every keystroke (mobile caches the same way).
  // Up here with the other hooks: it used to sit below the empty-state
  // early return, which is half of the React #310 white screen.
  const otpById = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of messages) {
      if (m.isOutgoing) continue;
      const code = detectOtpCode(m.body);
      if (code !== null) map.set(m.id, code);
    }
    return map;
  }, [messages]);

  // Null-safe: this runs before the empty-state return below, when no
  // conversation is selected yet — with no conversation there is no
  // pinned message and the banner stays hidden.
  const pinnedEntry = conversation
    ? pinnedByConversation[conversation.id]
    : undefined;
  const pinnedMessageId = pinnedEntry?.messageId;
  const pinnedMessage = pinnedMessageId
    ? messages.find((m) => m.id === pinnedMessageId)
    : undefined;
  // Legacy pins (stored before pinnedAt existed) fall back to the
  // message's own timestamp for the banner date.
  const pinnedAt = pinnedEntry?.pinnedAt || pinnedMessage?.timestamp || 0;

  // Banner visibility, like mobile: shown while a message is pinned and
  // search is closed. Hiding (unpin, or search opening) plays the exit
  // animation on the last pinned message before clearing it.
  const bannerVisible = pinnedMessage != null && !searchOpen;
  useEffect(() => {
    if (bannerVisible && pinnedMessage) {
      if (pinExitTimer.current !== null) {
        window.clearTimeout(pinExitTimer.current);
      }
      setPinExiting(false);
      setShownPinned({ message: pinnedMessage, pinnedAt });
      pinWasVisible.current = true;
    } else if (pinWasVisible.current) {
      pinWasVisible.current = false;
      setPinExiting(true);
      if (pinExitTimer.current !== null) {
        window.clearTimeout(pinExitTimer.current);
      }
      pinExitTimer.current = window.setTimeout(() => {
        setShownPinned(null);
        setPinExiting(false);
      }, 300);
    }
    return () => {
      if (pinExitTimer.current !== null) {
        window.clearTimeout(pinExitTimer.current);
      }
    };
  }, [bannerVisible, pinnedMessage, pinnedAt]);

  // Round 42: measure the pinned banner so the floating date pill
  // can sit 8px below it (its height varies with the preview text).
  useLayoutEffect(() => {
    setBannerHeight(bannerRef.current?.offsetHeight ?? 0);
  }, [shownPinned]);

  // Round 72 (overlay fix): measure the top and bottom overlay bars
  // so the message list can pad clear of them. The bars are absolute
  // overlays now, so their heights are not in the flow; the list
  // needs their measured heights as padding or the first/last
  // messages would hide underneath. A ResizeObserver tracks them
  // live — the bottom bar grows when a reply chip, staged row,
  // delayed bar or the picker drawer appears. The scroll-anchoring
  // polyfill above already compensates scrollHeight changes, so a
  // padding change does not move the content under the viewport.
  // Re-observes on conversation switch (the bars re-mount then).
  useLayoutEffect(() => {
    const top = topBarRef.current;
    const bottom = bottomBarRef.current;
    const update = () => {
      setTopBarHeight(top?.offsetHeight ?? 0);
      setBottomBarHeight(bottom?.offsetHeight ?? 0);
    };
    update();
    const observer = new ResizeObserver(update);
    if (top) observer.observe(top);
    if (bottom) observer.observe(bottom);
    return () => observer.disconnect();
  }, [conversation?.id]);

  // Round 67, item 12 — the composer derivation + drag-drop
  // effect live ABOVE the `!conversation` early return (a hook
  // below it breaks the hook count — React error #310).
  // Everything in this block is null-safe: `conversation` may
  // be null here, so the placeholder / lock branches guard it.
  // The composer hint doubles as the disabled-state explanation: while
  // the hub isn't the default app the list banner carries the full
  // story, so the placeholder reuses its words in short form.
  // Round 36: a note isn't SMS, so `hub-not-default` never disables
  // the note composer (or its placeholder) — only the connection
  // states do.
  const effectiveSendDisabledReason =
    isNote && sendDisabledReason === "hub-not-default"
      ? null
      : sendDisabledReason;
  const composerPlaceholder =
    effectiveSendDisabledReason === "reconnecting"
      ? "Reconnecting…"
      : effectiveSendDisabledReason === "not-connected"
        ? "Not connected"
        : effectiveSendDisabledReason === "hub-not-default"
          ? "Set Relay as the default on your phone to send"
          : isNote
            ? "Write a note"
            : conversation !== null
              ? composerPlaceholderForConversation(conversation)
              : "Message";
  // E2E — the little lock at the end of the input box, on an
  // encrypted thread (1:1 or group — every member uses Relay).
  const composerLocked =
    conversation !== null && showComposerLock(conversation);
  const composerDisabled = effectiveSendDisabledReason !== null;

  // Round 70 — typing SEND: the draft is the single source of
  // typing activity. Every keystroke/paste flows through the
  // input's onChange into `setDraft`, and every send / clear /
  // conversation-switch clears it (`setDraft("")`), so watching
  // the draft covers START, STOP-on-send, STOP-on-clear, and
  // STOP-on-switch with no extra call sites — and the only
  // programmatic non-empty set (restoring the pre-edit draft on
  // cancel) is note-only, which this gate excludes. Gated to
  // encrypted message threads (`composerLocked`, not a note):
  // the peer on a plain thread hasn't proven it runs Relay, and
  // the phone drops the frame there anyway.
  useEffect(() => {
    if (isNote || !composerLocked || conversation === null) return;
    // Editing an existing message is not typing a new one — the
    // draft holds the message's text, not a fresh composition.
    onComposerTyping?.(
      conversation.id,
      editingMessage === null && draft.trim().length > 0,
    );
  }, [
    draft,
    conversation?.id,
    isNote,
    composerLocked,
    editingMessage,
    onComposerTyping,
  ]);

  /**
   * Round 62, item 15 — the Tauri drag-drop event is the REAL drop
   * path in the app (see the comment above `handleThreadDragOver`):
   * Tauri claims the drop and hands over OS paths, so this listener
   * reads each path back through `read_dropped_file` and stages the
   * resulting `File`s exactly like the DOM drop above. The listener
   * lives only while a thread is open (this component mounts per
   * thread), so a drop anywhere on the window with a thread open
   * stages into that thread's composer — the open thread is the
   * drop target. Unreadable paths are counted, not thrown: one bad
   * file must not drop the rest of the drag, and the count shows in
   * the composer's error line.
   *
   * Round 67, item 12 — this effect MUST live above the
   * `!conversation` early return: it is a hook, and a hook below
   * the return runs on one render fewer (fresh load, no
   * conversation) than on the next (a thread open) — React error
   * #310, the white screen on first tap. The `!conversation`
   * guard + `conversation` dep mean the listener only registers
   * while a thread is open. The composer derivation above it
   * moved up for the same reason (the effect's dep array reads
   * `composerDisabled`); both blocks are null-safe.
   */
  useEffect(() => {
    if (!conversation) return;
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    const onDropEvent = (event: { payload: DragDropEvent }) => {
      const drop = event.payload;
      if (drop.type !== "drop") return;
      // Round 69: notes take drops too — the note composer stages
      // and sends attachments through `saveNoteMedia`, the same
      // staged path as a message. Only a disabled composer refuses.
      if (composerDisabled) return;
      void (async () => {
        const { files, failed } = await droppedPathsToFiles(drop.paths);
        if (failed > 0) {
          setStageError(
            `Couldn't read ${failed} dropped file${failed === 1 ? "" : "s"} — try the attach menu instead.`,
          );
        }
        if (files.length === 0) return;
        const { images, others } = splitPastedFiles(files);
        if (images.length > 0) stageFiles(images, "photo");
        if (others.length > 0) stageFiles(others, "file");
      })();
    };
    void getCurrentWindow()
      .onDragDropEvent(onDropEvent)
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [composerDisabled, conversation]);

  // Empty state — AFTER all hooks. It used to sit above the banner
  // effect and the OTP memo, so the first render (no conversation) ran
  // fewer hooks than the render after a tap: React error #310, the
  // white screen on first tap (2026-11-13). Everything below sees a
  // non-null conversation; everything above is null-safe.
  // Round 67, item 12 — the drag-drop effect + composer derivation
  // moved above this return (they were the only hook / hook input
  // that sat below it); never move a hook back below this line.
  if (!conversation) {
    // Which empty-state variant shows (see `threadEmptyState`):
    // connected → the select line; a linked phone being reached →
    // the spinner; never-linked / deliberately disconnected /
    // revoked → the Link prompt. The select line hides until
    // connected — before that it tells the user to do something
    // they can't do yet.
    const emptyState = threadEmptyState({
      linkedBefore: hasLinkedPhone,
      state: connectionState,
      suppressed: autoConnectSuppressed,
      error: connectionError,
    });
    return (
      <div className="thread-pane thread-empty">
        <div className="thread-empty-brand">
          <span className="thread-empty-logo">
            <RelayLogo size={96} />
          </span>
          <p className="thread-empty-name">Relay Desktop</p>
          {emptyState === "select" && (
            <p className="thread-empty-line">Select a conversation to start messaging.</p>
          )}
          {emptyState === "connecting" && (
            <div className="thread-empty-connecting">
              <span className="sync-spinner" />
              <p className="thread-empty-hint">Connecting to your phone...</p>
            </div>
          )}
          {emptyState === "link" && (
            <>
              <p className="thread-empty-hint">
                Link your phone to see your messages here.
              </p>
              <button
                type="button"
                className="link-device-button"
                onClick={onOpenSettings}
              >
                Link device
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  // E2E edit mode: text-only — attach/picker/schedule/mic and
  // staging all stand down until the edit saves or cancels.
  const editingE2e = editingMessage !== null && !isNote;

  const send = async () => {
    // Round 36: a note isn't SMS — the default-app requirement
    // doesn't apply to saving an entry, so `hub-not-default`
    // never blocks the note composer. Not-connected / reconnecting
    // still do (the save goes to the phone; offline means refuse,
    // don't queue).
    const disabledReason =
      isNote && sendDisabledReason === "hub-not-default"
        ? null
        : sendDisabledReason;
    if (disabledReason !== null) return;
    const body = draft.trim();
    // Round 69: note mode takes staged attachments (photos, files,
    // voice clips) through `onSaveNoteMedia` — the note twin of the
    // media send. An edit stays text-only (the edit handler takes
    // no attachments; `startEdit` clears anything staged). A
    // voice-only entry has no body, so the blank-body refusal does
    // not apply when anything is staged. A budget refusal keeps the
    // staged items and shows the phone's words.
    if (isNote) {
      if (!body && staged.length === 0) return;
      if (editingMessage !== null) {
        if (!body) return;
        // Unchanged text is not an edit — just close the editor.
        if (body === editingMessage.body) {
          cancelEdit();
          return;
        }
        const result = await onEditNoteMessage?.(
          conversation.id,
          editingMessage.id,
          body,
        );
        if (result !== undefined && !result.ok) {
          setEditError(result.message);
          return;
        }
        setDraft("");
        setEditingMessage(null);
        setEditError(null);
        preEditDraftRef.current = null;
        return;
      }
      if (staged.length > 0) {
        const result = await onSaveNoteMedia?.(
          conversation.id,
          body,
          staged,
          replyTo?.messageId,
          replyTo
            ? { sender: replyTo.sender, body: replyTo.body }
            : undefined,
        );
        if (result !== undefined && !result.ok) {
          setStageError(result.message);
          return;
        }
        setDraft("");
        setReplyTo(null);
        setStageError(null);
        setStaged([]);
        return;
      }
      onSaveNoteMessage?.(
        conversation.id,
        body,
        replyTo?.messageId,
        replyTo ? { sender: replyTo.sender, body: replyTo.body } : undefined,
      );
      setDraft("");
      setReplyTo(null);
      setStageError(null);
      return;
    }
    if (editingMessage !== null) {
      // E2E edit (own encrypted text only — the bubble menu gates
      // it): Enter / Save saves the edit, never a new message. An
      // error keeps the edit open with the text intact; success
      // restores the draft/staged/reply the edit displaced.
      if (!body) return;
      if (body === editingMessage.body) {
        cancelEdit();
        return;
      }
      const result = await onEditMessage?.(
        conversation.id,
        editingMessage.id,
        body,
      );
      if (result !== undefined && !result.ok) {
        setEditError(result.message);
        return;
      }
      setEditingMessage(null);
      setEditError(null);
      setDraft(preEditDraftRef.current ?? "");
      setStaged(preEditStagedRef.current ?? []);
      setReplyTo(preEditReplyRef.current);
      preEditDraftRef.current = null;
      preEditStagedRef.current = null;
      preEditReplyRef.current = null;
      return;
    }
    if (staged.length === 0) {
      if (!body) return;
      onSend(
        conversation.id,
        body,
        replyTo?.messageId,
        replyTo ? { sender: replyTo.sender, body: replyTo.body } : undefined,
      );
      setDraft("");
      setReplyTo(null);
      setStageError(null);
      return;
    }
    // A media send (photo / GIF / sticker / file, with or without a
    // caption): the engine prepares, uploads, and sends. A refusal
    // (budget) keeps the staged items and shows the phone's words;
    // anything later fails the optimistic row instead.
    const result = await onSendMedia(
      conversation.id,
      body,
      staged,
      replyTo?.messageId,
      replyTo ? { sender: replyTo.sender, body: replyTo.body } : undefined,
    );
    if (!result.ok) {
      setStageError(result.message);
      return;
    }
    setDraft("");
    setReplyTo(null);
    setStageError(null);
    setStaged([]);
  };

  /**
   * Stage picked files with their real `File` objects (the send
   * prepares + uploads the bytes). Photos go through the compression
   * ladder at send time, so any photo stages; a non-compressible file
   * (video, audio, generic file — or a GIF picked as a file) over the
   * 280 KB cap on its own can never fit, so it is refused here with
   * the phone's words instead of staging.
   */
  const stageFiles = (
    files: FileList | File[] | null,
    kind: "photo" | "file",
  ) => {
    if (!files || editingE2e) return;
    const picked = Array.from(files);
    const refused = picked.filter(
      (f) => kind === "file" && f.size > MMS_PAYLOAD_CAP_BYTES,
    );
    const stagedPicked = picked.filter((f) => !refused.includes(f));
    if (refused.length > 0) {
      setStageError(MMS_CAP_MESSAGE);
    }
    if (stagedPicked.length === 0) return;
    setStaged((prev) => [
      ...prev,
      ...stagedPicked.map(
        (f): StagedItem =>
          kind === "photo" ? { kind: "photo", file: f } : { kind: "file", file: f },
      ),
    ]);
  };

  // A GIF tap stages the file through the attachment path and
  // closes the panel — the staged chip sits in the composer bar
  // above, and Send dispatches it with the message. A sticker
  // tap sends immediately (Kristin 2026-12-04, like mobile and
  // like chunked stickers already did), alone: the draft and
  // staged attachments are not consumed. In a note it stages
  // into the note instead.
  const stageGif = (gif: KlipyGif) => {
    if (editingE2e) return;
    setStaged((prev) => [...prev, { kind: "gif", gif }]);
    setPickerOpen(false);
  };

  const stageSticker = (emoji: string, pack?: PackStickerRef) => {
    if (editingE2e) return;
    const item: StagedItem = pack
      ? { kind: "sticker", emoji, pack }
      : { kind: "sticker", emoji };
    setPickerOpen(false);
    if (isNote || sendDisabledReason !== null) {
      setStaged((prev) => [...prev, item]);
      return;
    }
    void (async () => {
      const result = await onSendMedia(conversation.id, "", [item]);
      if (!result.ok) {
        setStageError(result.message);
        setStaged((prev) => [...prev, item]);
      }
    })();
  };

  /**
   * Round 69 — stage a finished voice recording (the recorder
   * panel's Stop, messages + notes alike). The clip already fits
   * the cap — the recorder auto-stops on the estimate — but the
   * real bytes are checked here too, so an estimate miss is a
   * refusal, never a staged clip that cannot send.
   */
  const stageVoice = (file: File, durationMs: number) => {
    if (editingE2e) return;
    if (file.size > MMS_PAYLOAD_CAP_BYTES) {
      setStageError(MMS_CAP_MESSAGE);
      return;
    }
    setStaged((prev) => [...prev, { kind: "voice", file, durationMs }]);
  };

  /**
   * Round 53 — paste into the composer: images (and files) stage
   * through the existing attachment pipeline, exactly like picking
   * them from the attach menu — the staged chip, the MMS cap
   * refusal, and the send path are all shared. When the clipboard
   * holds BOTH an image and text (a copied web image usually
   * carries its URL as text too), the image wins: the text is not
   * pasted, or the draft would gain a bare URL next to the staged
   * image. A pasted screenshot has no file name — the staged chip
   * would render blank — so unnamed files get one in
   * `splitPastedFiles`. Round 69: notes take pastes too (the note
   * composer sends attachments through `saveNoteMedia`); a
   * disabled composer stages nothing.
   *
   * The DOM event is only the first arm: on Linux/Wayland
   * WebKitGTK hands the page an EMPTY `clipboardData.files` for a
   * clipboard image, so a GNOME screenshot pasted nothing. In the
   * Tauri app an empty file list therefore intercepts the paste
   * and reads the clipboard through Rust instead
   * (`readClipboardPaste` — arboard; see `clipboardPaste.ts`):
   * an image stages like any picked photo, and with no image the
   * text (the DOM event's, or Rust's when the event carried
   * none) is inserted at the caret by hand, so text paste keeps
   * working exactly as the native paste did. Outside Tauri (web
   * preview) the native text paste is untouched.
   */
  const handleComposerPaste = (
    e: React.ClipboardEvent<HTMLInputElement>,
  ) => {
    if (composerDisabled) return;
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      const { images, others } = splitPastedFiles(Array.from(files));
      if (images.length === 0 && others.length === 0) return;
      e.preventDefault();
      if (images.length > 0) stageFiles(images, "photo");
      if (others.length > 0) stageFiles(others, "file");
      return;
    }
    if (!isTauri()) return;
    e.preventDefault();
    const domText = e.clipboardData?.getData("text/plain") ?? "";
    const selectionStart = e.currentTarget.selectionStart;
    const selectionEnd = e.currentTarget.selectionEnd;
    void (async () => {
      try {
        const paste = await readClipboardPaste();
        if (paste.image !== null) {
          stageFiles([paste.image], "photo");
          return;
        }
        const text = domText !== "" ? domText : (paste.text ?? "");
        if (text === "") return;
        let caret = 0;
        setDraft((prev) => {
          const inserted = insertPastedText(
            prev,
            selectionStart,
            selectionEnd,
            text,
          );
          caret = inserted.caret;
          return inserted.value;
        });
        window.requestAnimationFrame(() => {
          inputRef.current?.setSelectionRange(caret, caret);
        });
      } catch (err) {
        // An image is on the clipboard but cannot be served
        // (undecodable, over the cap): show the words, paste
        // nothing — the accompanying text must not land instead.
        setStageError(
          err instanceof Error
            ? err.message
            : "Couldn't paste that image — try the attach menu instead.",
        );
      }
    })();
  };

  /**
   * Round 57 — drag-and-drop onto the thread: a file dragged over
   * the conversation (from the file manager, say) drops into the
   * composer's staged attachments, exactly like picking it from
   * the attach menu or pasting it — the same split, the same
   * staging, the same send path. Files, not just images: whatever
   * the picker accepts. A plain DOM drop (not a Tauri drag-drop
   * event): the drop hands over real `File` objects, so no file
   * has to be read back from a path and no scope changes.
   *
   * Only file drags are claimed: the drag-over lets a text drag
   * through untouched (dropping text into the input still pastes
   * it), and a drop with no files does nothing. The same guard as
   * paste — a disabled composer stages nothing (round 69: notes
   * take drops too). Dropping onto the thread while no conversation
   * is open is impossible (the empty pane has no drop target).
   *
   * Round 62, item 15 — the DOM path above is the FALLBACK (web
   * preview, and any platform whose webview hands over real
   * `File`s). In the Tauri app it never fires: Tauri's drag-drop
   * handler is enabled by default, so Tauri claims every drop and
   * emits a `DragDropEvent` with paths instead — see the effect
   * below `handleThreadDrop`, which reads those paths back through
   * `read_dropped_file` and stages them the same way. (And on
   * Linux the DOM path could not work even with the handler off:
   * WebKitGTK 2.50.3+ hands the page `files=0` and only
   * `text/uri-list` for an OS file drag.)
   */
  const handleThreadDragOver = (e: React.DragEvent) => {
    if (composerDisabled) return;
    if (!dragCarriesFiles(Array.from(e.dataTransfer.types))) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleThreadDrop = (e: React.DragEvent) => {
    if (composerDisabled) return;
    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    const { images, others } = splitPastedFiles(Array.from(files));
    if (images.length > 0) stageFiles(images, "photo");
    if (others.length > 0) stageFiles(others, "file");
  };

  /**
   * Anchor the bubble popup to a bubble's viewport rect. `reactionsOnly`
   * shows just the quick-reaction row (the hover strip's emoji button);
   * otherwise the full menu. Always opens — the hover buttons are exempt
   * from the popup's pointerdown-close, so a second click re-opens the
   * same popup instead of flickering it shut and open again.
   */
  const anchorPopup = (
    message: Message,
    el: HTMLElement,
    reactionsOnly: boolean,
  ) => {
    const rect = el.getBoundingClientRect();
    setPickerQuery("");
    setPopup({
      messageId: message.id,
      x: message.isOutgoing ? rect.right : rect.left,
      y: rect.bottom,
      outgoing: message.isOutgoing,
      picker: false,
      reactionsOnly,
    });
  };

  /** Bubble click: toggle the full menu for this message. */
  const openPopup = (message: Message, el: HTMLElement) => {
    if (popup?.messageId === message.id) {
      setPopup(null);
      return;
    }
    anchorPopup(message, el, false);
  };

  /** Hover strip's 3-dots: open the full menu for this message. */
  const openMenuPopup = (message: Message, el: HTMLElement) => {
    anchorPopup(message, el, false);
  };

  /** Hover strip's emoji button: open the quick-reaction row only. */
  const openReactionsPopup = (message: Message, el: HTMLElement) => {
    anchorPopup(message, el, true);
  };

  /**
   * Bubble tap: a failed send retries (like the phone) — but only for
   * messages this session sent, which have a client key to retry with.
   * A failed message from the phone (or an earlier session) opens the
   * menu as usual. A message still sending has no phone id yet, so
   * there is nothing to react to, reply to, or pin — the tap does
   * nothing until the ack lands.
   */
  const handleBubbleClick = (message: Message, el: HTMLElement) => {
    if (
      message.isOutgoing &&
      message.status === "failed" &&
      retryableIds.has(message.id)
    ) {
      setPopup(null);
      onRetrySend(message.id);
      return;
    }
    if (message.id.startsWith("local-") && message.status === "sending") {
      return;
    }
    openPopup(message, el);
  };

  const pickReaction = (messageId: string, emoji: string) => {
    // A no-op tap (someone else's same emoji, round 54) records
    // nothing and leaves the picker open — the user can still pick
    // a different emoji.
    if (!onReact(conversation.id, messageId, emoji)) return;
    setRecents((prev) => {
      const next = [emoji, ...prev.filter((e) => e !== emoji)].slice(0, 6);
      saveJson(RECENT_REACTIONS_KEY, next);
      return next;
    });
    setPopup(null);
  };

  const copyMessage = async (body: string) => {
    try {
      await navigator.clipboard.writeText(body);
    } catch {
      // Clipboard API unavailable — fall back to the execCommand path.
      const area = document.createElement("textarea");
      area.value = body;
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
    }
    setPopup(null);
  };

  // Copies the code and flips the pill to "Copied" for a beat (desktop has
  // no toast; the pill itself is the confirmation, like mobile's toast).
  const copyOtp = async (messageId: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const area = document.createElement("textarea");
      area.value = code;
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
    }
    setCopiedOtpId(messageId);
    if (otpCopyTimerRef.current !== null) {
      window.clearTimeout(otpCopyTimerRef.current);
    }
    otpCopyTimerRef.current = window.setTimeout(() => setCopiedOtpId(null), 1500);
  };

  const startReply = (message: Message) => {
    setReplyTo({
      messageId: message.id,
      sender: message.isOutgoing
        ? "You"
        : (message.senderName ?? conversation.title),
      // An attachment-only message has no text to quote — the kind label
      // stands in, like mobile's attachment labels.
      body: messageTextFallback(message),
    });
    setPopup(null);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  // Round 36: edit a note entry in the composer — the draft takes
  // the entry's text, and send() saves the edit. The pre-edit draft
  // restores if the edit is cancelled. Round 69: an edit is
  // text-only, so starting one in note mode drops anything staged
  // (it cannot ride along with the edit).
  const startEdit = (message: Message) => {
    preEditDraftRef.current = draft;
    if (isNote) {
      setStaged([]);
    } else {
      // E2E edit is text-only: stash the staged items + reply
      // target so save/cancel can put them back untouched.
      preEditStagedRef.current = staged;
      preEditReplyRef.current = replyTo;
      setStaged([]);
      setReplyTo(null);
      setPickerOpen(false);
      setAttachOpen(false);
    }
    setEditingMessage(message);
    setEditError(null);
    setDraft(message.body);
    setPopup(null);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const cancelEdit = () => {
    setEditingMessage(null);
    setEditError(null);
    setDraft(preEditDraftRef.current ?? "");
    if (!isNote) {
      setStaged(preEditStagedRef.current ?? []);
      setReplyTo(preEditReplyRef.current);
    }
    preEditDraftRef.current = null;
    preEditStagedRef.current = null;
    preEditReplyRef.current = null;
  };

  const startForward = (message: Message) => {
    setForwardMessage(message);
    setPopup(null);
  };

  const forwardTo = (targetId: string) => {
    if (!forwardMessage) return;
    onForward(
      targetId,
      forwardMessage.body,
      forwardMessage.attachment,
    );
    setForwardMessage(null);
    // Like mobile, forwarding opens the target thread.
    onOpenConversation(targetId);
  };

  // Pinning needs no confirm; unpinning does (like mobile). One pin per
  // conversation — pinning another message replaces the current pin.
  // The pin writes through to the phone (App owns the map); a refusal
  // reverts it there.
  const togglePin = (message: Message) => {
    setPopup(null);
    if (pinnedByConversation[conversation.id]?.messageId === message.id) {
      setPendingUnpin(true);
    } else {
      onPinMessage(conversation.id, message.id);
    }
  };

  const unpin = () => {
    onUnpinMessage(conversation.id);
    setPendingUnpin(false);
  };

  const confirmDelete = async (scope: DeleteMessageScope) => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    const result = await onDeleteMessage(
      conversation.id,
      pendingDelete.id,
      scope,
    );
    setDeleting(false);
    if (!result.ok) {
      // The dialog stays open with the reason — the message is
      // back in the thread (App reverted the optimistic removal).
      setDeleteError(result.message);
      return;
    }
    setPendingDelete(null);
  };

  // Jump to a message by id — scroll it into view and briefly
  // highlight it. Used by the pinned banner and by tapping a reply
  // quote (the quote carries the original's id in
  // `replyToMessageId`). When the original sits in the loaded list
  // but outside the mounted window, the window slides to center it
  // and the layout effect completes the jump once it mounts; when
  // it is not in the loaded list at all, nothing happens (no crash).
  const jumpToMessageId = (id: string) => {
    const plan = planJumpToMessage(
      id,
      visibleMessages.map((m) => m.id),
      effectiveStart,
      effectiveEnd,
      MAX_WINDOW,
    );
    if (plan.action === "none") return;
    if (plan.action === "slide") {
      pendingJumpRef.current = plan.id;
      scrollAdjustRef.current = { kind: "hold" };
      setRenderWindow({
        id: conversation?.id ?? null,
        start: plan.start,
        end: plan.end,
      });
      return;
    }
    const el = document.getElementById(`message-${plan.id}`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    setHighlightedId(plan.id);
    if (highlightTimer.current !== null) {
      window.clearTimeout(highlightTimer.current);
    }
    highlightTimer.current = window.setTimeout(
      () => setHighlightedId(null),
      1500,
    );
  };

  const jumpToPinned = (message: Message) => {
    jumpToMessageId(message.id);
  };

  const lastOutgoing = [...messages].reverse().find((m) => m.isOutgoing);
  // The header avatar: a 1:1 photo when one is cached; group threads
  // show the group glyph, like the phone (a custom group photo would
  // win on the phone, but group photos don't sync yet).
  // `threadAddress` above is the same address, computed before the
  // early return for the request effect; this one is for render.
  const headerAvatar =
    threadAddress !== null ? (avatarFor?.(threadAddress) ?? null) : null;
  const showMic = draft.trim().length === 0 && !editingE2e;
  const popupMessage = popup
    ? messages.find((m) => m.id === popup.messageId)
    : undefined;
  // Round 54 — who reacted, for the picker header ("❤️ by Curt",
  // "❤️ by you", null when the owner is unknown). Reuses the
  // existing `resolveContactName` prop (the engine's directory).
  // Round 56 — only the "by …" suffix here: the header renders the
  // emoji as its own big mark, so the emoji (`popupMessage.reaction`)
  // and the name are separate spans in the JSX below.
  const popupReactedBy =
    popupMessage !== undefined
      ? reactionByName(
          popupMessage.reactionBy,
          popupMessage.reactionIsOwn,
          resolveContactName ?? (() => null),
        )
      : null;
  const popupPinned =
    conversation !== null &&
    popupMessage !== undefined &&
    pinnedByConversation[conversation.id]?.messageId === popupMessage.id;

  // The quick-reaction row, shared by the full menu and the
  // reactions-only popup (the hover strip's emoji button) — one
  // implementation, not two. The + opens the full grid and keeps the
  // anchor's mode, so Back returns to whichever popup opened it.
  const renderReactionsRow = (anchor: PopupAnchor, target: Message) => (
    <div className="bubble-menu-reactions">
      {quickReactionEmojis(recents).map((emoji) => (
        <button
          key={emoji}
          type="button"
          // Only the user's own reaction highlights: a peer's badge
          // must never read as selected (round 54).
          className={`quick-reaction${target.reaction === emoji && target.reactionIsOwn === true ? " active" : ""}`}
          onClick={() => pickReaction(target.id, emoji)}
          aria-label={`React ${emoji}`}
        >
          {emoji}
        </button>
      ))}
      <button
        type="button"
        className="quick-reaction more"
        onClick={() => setPopup({ ...anchor, picker: true })}
        aria-label="More reactions"
      >
        +
      </button>
    </div>
  );

  // Forwarding a media message forwards the text only: re-sending the
  // media bytes is a separate feature, not Slice 4. A media message
  // with no text has nothing sendable, so the dialog says so instead
  // of showing the target list.
  const forwardHasMedia =
    forwardMessage !== null &&
    (forwardMessage.attachment !== undefined ||
      (forwardMessage.syncAttachments?.length ?? 0) > 0);
  const forwardBlocked =
    forwardMessage !== null &&
    forwardHasMedia &&
    forwardMessage.body.trim() === "";
  const forwardTextOnly =
    forwardMessage !== null &&
    forwardHasMedia &&
    forwardMessage.body.trim() !== "";

  // Round 66 — this thread's live typists, worded exactly like the
  // phone ("Alice is typing" / "Alice, Bob are typing"). A plain
  // derivation, not a hook, so it sits here with the other derived
  // values just above the render. Notes never type (no typing
  // frames arrive for a note row), and a null conversation has no
  // typists — both read as no indicator.
  //
  // Round 71, group UI — the typists' addresses too: groups show
  // each typer's avatar to the left of the dots bubble (one typer
  // → one avatar, several → overlapping), while 1:1 keeps the plain
  // dots with no avatar.
  const typingSenders =
    conversation !== null && !isNote
      ? (typingByConversation?.[conversation.id] ?? [])
      : [];
  const typingText =
    conversation !== null && !isNote
      ? formatTypingText(
          resolveTypingNames(
            conversation,
            typingSenders,
            resolveContactName,
          ),
        )
      : null;

  return (
    <div
      className={`thread-pane${chatBackground?.kind === "image" ? " has-bg-image" : ""}`}
      style={paneBackgroundStyle as React.CSSProperties | undefined}
      onDragOver={handleThreadDragOver}
      onDrop={handleThreadDrop}
    >
      {/* Round 72 (overlay fix) — the top bar (header + search) is an
          absolute overlay over the message list (see .thread-top-bar):
          bubbles scroll underneath it and dissolve into its
          gradient scrim feather (no blur/glass). */}
      <div className="thread-top-bar" ref={topBarRef}>
      <header className="thread-header">
        {showAvatars && (
          <Avatar
            title={conversation.title}
            size={40}
            glyph={
              conversation.isGroup ? (
                <NewGroupIcon size={22} />
              ) : undefined
            }
            note={conversation.isNote}
            photoSrc={headerAvatar?.src ?? null}
            photoPath={headerAvatar?.path ?? null}
            photoVersion={headerAvatar?.version ?? null}
            unknown={conversation.isContact === false}
          />
        )}
        {/* Round 69, item 3(c) — the header name opens the Details
            column (mobile round 67, item 12): the whole name block
            is a button, opening — never toggling — details, so a tap
            while details are already open is a no-op. The button
            keeps the text layout exactly (see
            `.thread-header-text-button` in theme.css). Round 71,
            group UI — in a GROUP the name opens the rename dialog
            instead (any member can rename the group; the name syncs
            to everyone). Details stays reachable from the MoreVert
            button below. */}
        <button
          type="button"
          className="thread-header-text thread-header-text-button"
          onClick={() => {
            if (conversation.isGroup && onRenameConversation) {
              setRenameValue(conversation.customName ?? "");
              setRenameError(null);
              setRenameOpen(true);
              return;
            }
            if (onOpenDetail) onOpenDetail();
            else onToggleDetail();
          }}
          aria-label={
            conversation.isGroup
              ? `Rename group ${conversation.title}`
              : `Open details for ${conversation.title}`
          }
          title={conversation.isGroup ? "Rename group" : "Open details"}
        >
          <span className="thread-title">{conversation.title}</span>
          {headerPresenceStatus !== null ? (
            <span
              className={`thread-subtitle thread-presence${headerPresenceStatus.active ? " thread-presence-active" : ""}`}
            >
              <span
                className="thread-presence-dot"
                aria-hidden="true"
              />
              {headerPresenceStatus.text}
            </span>
          ) : (
            threadSubtitle !== null && (
              <span className="thread-subtitle">{threadSubtitle}</span>
            )
          )}
        </button>
        <div className="thread-header-actions">
          <button
            type="button"
            className="icon-button"
            onClick={() => {
              setSearchOpen((v) => !v);
              setSearchQuery("");
              window.setTimeout(() => searchInputRef.current?.focus(), 0);
            }}
            aria-label="Search this conversation"
            title="Search this conversation"
          >
            <SearchIcon size={22} />
          </button>
          {/* Start an outgoing call for the open 1:1 (the large
              popup). Groups and notes have no call button at all
              — there is no single party to call; a 1:1 thread
              with no address keeps the button disabled. */}
          {!isNote && !conversation.isGroup && (
          <button
            type="button"
            className="icon-button"
            onClick={() => {
              if (conversation === null || threadAddress === null) return;
              const party: CallParty = {
                conversationId: conversation.id,
                displayName: conversation.title,
                phoneNumber: threadAddress,
                avatar: avatarFor?.(threadAddress) ?? null,
              };
              // App-owned when present (the engine's dial path);
              // otherwise just the popup (browser preview).
              if (onCall) onCall(party);
              else startOutgoingCall(party);
            }}
            disabled={conversation === null || threadAddress === null}
            aria-label={
              liveCallDismissed &&
              conversation !== null &&
              threadAddress !== null
                ? "Show call"
                : "Call"
            }
            title={
              liveCallDismissed &&
              conversation !== null &&
              threadAddress !== null
                ? "Show call"
                : threadAddress === null
                    ? "No phone number to call"
                    : "Call"
            }
          >
            <PhoneIcon size={22} />
          </button>
          )}
          <button
            type="button"
            className={`icon-button${detailOpen ? " active" : ""}`}
            onClick={onToggleDetail}
            aria-label={detailOpen ? "Hide details" : "Show details"}
            aria-pressed={detailOpen}
            title={detailOpen ? "Hide details" : "Show details"}
          >
            <MoreVertIcon size={22} />
          </button>
        </div>
      </header>

      {searchOpen && (
        <div className="thread-search">
          <SearchIcon size={18} />
          <input
            ref={searchInputRef}
            type="search"
            className="thread-search-input"
            placeholder="Search this conversation"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.currentTarget.value)}
            aria-label="Search this conversation"
          />
          {searchQuery.trim() && (
            <span className="thread-search-count">
              {visibleMessages.length} match{visibleMessages.length === 1 ? "" : "es"}
            </span>
          )}
          <button
            type="button"
            className="thread-search-close"
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery("");
            }}
            aria-label="Close search"
          >
            ×
          </button>
        </div>
      )}
      </div>

      <div className="message-list-wrap">
        {/* Pinned-message banner, like mobile: a rounded brand-blue bubble
            floating over the top of the list (the first message peeks out
            from behind it). Tap jumps to the message, X unpins (with a
            confirm). It slides up into place when pinned and flies up out
            when unpinned — `shownPinned` keeps the last pinned message
            drawn through the exit animation. Hidden while searching. */}
        {shownPinned && (
          <div
            ref={bannerRef}
            className={`pinned-banner${pinExiting ? " exiting" : ""}`}
            // Round 72 (overlay fix) — the banner floats over the list
            // below the top overlay bar, not at the pane's top edge.
            style={{ top: topBarHeight + 4 }}
            onClick={() => jumpToPinned(shownPinned.message)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                jumpToPinned(shownPinned.message);
              }
            }}
            role="button"
            tabIndex={0}
            title="Jump to pinned message"
          >
            <div className="pinned-banner-body">
              <div className="pinned-banner-sender-row">
                <span className="pinned-banner-sender">
                  {shownPinned.message.isOutgoing
                    ? "You"
                    : (shownPinned.message.senderName ?? conversation.title)}
                </span>
                <button
                  type="button"
                  className="pinned-banner-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPendingUnpin(true);
                  }}
                  aria-label="Unpin message"
                  title="Unpin message"
                >
                  <CloseCircleIcon size={24} />
                </button>
              </div>
              <div className="pinned-banner-preview-row">
                <span className="pinned-banner-text">
                  {messageTextFallback(shownPinned.message)}
                </span>
                <span className="pinned-banner-date">
                  Pinned ·{" "}
                  {(() => {
                    const at = new Date(
                      shownPinned.pinnedAt || shownPinned.message.timestamp,
                    );
                    return `${at.getMonth() + 1}/${at.getDate()} at ${formatTime(at)}`;
                  })()}
                </span>
              </div>
            </div>
          </div>
        )}

        <div
          className="message-list"
          ref={listRef}
          // Round 72 (overlay fix) — pad clear of the overlay bars by
          // their measured heights (+ the list's own 16px gap), so the
          // first/last messages are never hidden underneath them.
          style={{
            paddingTop: topBarHeight + 16,
            paddingBottom: bottomBarHeight + 16,
          }}
        >
        <div className="message-list-content">
        {visibleMessages.length === 0 && searchQuery.trim() && (
          <div className="empty-state">
            <p className="empty-title">No matches</p>
            <p className="empty-body">
              Nothing in this conversation matches that search.
            </p>
          </div>
        )}
        {windowedMessages.map((rawMessage, index) => {
          // Image grouping: a collapsed group's non-leader members
          // render nothing (a hidden anchor keeps jump-to-message
          // landing at the stack); the leader renders the stack —
          // first image only, with the LAST member's time/status.
          const imageGroup = imageGroups.get(rawMessage.id);
          const isGroupLeader =
            imageGroup !== undefined &&
            imageGroup.messageIds[0] === rawMessage.id;
          const groupCollapsed =
            imageGroup !== undefined &&
            !expandedImageGroups.has(imageGroup.key);
          const groupExpanded =
            imageGroup !== undefined && !groupCollapsed;
          const groupPosition = imageGroup
            ? imageGroup.messageIds.indexOf(rawMessage.id)
            : 0;
          // A standard multi-photo MMS is ONE message carrying
          // every photo: its extra photos animate per attachment
          // below, so the row itself must not animate too (the
          // leader row never does — that is why standard groups
          // opened fast while separate-message HD groups spilled
          // phased, Kristin 2026-12-04).
          const groupMultiAttachment =
            imageGroup !== undefined &&
            (rawMessage.syncAttachments ?? []).length > 1;
          // Round 42: the day separator + E2E notice pills above
          // this bubble (separator first, then notices, then the
          // bubble). The row carries `data-timestamp` so the
          // floating pill can find the topmost visible message.
          const prefix = threadPrefixes.byMessageId.get(rawMessage.id);
          const prefixRows = prefix?.map((row, i) =>
            renderPrefixRow(row, `${rawMessage.id}-p${i}`),
          );
          // Sticker-pack transfer: the acting leader renders the
          // one pack bubble; every other chunk message renders
          // nothing (a hidden anchor keeps jump-to-message
          // landing at the bubble, like the image stack).
          const stickerPack = stickerPackTransfers.get(rawMessage.id);
          const isPackLeader =
            stickerPack !== undefined &&
            packActingLeaderIds.has(rawMessage.id);
          if (stickerPack !== undefined && !isPackLeader) {
            return (
              <Fragment key={rawMessage.id}>
                {prefixRows}
                <div
                  id={`message-${rawMessage.id}`}
                  data-timestamp={rawMessage.timestamp}
                  className="image-group-hidden-anchor"
                  aria-hidden="true"
                />
              </Fragment>
            );
          }
          // Receiving-card expiry (mobile parity, all kinds): an
          // incoming incomplete transfer with no new chunk for
          // 24h hides entirely — the leader renders the same
          // hidden anchor as its collapsed chunks (no bubble, no
          // row chrome, jump-to-message still lands here), and a
          // late chunk moves the clock and revives the card.
          if (
            isPackLeader &&
            stickerPack !== undefined &&
            isReceivingCardExpired(stickerPack.transfer, Date.now())
          ) {
            return (
              <Fragment key={rawMessage.id}>
                {prefixRows}
                <div
                  id={`message-${rawMessage.id}`}
                  data-timestamp={rawMessage.timestamp}
                  className="image-group-hidden-anchor"
                  aria-hidden="true"
                />
              </Fragment>
            );
          }
          if (groupCollapsed && !isGroupLeader) {
            return (
              <Fragment key={rawMessage.id}>
                {prefixRows}
                <div
                  id={`message-${rawMessage.id}`}
                  data-timestamp={rawMessage.timestamp}
                  className="image-group-hidden-anchor"
                  aria-hidden="true"
                />
              </Fragment>
            );
          }
          // HD members are transfer leaders: the group's last
          // VISIBLE end is the last transfer's last chunk, not
          // its leader — judging time/status from the leader
          // (with hidden chunks after it) lost the timestamp /
          // Delivered on a sent stack (Kristin 2026-12-04).
          const groupLastEffectiveId =
            groupCollapsed && isGroupLeader && imageGroup
              ? (imageGroup.images[imageGroup.images.length - 1]
                  .chunkedTransfer?.lastMessageId ?? imageGroup.lastMessageId)
              : undefined;
          const groupLastIndex =
            groupLastEffectiveId !== undefined
              ? windowedMessages.findIndex(
                  (m) => m.id === groupLastEffectiveId,
                )
              : -1;
          const nextAfterGroup =
            groupLastIndex >= 0
              ? windowedMessages
                  .slice(groupLastIndex + 1)
                  .find(
                    (m) =>
                      !(
                        stickerPackTransfers.has(m.id) &&
                        !packActingLeaderIds.has(m.id)
                      ) &&
                      imageGroups.get(m.id)?.key !== imageGroup?.key,
                  )
              : undefined;
          const groupLastMessage =
            groupLastIndex >= 0
              ? windowedMessages[groupLastIndex]
              : undefined;
          // The pack bubble carries its LAST chunk's time/status
          // (the leader is just where it renders).
          const packLastMessage =
            isPackLeader && stickerPack !== undefined
              ? messages.find(
                  (m) => m.id === stickerPack.transfer.lastMessageId,
                )
              : undefined;
          const message: Message =
            groupCollapsed && isGroupLeader && imageGroup
              ? {
                  ...rawMessage,
                  timestamp:
                    groupLastMessage?.timestamp ?? rawMessage.timestamp,
                  status: groupLastMessage?.status ?? rawMessage.status,
                  readAt: groupLastMessage?.readAt ?? rawMessage.readAt,
                  encrypted:
                    groupLastMessage?.encrypted ?? rawMessage.encrypted,
                  syncAttachments:
                    imageGroup.images[0].attachment !== null
                      ? [imageGroup.images[0].attachment]
                      : rawMessage.syncAttachments,
                  attachment:
                    imageGroup.images[0].attachment !== null
                      ? undefined
                      : rawMessage.attachment,
                }
              : packLastMessage !== undefined
                ? {
                    ...rawMessage,
                    timestamp: packLastMessage.timestamp,
                    status: packLastMessage.status,
                    readAt: packLastMessage.readAt,
                    encrypted: packLastMessage.encrypted,
                  }
                : rawMessage;
          // E2E (§6.5): an undecryptable message renders as a
          // centered notice-style row, not a bubble — its body is
          // empty (the hub never sends the ciphertext) and there is
          // nothing to copy, react to, or retry. Tapping it does
          // nothing in v1 (the hub already re-probed
          // automatically). It keeps its `message-<id>` anchor so
          // jump-to-message still lands on it.
          // A complete chunked transfer with a decrypt-failed
          // part is the same row: the bytes can never reassemble,
          // so no bubble, no Loading, no retry (all kinds).
          if (
            message.decryptFailed ||
            (isPackLeader &&
              stickerPack !== undefined &&
              stickerPack.transfer.complete &&
              stickerPack.transfer.decryptFailed)
          ) {
            return (
              <Fragment key={message.id}>
                {prefixRows}
                <div
                  id={`message-${message.id}`}
                  data-timestamp={message.timestamp}
                  className="message-row decrypt-failed-row"
                >
                  <span className="decrypt-failed-text">
                    {DECRYPT_FAILED_TEXT}
                  </span>
                </div>
              </Fragment>
            );
          }
          // Group sender runs (round 73): the name shows only on the
          // FIRST message of a consecutive run from a sender, the
          // avatar only on the LAST. The flags come from the rendered
          // window, so a missing neighbour (window edge) counts as a
          // run boundary. A decrypt-failed message already returned
          // above as a notice row — it never reaches a bubble.
          const runFlags = groupRunFlags(windowedMessages, index);
          // A collapsed stack carries the run's avatar (bottom-left)
          // even though the leader is not the run's last bubble.
          const run =
            (groupCollapsed && isGroupLeader) || isPackLeader
              ? { ...runFlags, lastInRun: true }
              : runFlags;
          // Round 73, item 3 — the timestamp run rule (mobile's
          // rule, ported): the time shows only on the LAST bubble
          // of a run from one sender. Computed over the rendered
          // window, like `groupRuns` above: a missing next
          // neighbour (window edge) counts as a run boundary.
          // A collapsed stack is judged from its LAST photo
          // against the message after the whole group: a
          // same-sender text/emoji right after it takes the
          // time, the stack pill shows none.
          const lastOfRun =
            groupCollapsed && isGroupLeader && imageGroup
              ? isImageGroupLastOfRun(
                  groupLastMessage ?? rawMessage,
                  nextAfterGroup,
                )
              : isPackLeader ||
                isLastOfRun(rawMessage, windowedMessages[index + 1]);
          // Round 17 — a message that is only emoji (1–3) renders big
          // with no bubble background; the timestamp stays below the
          // emoji. Media messages never take the big-emoji path (mobile
          // renders them through its media bubble instead).
          const bigEmoji =
            message.attachment === undefined &&
            isEmojiOnlyMessage(message.body);
          // Round 48 — the plain-outgoing bubble color (green): an
          // outgoing message that is NOT end-to-end encrypted.
          // Notes are encrypted by definition, but their entries
          // never carry the flag — `isNote` excludes them (a green
          // note entry would be wrong). Big-emoji and stickers float
          // on the thread background with no bubble color at all.
          const bubblePlain =
            !isNote &&
            message.isOutgoing &&
            !message.encrypted &&
            !bigEmoji &&
            message.attachment?.kind !== "sticker";
          // Visual media from either source: the local attachment (the
          // optimistic row of a desktop send) or synced MMS attachments
          // (images/video — audio and files keep the normal bubble, like
          // mobile's player/file rows). A reconciled row carries no local
          // attachment, so without this the media renders inside the
          // plain blue bubble instead of mobile's bare media bubble.
          const hasSyncedVisualMedia = (message.syncAttachments ?? []).some(
            (a) =>
              a.mimeType.startsWith("image/") ||
              a.mimeType.startsWith("video/") ||
              a.mimeType === "application/x-tgsticker" ||
              (a.fileName ?? "").toLowerCase().endsWith(".tgs"),
          );
          const hasVisualMedia =
            (message.attachment !== undefined &&
              message.attachment.kind !== "file") ||
            hasSyncedVisualMedia ||
            (isPackLeader && stickerPack?.transfer.kind !== "pack");
          // A synced attachment is a sticker when App classified it
          // after download (`stickerIds`) or the metadata already
          // says so (phone-rendered 512px sticker, `sticker-` file
          // name) — either way it renders like a local sticker:
          // 240×240, square, no bubble radius.
          const isSyncedSticker = (a: SyncAttachment) =>
            stickerIds.has(a.id) || isStickerAttachment(a, message.body);
          const isStickerMessage =
            message.attachment?.kind === "sticker" ||
            (message.syncAttachments ?? []).some(isSyncedSticker) ||
            // A chunked single sticker renders through the pack
            // bubble; it is still a sticker — no bubble
            // background (Kristin 2026-12-03).
            (isPackLeader && stickerPack?.transfer.kind === "sticker");
          const hasMedia =
            message.attachment !== undefined || hasSyncedVisualMedia;
          const hasCaption = message.body.trim().length > 0;
          // A Signal-origin pack offer is a card, never a
          // linkified URL bubble or a link-preview fetch.
          const signalPack =
            message.attachment === undefined &&
            (message.syncAttachments ?? []).length === 0
              ? parseSignalPackMessage(message.body)
              : null;
          // The phone stores a voice message's body as its label
          // ("🎤 0:03") — the player already shows the duration, so
          // the label line under it would repeat it. Suppress the
          // body line for audio messages whose body is just that
          // label; a real caption on an audio file still shows, and
          // the conversation list still shows the label.
          const hasAudioMedia = (message.syncAttachments ?? []).some((a) =>
            a.mimeType.startsWith("audio/"),
          );
          const isVoiceLabel = /^🎤 \d+:\d{2}$/.test(message.body.trim());
          const showCaption = hasCaption && !(hasAudioMedia && isVoiceLabel);
          // Caption rule: a captioned non-sticker image's caption is
          // a bubble below the media; stickers keep the
          // surface-coloured caption. JOINED to the image (one
          // bubble, square image bottom) only for a single,
          // ungrouped image — multi-image messages and image groups
          // (collapsed stack or expanded) get regular text bubbles
          // below the media/group instead. A collapsed stack renders
          // every member's caption below it, in thread order, so
          // grouping captioned images never hides words.
          const captionedMediaBubble =
            showCaption && hasVisualMedia && !isStickerMessage;
          const visualMediaCount =
            (message.syncAttachments ?? []).filter(
              (a) =>
                a.mimeType.startsWith("image/") ||
                a.mimeType.startsWith("video/") ||
                a.mimeType === "application/x-tgsticker" ||
                (a.fileName ?? "").toLowerCase().endsWith(".tgs"),
            ).length +
            (message.attachment !== undefined &&
            message.attachment.kind !== "file"
              ? 1
              : 0);
          const groupCaptions =
            groupCollapsed && isGroupLeader && imageGroup
              ? imageGroup.captions
              : [];
          const joinedCaption =
            captionedMediaBubble &&
            imageGroup === undefined &&
            visualMediaCount === 1 &&
            // An emoji-only caption never joins: big, no fill,
            // below the fully rounded image (mobile mirror).
            !isEmojiOnlyMessage(message.body);
          const captionRendered =
            captionedMediaBubble || groupCaptions.length > 0;
          // The hover strip (copy / react / 3-dots): hidden while the
          // message is still sending, like the click that does nothing
          // then; copy only with text, react only with a phone id.
          const hover =
            signalPack !== null
              ? { ...hoverActionsFor(message), showCopy: false }
              : hoverActionsFor(message);
          // Round 69, item 3(a) — read receipts (mobile round 68):
          // a read last-outgoing message shows "Read 2:34 PM" (the
          // peer's FIRST-read time) INSTEAD of "time • Delivered" —
          // the read time is the news, and the sent time drops off
          // this line. It rides the same gate as Delivered (last
          // outgoing message of a burst), and a failed message never
          // shows it (a failed send was never read). A `read` status
          // with no time (older hub) falls back to the plain "Read"
          // label after the time, like Delivered.
          const effectiveLastId =
            groupCollapsed && isGroupLeader && imageGroup
              ? (imageGroup.images[imageGroup.images.length - 1]
                  .chunkedTransfer?.lastMessageId ??
                imageGroup.lastMessageId)
              : isPackLeader && stickerPack !== undefined
                ? stickerPack.transfer.lastMessageId
                : message.id;
          const showRead =
            message.isOutgoing &&
            effectiveLastId === lastOutgoing?.id &&
            isReadOutgoing(message);
          // GAP 10 — live "Read" from presence (mobile round 70a,
          // `ReadReceiptPolicy.liveReadApplies`): while the 1:1 peer
          // is presence-active ("Active now" in the header) and the
          // last outgoing message is encrypted + DELIVERED with no
          // durable readAt yet, the peer is viewing the thread, so
          // it has read the message — show "Read <now>" live. Same
          // display-copy trick as mobile: derived at render time
          // only, never written back; the durable readAt replaces
          // it once it lands. Rides the same last-outgoing gate as
          // the durable Read, and 1:1 only — `presenceStatus` is
          // already null for groups (presence is a 1:1 signal) and
          // the gate below says so explicitly. No read-receipts
          // toggle is folded in — the desktop has none (gap 12).
          // `presenceNowMs` is the clock: it ticks every 5 s while
          // active, so the label flips off when the window expires.
          const showLiveRead =
            !showRead &&
            conversation !== null &&
            !conversation.isGroup &&
            presenceStatus?.active === true &&
            message.isOutgoing &&
            effectiveLastId === lastOutgoing?.id &&
            message.encrypted &&
            message.status === "delivered" &&
            (message.readAt === undefined || message.readAt === null);
          const renderMeta = (overlay: boolean) => {
            // Round 73, item 3 — the timestamp run rule (mobile's
            // rule, ported): the time shows only on the LAST bubble
            // of a run from one sender — direction, sender, day,
            // and a 60 s gap all break a run (`lastOfRun`, computed
            // at map time over the rendered window). Read /
            // live-Read replaces the time on the last outgoing
            // message, which is always the last of its run, so the
            // replacement logic is untouched.
            const showTime = !showRead && !showLiveRead && lastOfRun;
            // A time or Read label precedes the " · " separators
            // below; a non-last bubble shows neither, so the
            // separators go with the time.
            const metaHasPrefix = showTime || showRead || showLiveRead;
            // A non-last bubble with no lock, no edit marker, and
            // no status renders NO meta line at all — return null
            // rather than an empty div: the bubble is a column
            // flex with a 2px gap, and the overlay variant carries
            // a dark pill background, so an empty div would leave
            // a gap on text bubbles and a blank chip on media
            // bubbles.
            // The lock rides the timestamp/meta line only — it
            // never creates a line of its own. A non-last bubble
            // of a run (no time, no status) shows no lone lock.
            const showStatus =
              message.isOutgoing &&
              (effectiveLastId === lastOutgoing?.id ||
                message.status === "failed");
            const hasMeta = showTime || message.edited || showStatus;
            if (!hasMeta) return null;
            return (
              <div className={`bubble-meta${overlay ? " overlay" : ""}`}>
                {showTime && formatTime(new Date(message.timestamp))}
                {message.edited && (
                  <span className="bubble-status">
                    {metaHasPrefix && " · "}
                    Edited
                  </span>
                )}
                {showStatus && (
                    <span
                      className={
                        message.status === "failed"
                          ? "bubble-status bubble-status-failed"
                          : "bubble-status"
                      }
                    >
                      {showRead
                        ? formatReadLabel(message.readAt as number)
                        : showLiveRead
                          ? formatReadLabel(presenceNowMs)
                          : (
                            <>
                              {metaHasPrefix && " · "}
                              {message.status === "failed" &&
                              retryableIds.has(message.id)
                                ? "Failed · Tap to retry"
                                : statusLabel(message.status)}
                            </>
                          )}
                    </span>
                  )}
                {/* E2E (§6.3): the lock on the timestamp/status
                    line of an encrypted message — sent and
                    received alike ("8:10 PM · Delivered 🔒").
                    Plain messages (MMS, attachments, the first
                    plain message) carry no lock. Notes are
                    encrypted by definition, but their entries
                    never carry the flag — `isNote` excludes them
                    (round 48) — so the gate renders the lock for
                    notes too (`message.encrypted || isNote`).
                    Text, media, and voice note entries all share
                    this meta line, so all three get the lock. On
                    the overlay variant the glyph inherits the
                    white scrim text color. */}
                {(message.encrypted || isNote) && (
                  <span
                    className="bubble-meta-lock"
                    title="End-to-end encrypted"
                    aria-label="End-to-end encrypted"
                  >
                    <EncryptedLockIcon size={7} />
                  </span>
                )}
                </div>
            );
          };
          // Caption-path fix (mobile mirror): a regular
          // (non-joined) caption is narrower than the media, so
          // the reaction chip anchors inside the caption bubble
          // instead of the wrap — wrap anchoring floated it far
          // right of a short caption.
          const captionAnchorsReaction = captionRendered && !joinedCaption;
          const reactionChip = message.reaction ? (
            <button
              type="button"
              className="reaction-chip"
              onClick={(e) => {
                e.stopPropagation();
                openReactionsPopup(message, e.currentTarget);
              }}
              aria-label="React to message"
              title="React"
            >
              {message.reaction}
            </button>
          ) : null;
          return (
          <Fragment key={message.id}>
            {prefixRows}
          <div
            id={`message-${message.id}`}
            data-timestamp={message.timestamp}
            className={`message-row${message.isOutgoing ? " outgoing" : " incoming"}${conversation?.isGroup && !isNote ? " in-group" : ""}${highlightedId === message.id ? " flash" : ""}${message.sendError ? " has-send-error" : ""}${groupExpanded ? " image-group-expanded" : ""}${groupExpanded && (groupPosition === 0 || groupMultiAttachment) ? " image-group-expanded-leader" : ""}${groupCollapsed && isGroupLeader && imageGroup && arrivingStackKey === imageGroup.key ? " image-stack-arriving" : ""}`}
            style={
              groupExpanded
                ? {
                    animationDelay: `${Math.min(groupPosition, 5) * 90}ms`,
                  }
                : undefined
            }
          >
            <div className="message-row-bubble-wrap">
              <div
                className={`bubble${bigEmoji ? " big-emoji" : ""}${hasVisualMedia ? " bubble-media" : ""}${isStickerMessage ? " bubble-sticker" : ""}${bubblePlain ? " bubble-plain" : ""}${groupCollapsed && isGroupLeader ? " image-stack-bubble" : ""}${!message.isOutgoing && hasVisualMedia ? " has-image-save" : ""}`}
                onClick={(e) => {
                  // A collapsed stack expands on click — no bubble
                  // menu, no lightbox, until it is expanded.
                  if (groupCollapsed && isGroupLeader && imageGroup) {
                    expandImageGroup(imageGroup);
                    return;
                  }
                  handleBubbleClick(message, e.currentTarget);
                }}
              >
                {/* Round 73, group UI — the sender's name above the
                    FIRST bubble of a consecutive run from that sender
                    (mobile round 61). `senderName` is set at map time
                    but never persisted, so DB-loaded messages have
                    none — the name is resolved at render time, like
                    the avatar below, which also picks up contact
                    renames. The group + incoming gate is load-bearing:
                    without it the fallback would put a name line on
                    1:1 threads too (their `senderName` is undefined
                    but the directory still resolves the peer). */}
                {conversation?.isGroup &&
                  !message.isOutgoing &&
                  message.address !== undefined &&
                  message.address !== "" &&
                  run.firstInRun && (
                    <div className="bubble-sender">
                      {message.senderName ??
                        resolveContactName?.(message.address) ??
                        formatPhoneNumberForDisplay(message.address)}
                    </div>
                  )}
                {message.replyTo && (
                  <div
                    className="bubble-quote"
                    role="button"
                    title="Jump to original message"
                    onClick={(e) => {
                      // The quote is its own clickable region: stop
                      // the click reaching the bubble (which would
                      // open the popup) and jump to the original
                      // message. A quote without an original id, or
                      // whose original is not loaded, does nothing.
                      e.stopPropagation();
                      if (message.replyToMessageId) {
                        jumpToMessageId(message.replyToMessageId);
                      }
                    }}
                  >
                    {message.replyTo.sender !== "" && (
                      <div className="bubble-quote-sender">{message.replyTo.sender}</div>
                    )}
                    <div className="bubble-quote-body">
                      {hideSignalPackLink(message.replyTo.body)}
                    </div>
                  </div>
                )}
                {/* GIFs animate natively in the webview <img> (mobile needs
                    a GIF decoder; the browser does not). Stickers are the
                    bundled Twemoji SVG, vector-crisp at the 240px thread
                    size (mobile renders the same SVG at 512px, round 16).
                    Photos (the optimistic row of a media send, or the
                    preview mock) render from a Blob URL the same way.
                    `draggable={false}` (plus `-webkit-user-drag: none` in
                    CSS): images are draggable by default, and the webview
                    starts a drag on mousedown + a pixel of movement — which
                    swallows the click, so tapping a GIF/sticker never
                    opened the bubble popup and it could not be reacted to. */}
                <div
                  className="bubble-media-wrap"
                  onClickCapture={(e) => {
                    // Collapsed stack: any tap inside (the front
                    // image would open the lightbox) expands instead.
                    // The save-all button stops propagation itself.
                    if (groupCollapsed && isGroupLeader && imageGroup) {
                      e.stopPropagation();
                      expandImageGroup(imageGroup);
                    }
                  }}
                >
                {groupCollapsed && isGroupLeader && imageGroup && (
                  <>
                    {/* Stack layers behind the front image: up to
                        MAX_STACK_LAYERS total, the rest hide (the
                        pill still counts them all). Decorative —
                        no clicks, no save icons. */}
                    {imageGroup.images
                      .slice(1, MAX_STACK_LAYERS)
                      .map((image, layerIndex) => (
                        <div
                          key={`${image.messageId}-${layerIndex}`}
                          className="image-stack-layer"
                          style={
                            {
                              "--stack-i": layerIndex + 1,
                              zIndex: MAX_STACK_LAYERS - layerIndex,
                            } as React.CSSProperties
                          }
                          aria-hidden="true"
                        >
                          {image.chunkedTransfer !== undefined ? (
                            <ChunkedStackLayer
                              transfer={image.chunkedTransfer}
                              isConnected={isConnected}
                              onRequest={onRequestAttachment}
                            />
                          ) : image.attachment !== null ? (
                            <SyncAttachmentView
                              attachment={image.attachment}
                              messageId={image.messageId}
                              progress={
                                attachmentProgress[
                                  image.attachment.isNote
                                    ? noteAttachmentId(image.attachment.id)
                                    : image.attachment.id
                                ]
                              }
                              failed={failedAttachments.has(
                                image.attachment.isNote
                                  ? noteAttachmentId(image.attachment.id)
                                  : image.attachment.id,
                              )}
                              empty={emptyAttachments.has(
                                image.attachment.isNote
                                  ? noteAttachmentId(image.attachment.id)
                                  : image.attachment.id,
                              )}
                              isConnected={isConnected}
                              isOutgoing={message.isOutgoing}
                              onRequest={onRequestAttachment}
                              onRetry={onRetryAttachment}
                            />
                          ) : (
                            <img
                              className="bubble-image photo"
                              src={image.localUrl ?? ""}
                              draggable={false}
                              alt=""
                            />
                          )}
                        </div>
                      ))}
                    <span className="image-group-pill">
                      {imageGroupLabel(imageGroup.count)}
                    </span>
                    {!message.isOutgoing && onSaveAttachmentsMany && (
                      <button
                        type="button"
                        className={`image-save-button${savedSaveKeys.has(`group:${imageGroup.key}`) ? " saved" : ""}`}
                        disabled={savedSaveKeys.has(`group:${imageGroup.key}`)}
                        aria-label={`Save all ${imageGroup.count} images`}
                        title="Save all images"
                        onClick={(e) => {
                          e.stopPropagation();
                          void saveGroupImages(imageGroup);
                        }}
                      >
                        {savedSaveKeys.has(`group:${imageGroup.key}`) ? (
                          <SavedCheckmarkIcon size={17} />
                        ) : (
                          <DownloadIcon size={20} />
                        )}
                      </button>
                    )}
                  </>
                )}
                {message.attachment?.packSticker && (
                  <StickerArt
                    packId={message.attachment.packSticker.packId}
                    file={message.attachment.packSticker.file}
                    emoji={message.attachment.title ?? "😀"}
                    className="bubble-image sticker"
                  />
                )}
                {message.attachment &&
                  message.attachment.kind !== "file" &&
                  !message.attachment.packSticker && (
                  <img
                    className={`bubble-image ${message.attachment.kind}${message.attachment.kind === "sticker" ? " sticker" : ""}`}
                    src={message.attachment.url}
                    draggable={false}
                    alt={
                      message.attachment.title ||
                      attachmentLabel(message.attachment)
                    }
                    style={
                      message.attachment.kind === "gif" &&
                      message.attachment.width > 0 &&
                      message.attachment.height > 0
                        ? {
                            aspectRatio: `${message.attachment.width} / ${message.attachment.height}`,
                          }
                        : undefined
                    }
                  />
                )}
                {/* A staged file (the optimistic row of a media send, or
                    the preview mock): a file row, not an image. */}
                {message.attachment?.kind === "file" && (
                  <div className="sync-attachment sync-file-row">
                    <span className="sync-attachment-label">
                      {message.attachment.title ?? "File"}
                    </span>
                  </div>
                )}
                {/* Sticker-pack transfer leader: the one pack
                    bubble (title from the pack manifest, "Add
                    Stickers" install button when received) instead
                    of a hash-named file row per chunk. */}
                {isPackLeader && stickerPack !== undefined && (
                  <StickerPackBubble
                    transfer={stickerPack.transfer}
                    isConnected={isConnected}
                    failedAttachments={failedAttachments}
                    emptyAttachments={emptyAttachments}
                    onRequest={onRequestAttachment}
                    onRetry={onRetryAttachment}
                    onOpenLightbox={onOpenLightbox}
                  />
                )}
                {signalPack !== null && (
                  <SignalStickerPackBubble
                    pack={signalPack}
                    incoming={!message.isOutgoing}
                  />
                )}
                {/* Synced MMS attachments: placeholder → downloading →
                    real media, per file (Slice 4). The request fires
                    when the thread renders a placeholder whose bytes
                    are missing; a failed download shows tap-to-retry. */}
                {!isPackLeader &&
                  message.syncAttachments?.map((syncAttachment) => {
                  // Per-photo spill for a multi-photo message (see
                  // groupMultiAttachment): every photo past the
                  // group's first slides out phased, staggered by
                  // its place in the whole group.
                  const groupImagePosition =
                    groupExpanded && groupMultiAttachment && imageGroup
                      ? imageGroup.images.findIndex(
                          (image) =>
                            image.attachment?.id === syncAttachment.id,
                        )
                      : -1;
                  // Round 36: App's progress/failed/empty sets key note
                  // attachments on the namespaced id (`note:<id>` — the
                  // MMS and note id spaces collide), so the lookups
                  // namespace here. The request/retry callbacks still
                  // take the RAW id — App namespaces for the engine.
                  const progressKey = syncAttachment.isNote
                    ? noteAttachmentId(syncAttachment.id)
                    : syncAttachment.id;
                  const isSticker = isSyncedSticker(syncAttachment);
                  // Save button right of every received image
                  // (stickers excluded; a collapsed stack gets the
                  // save-all button instead of per-image ones).
                  const showImageSave =
                    !message.isOutgoing &&
                    !isNote &&
                    !(groupCollapsed && isGroupLeader) &&
                    (syncAttachment.mimeType.startsWith("image/") ||
                      syncAttachment.mimeType.startsWith("video/")) &&
                    !isSticker &&
                    onSaveAttachment !== undefined;
                  return (
                  <div
                    key={syncAttachment.id}
                    className={`sync-attachment-wrap${groupImagePosition > 0 ? " image-group-expanded-attachment" : ""}`}
                    style={
                      groupImagePosition > 0
                        ? {
                            animationDelay: `${Math.min(groupImagePosition, 5) * 90}ms`,
                          }
                        : undefined
                    }
                  >
                  <SyncAttachmentView
                    attachment={syncAttachment}
                    messageId={message.id}
                    progress={attachmentProgress[progressKey]}
                    failed={failedAttachments.has(progressKey)}
                    empty={emptyAttachments.has(progressKey)}
                    isConnected={isConnected}
                    isOutgoing={message.isOutgoing}
                    onRequest={onRequestAttachment}
                    onRetry={onRetryAttachment}
                    onSave={onSaveAttachment}
                    onOpenLightbox={onOpenLightbox}
                    noText={
                      message.body.trim() === "" ||
                      isEmojiOnlyMessage(message.body)
                    }
                    onReportSticker={onReportSticker}
                    isSticker={isSticker}
                  />
                  {showImageSave && (
                    <button
                      type="button"
                      className={`image-save-button${savedSaveKeys.has(syncAttachment.id) ? " saved" : ""}`}
                      disabled={savedSaveKeys.has(syncAttachment.id)}
                      aria-label="Save image"
                      title="Save image"
                      onClick={(e) => {
                        e.stopPropagation();
                        void saveOneImage(syncAttachment);
                      }}
                    >
                      {savedSaveKeys.has(syncAttachment.id) ? (
                        <SavedCheckmarkIcon size={17} />
                      ) : (
                        <DownloadIcon size={20} />
                      )}
                    </button>
                  )}
                  </div>
                  );
                })}
                </div>
                {/* Link preview (mobile round 17): the first URL in the
                    body gets its Open Graph card above the text. Text
                    bubbles only — media bubbles show no card on mobile
                    either — and skipped on FAILED messages, where the
                    card tap would fight the tap-to-retry. */}
                {!hasMedia && signalPack === null && message.status !== "failed" && (
                  <LinkPreviewCard
                    body={message.body}
                    onContentChange={bumpContentTick}
                  />
                )}
                {groupCaptions.length > 0 ? (
                  // Collapsed stack: every member's caption as a
                  // regular text bubble below the group, in thread
                  // order; the time/status rides the last one. The
                  // tap opens that member's bubble popup.
                  groupCaptions.map((caption, captionIndex) => (
                    <div
                      key={caption.messageId}
                      className={`bubble bubble-media-caption bubble-media-caption-regular${bubblePlain ? " bubble-plain" : ""}${isEmojiOnlyMessage(caption.body) ? " big-emoji-caption" : ""}${captionIndex === groupCaptions.length - 1 ? " reaction-anchor" : ""}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleBubbleClick(
                          windowedMessages.find(
                            (m) => m.id === caption.messageId,
                          ) ?? message,
                          e.currentTarget,
                        );
                      }}
                    >
                      <BubbleText
                        body={caption.body}
                        mapsProvider={mapsProvider}
                        onCall={onCall}
                        avatarFor={avatarFor}
                        resolveContactName={resolveContactName}
                      />
                      {captionIndex === groupCaptions.length - 1 &&
                        renderMeta(false)}
                      {captionIndex === groupCaptions.length - 1 &&
                        reactionChip}
                    </div>
                  ))
                ) : captionedMediaBubble ? (
                  // Single ungrouped image: the caption joins the
                  // image as one bubble (square image bottom,
                  // caption bar under it, regular-bubble padding).
                  // Multi-image / expanded-group captions are
                  // regular text bubbles below the media instead
                  // (`.bubble-media-caption-regular`). The tap opens
                  // the same bubble popup; stopPropagation keeps the
                  // outer media bubble from opening it a second
                  // time. Stickers keep the surface-coloured
                  // caption, never in a bubble; captionless media
                  // keeps the overlay time.
                  <div
                    className={`bubble bubble-media-caption${joinedCaption ? "" : " bubble-media-caption-regular"}${bubblePlain ? " bubble-plain" : ""}${!joinedCaption && isEmojiOnlyMessage(message.body) ? " big-emoji-caption" : ""}${captionAnchorsReaction ? " reaction-anchor" : ""}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleBubbleClick(message, e.currentTarget);
                    }}
                  >
                    <BubbleText
                      body={message.body}
                      mapsProvider={mapsProvider}
                      onCall={onCall}
                      avatarFor={avatarFor}
                      resolveContactName={resolveContactName}
                    />
                    {renderMeta(false)}
                    {captionAnchorsReaction && reactionChip}
                  </div>
                ) : (
                  showCaption &&
                  signalPack === null && (
                    <BubbleText
                      body={message.body}
                      mapsProvider={mapsProvider}
                      onCall={onCall}
                      avatarFor={avatarFor}
                      resolveContactName={resolveContactName}
                    />
                  )
                )}
                {/* Mobile's OTP copy pill: the code + copy icon under the
                    text, incoming only. stopPropagation keeps the tap from
                    opening the bubble menu (mobile's inner clickable wins
                    the same way). Text bubbles only — a media caption
                    carries no pill, like mobile. */}
                {!hasMedia && otpById.get(message.id) && (
                  <button
                    type="button"
                    className="otp-pill"
                    onClick={(e) => {
                      e.stopPropagation();
                      void copyOtp(
                        message.id,
                        otpById.get(message.id) as string,
                      );
                    }}
                    aria-label={
                      copiedOtpId === message.id
                        ? "Code copied"
                        : `Copy code ${otpById.get(message.id)}`
                    }
                    title="Copy code"
                  >
                    <span>
                      {copiedOtpId === message.id
                        ? "Copied"
                        : otpById.get(message.id)}
                    </span>
                    <CopyIcon size={14} />
                  </button>
                )}
                {/* The meta line lives inside the caption bubble for
                    captioned media (see renderMeta above); otherwise it
                    renders here as usual. */}
                {!captionRendered &&
                  renderMeta(hasVisualMedia && !hasCaption)}
              </div>
              {/* The reaction emoji lives OUTSIDE the bubble but
                  INSIDE the bubble wrap: media bubbles (GIF /
                  sticker / image) hide overflow to round the image
                  corners, which clipped the emoji hanging 12px below
                  the bubble's edge. As a child of the shrink-wrapped
                  wrap it anchors to the bubble's INNER edge and is
                  never clipped. It never hides, not even while the
                  bubble's menu is open — reactions must not disappear
                  when a bubble is tapped. (WebKitGTK may paint the
                  tapped bubble's emoji over the menu's reaction row;
                  that is accepted — the menu's own row highlights the
                  applied reaction.) */}
              {!captionAnchorsReaction && reactionChip}
              {/* Round 71, group UI — the sender's avatar at the
                  bottom-left corner of the bubble, overlapping it
                  with a canvas-colored ring (the cut-out look).
                  Groups only, incoming only: outgoing bubbles are
                  the user's own (no avatar), and 1:1 threads keep
                  their current appearance. Round 73 — the avatar
                  shows only on the LAST bubble of a consecutive run
                  from a sender (mobile round 73), not on every
                  bubble. The avatar does NOT collide with the
                  reaction chip: on incoming messages the chip sits
                  at the bubble's INNER edge (bottom-right), the
                  avatar at the OUTER edge (bottom-left). Applies to
                  SMS/MMS too — the address is the sender, whatever
                  the message kind. */}
              {conversation?.isGroup &&
                !message.isOutgoing &&
                message.address !== undefined &&
                message.address !== "" &&
                run.lastInRun && (
                  <span
                    className="message-row-avatar"
                    aria-hidden="true"
                  >
                    <Avatar
                      title={
                        message.senderName ??
                        resolveContactName?.(message.address) ??
                        formatPhoneNumberForDisplay(message.address)
                      }
                      size={24}
                      photoSrc={
                        avatarFor?.(message.address)?.src ?? null
                      }
                      photoPath={
                        avatarFor?.(message.address)?.path ?? null
                      }
                      photoVersion={
                        avatarFor?.(message.address)?.version ?? null
                      }
                    />
                  </span>
                )}
              {/* The hover strip (copy / react / 3-dots menu): a sibling
                  of the bubble inside the wrap, absolutely positioned
                  beside it on the inner side — CSS shows it only while
                  the row is hovered or focused, so it never shifts
                  layout. The 3-dots opens the same popup the bubble
                  click opens; the emoji button opens the same popup in
                  reactions-only mode. Copy reuses the menu's action. */}
              {hover.showRow && !(groupCollapsed && isGroupLeader) && (
                <BubbleHoverActions
                  outgoing={message.isOutgoing}
                  showCopy={hover.showCopy}
                  showReact={hover.showReact}
                  onCopy={() => void copyMessage(message.body)}
                  onReact={(el) => openReactionsPopup(message, el)}
                  onOpenMenu={(el) => openMenuPopup(message, el)}
                />
              )}
            </div>
            {/* Why the send failed, inline under the bubble — the
                hub-not-default wording matches the list banner, so the
                user gets one consistent explanation. */}
            {message.sendError && (
              <div className="send-error" role="alert">
                {message.sendError}
              </div>
            )}
          </div>
          </Fragment>
          );
        })}
        {/* Round 42: notices dated after the last message (or all of
            them, when the thread has no messages yet) render after
            the flow, with their own day separators. */}
        {threadPrefixes.trailing.map((row, i) =>
          renderPrefixRow(row, `trailing-${i}`),
        )}
        {/* Round 71, item 21 — scheduled messages inline in their
            thread: a pending outgoing bubble at 50% opacity (the
            whole bubble, text included — it reads as "not sent
            yet"), with the "Scheduled for ..." line inside it and
            a Cancel pill below it. After the last message — their
            send time is in the future, so they sort last. The
            bubble color follows the thread (blue when encrypted,
            green when plain — `composerLocked`), like a sent
            message; the gradient slicer picks these bubbles up
            too (same `.message-row.outgoing .bubble` selector).
            Notes never have schedules; searching hides them
            (they are not messages). The bubble itself is inert —
            no menu, no reactions — only Cancel acts on it. */}
        {!isNote &&
          searchQuery.trim() === "" &&
          scheduledMessages.map((item) => (
            <div
              key={`scheduled-${item.id}`}
              className="message-row outgoing scheduled-message-row"
            >
              <div className="message-row-bubble-wrap">
                <div
                  className={`bubble${composerLocked ? "" : " bubble-plain"}`}
                >
                  <div className="bubble-body">{item.body}</div>
                  <div className="scheduled-bubble-when">
                    {formatScheduledFor(item.sendAt)}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="smart-action-pill scheduled-cancel"
                onClick={() => onCancelScheduled?.(item.id)}
                aria-label="Cancel scheduled message"
                title="Cancel"
              >
                <CloseCircleIcon size={16} /> Cancel
              </button>
            </div>
          ))}
        </div>
        </div>
      </div>
      {/* The floating date pill and scroll-down arrow render OUTSIDE
          the list wrap (z-index 0 stacking context) as pane-level
          siblings of the overlay bars, at z-index 31 — above the
          header/footer feathers instead of washing out under them.
          Their offsets already include the bar heights, and the
          wrap spans the whole pane, so placement is unchanged. */}
        {/* Round 42 — the floating date pill (mobile's
            StickyDatePill): pinned top-center, 8px below the pinned
            banner when one shows. It labels the topmost visible
            message's day while scrolling and slides up + fades out
            1s after scrolling stops (the `.hidden` transition).
            Decorative duplication of the inline separator, so it is
            aria-hidden and never intercepts clicks. */}
        {floatingLabel !== null && (
          <div
            className={`floating-date-pill${floatingVisible ? "" : " hidden"}`}
            // Round 72 (overlay fix) — below the top overlay bar (and
            // the banner when one shows), not the pane's top edge.
            style={{ top: topBarHeight + (shownPinned ? 12 + bannerHeight : 8) }}
            aria-hidden="true"
          >
            <ThreadPill label={floatingLabel} />
          </div>
        )}
        {/* Round 62, item 10 — the scroll-down arrow (Google
            Messages behavior, re-implemented from scratch): a
            floating circular button, bottom-right above the
            composer, shown only while scrolled up in a thread
            with messages. Tap jumps to the latest message; the
            badge counts incoming messages that arrived below the
            viewport while scrolled up. */}
        {shouldShowScrollDownArrow({
          pinnedToBottom: !scrolledUp,
          messageCount: messages.length,
        }) && (
          <button
            type="button"
            className="scroll-down-arrow"
            // Round 72 (overlay fix) — above the bottom overlay bar,
            // not at the pane's bottom edge (and never over a bubble:
            // the list pads clear of the bar, so the arrow's spot is
            // empty list padding, not message text).
            style={{ bottom: bottomBarHeight + 12 }}
            aria-label={scrollDownArrowLabel(newBelowCount)}
            onClick={scrollToLatest}
          >
            <ChevronDownIcon size={24} />
            {newBelowCount > 0 && (
              <span className="scroll-down-count" aria-hidden="true">
                {formatNewBelowCount(newBelowCount)}
              </span>
            )}
          </button>
        )}

      {saveToast !== null && (
        <div
          className="thread-toast"
          role="status"
          style={{ bottom: bottomBarHeight + 16 }}
        >
          {saveToast}
        </div>
      )}

      {/* Portaled to #overlay-root (a direct child of .app): the popup
          must paint above the scrolling message list, and WebKitGTK
          composites the list's layer above a z-30 fixed sibling inside
          the thread pane no matter the z-index (proven on device) —
          the portal takes it out of the thread pane's layer tree
          entirely. It must NOT go to document.body: the theme colors
          are custom properties scoped to .app[data-theme], so a
          body-level portal loses its background completely. Fixed
          positioning + viewport coordinates are unchanged, so
          placement is identical. */}
      {popup && popupMessage &&
        createPortal(
          <div
          className={`bubble-menu${popup.outgoing ? " outgoing" : ""}${popup.picker ? " picker" : ""}${popup.reactionsOnly && !popup.picker ? " reactions-only" : ""}`}
          style={{
            left: popup.x,
            // Clamp inside the viewport: the popup is ~340px tall in menu
            // mode, ~470px in picker mode, and ~56px reactions-only, so
            // a bubble near the bottom of the list would otherwise run
            // it off the bottom edge.
            top: Math.max(
              8,
              Math.min(popup.y + 6, window.innerHeight - (popup.picker ? 478 : popup.reactionsOnly ? 64 : 348)),
            ),
            // `translate` (not `transform`) so the pop-in keyframes, which
            // animate `transform`, don't override the shift during the
            // 120ms animation and make the popup jump sideways.
            translate: popup.outgoing ? "-100% 0" : undefined,
          }}
        >
          {popup.picker ? (
            <>
              <div className="bubble-picker-header">
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => setPopup({ ...popup, picker: false })}
                  aria-label={
                    popup.reactionsOnly ? "Back to reactions" : "Back to menu"
                  }
                  title={
                    popup.reactionsOnly ? "Back to reactions" : "Back to menu"
                  }
                >
                  <ArrowBackIcon size={20} />
                </button>
                <span className="bubble-picker-title">React</span>
              </div>
              {/* Round 54 — who reacted, at the top of the emojis:
                  "❤️ by Curt", "❤️ by you", or nothing when the owner
                  is unknown. Round 56 — the emoji is its own big
                  header mark (see `.bubble-picker-reacted-emoji`),
                  the name beside it, vertically centred. */}
              {popupMessage.reaction !== undefined && popupReactedBy !== null && (
                <div className="bubble-picker-reacted-by">
                  <span className="bubble-picker-reacted-emoji">
                    {popupMessage.reaction}
                  </span>
                  <span className="bubble-picker-reacted-name">{popupReactedBy}</span>
                </div>
              )}
              <div className="bubble-picker-search-wrap">
                <input
                  className="picker-search bubble-picker-search"
                  type="search"
                  placeholder="Search emoji"
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.currentTarget.value)}
                  aria-label="Search emoji"
                />
              </div>
              <div className="emoji-grid bubble-picker-grid">
                {pickerSearchResults === null
                  ? EMOJI_SECTIONS.map((section) => (
                      <Fragment key={section.title}>
                        <h3 className="emoji-section-header">{section.title}</h3>
                        {section.emojis.map((emoji) => (
                          <button
                            key={`${section.title}-${emoji}`}
                            type="button"
                            className="emoji-button"
                            onClick={() => pickReaction(popupMessage.id, emoji)}
                            aria-label={`React ${emoji}`}
                          >
                            {emoji}
                          </button>
                        ))}
                      </Fragment>
                    ))
                  : pickerSearchResults.length === 0
                    ? (
                      <p className="picker-stub-text">No emoji match that search.</p>
                    )
                    : (
                      pickerSearchResults.map((emoji) => (
                        <button
                          key={emoji}
                          type="button"
                          className="emoji-button"
                          onClick={() => pickReaction(popupMessage.id, emoji)}
                          aria-label={`React ${emoji}`}
                        >
                          {emoji}
                        </button>
                      ))
                    )}
              </div>
            </>
          ) : popup.reactionsOnly ? (
            // Reactions-only mode (the hover strip's emoji button):
            // the quick-reaction row and nothing else. Only reachable
            // with a phone id — the strip hides its emoji button for
            // `local-` rows — so no guard is needed here.
            renderReactionsRow(popup, popupMessage)
          ) : (
            <>
              {/* No reactions for a `local-` row (a failed send from
                  this session): it has no phone id yet, so the phone
                  could not match the reaction. The bubble click never
                  reaches this menu for such a row (it retries
                  instead); the hover strip's 3-dots does, so the row
                  is guarded here. No reactions at all in note mode —
                  notes have no reactions. */}
              {!isNote &&
                !popupMessage.id.startsWith("local-") &&
                renderReactionsRow(popup, popupMessage)}
              {/* Menu order mirrors mobile's BubbleMenu, minus Translate
                  and Starred (Kristin's exclusions) — and minus React:
                  the + in the reaction row above already opens the full
                  grid, so a second way in is redundant. Copy is offered
                  only when there is text to copy (mobile passes no
                  onCopy for a caption-less media message). Note mode:
                  Copy, Edit, Reply, Delete — no Forward (note content
                  stays in the note), no Pin. Edit needs a phone id (a
                  `local-` row has nothing to edit on the phone yet)
                  and text to edit; Reply needs a phone id too (a
                  `local-` row has nothing for the phone to quote).
                  Round 71, item 18 — notes reply like messages. */}
              {popupMessage.body.trim().length > 0 && (
                <button
                  type="button"
                  className="bubble-menu-item"
                  onClick={() => void copyMessage(popupMessage.body)}
                >
                  Copy
                </button>
              )}
              {isNote ? (
                <>
                  {popupMessage.body.trim().length > 0 &&
                    !popupMessage.id.startsWith("local-") && (
                      <button
                        type="button"
                        className="bubble-menu-item"
                        onClick={() => startEdit(popupMessage)}
                      >
                        Edit
                      </button>
                    )}
                  {!popupMessage.id.startsWith("local-") && (
                    <button
                      type="button"
                      className="bubble-menu-item"
                      onClick={() => startReply(popupMessage)}
                    >
                      Reply
                    </button>
                  )}
                </>
              ) : (
                <>
                  {/* E2E edit: only the user's own encrypted text
                      with an e2e_message_id — no edit window. */}
                  {onEditMessage !== undefined &&
                    canEditOrDeleteForEveryone(popupMessage) && (
                      <button
                        type="button"
                        className="bubble-menu-item"
                        onClick={() => startEdit(popupMessage)}
                      >
                        Edit
                      </button>
                    )}
                  <button
                    type="button"
                    className="bubble-menu-item"
                    onClick={() => startForward(popupMessage)}
                  >
                    Forward
                  </button>
                  <button
                    type="button"
                    className="bubble-menu-item"
                    onClick={() => startReply(popupMessage)}
                  >
                    Reply
                  </button>
                  <button
                    type="button"
                    className="bubble-menu-item"
                    onClick={() => togglePin(popupMessage)}
                  >
                    {popupPinned ? "Unpin" : "Pin"}
                  </button>
                </>
              )}
              <button
                type="button"
                className="bubble-menu-item destructive"
                onClick={() => {
                  setPendingDelete(popupMessage);
                  setDeleteError(null);
                  setPopup(null);
                }}
              >
                Delete
              </button>
            </>
          )}
          </div>,
          // Portal target is #overlay-root (a direct child of .app),
          // NOT document.body: every theme color is a custom property
          // scoped to .app[data-theme], so a body-level portal loses
          // its background, border and text colors entirely (the menu
          // went transparent on device). Inside .app the theme holds,
          // and the popup is still outside the thread pane's layer
          // tree, so the message list can't paint over it. The body
          // fallback only guards a render without App (never in the
          // real app); createPortal would throw on a null container.
          document.getElementById("overlay-root") ?? document.body,
        )}

      {/* Round 72 (overlay fix) — the bottom bar (picker, staged,
          delayed, voice / reply / typing + the composer form) is an
          absolute overlay over the message list (see
          .thread-bottom-bar): bubbles scroll underneath it and
          dissolve into its gradient scrim feather (no blur/glass). */}
      <div className="thread-bottom-bar" ref={bottomBarRef}>
      {pickerOpen && (
        <PickerDrawer
          tab={isNote ? "emoji" : pickerTab}
          onTabChange={setPickerTab}
          onInsertEmoji={(emoji) => {
            setDraft((d) => d + emoji);
            inputRef.current?.focus();
          }}
          onSelectGif={stageGif}
          onSelectSticker={stageSticker}
          onClose={() => setPickerOpen(false)}
          emojiOnly={isNote}
        />
      )}

      {staged.length > 0 && (
        <div className="staged-row" aria-label="Staged attachments">
          {staged.map((item, i) => (
            <span key={`${item.kind}-${i}`} className="staged-chip">
              {item.kind === "photo" && <PhotoChipThumb file={item.file} />}
              {item.kind === "gif" && (
                <img
                  className="staged-chip-thumb"
                  src={item.gif.thumbnailUrl}
                  alt={item.gif.title || "GIF"}
                />
              )}
              {item.kind === "sticker" &&
                (item.pack ? (
                  <StickerArt
                    packId={item.pack.packId}
                    file={item.pack.file}
                    emoji={item.emoji}
                    className="staged-chip-thumb sticker-thumb"
                  />
                ) : (
                  <img
                    className="staged-chip-thumb sticker-thumb"
                    src={stickerSvgUrl(item.emoji)}
                    alt={item.emoji}
                  />
                ))}
              <span className="staged-chip-name">{stagedLabel(item)}</span>
              <button
                type="button"
                className="staged-chip-remove"
                onClick={() => setStaged((prev) => prev.filter((_, j) => j !== i))}
                aria-label={`Remove ${stagedLabel(item)}`}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Round 62, item 10 — held delayed sends for this thread:
          one row each, with the live countdown and Cancel. The rows
          sit above the composer like the reply chip, so the hold is
          visible where the message was typed. */}
      {conversation &&
        delayedSends
          .filter((send) => send.conversationId === conversation.id)
          .map((send) => (
            <div key={send.id} className="delayed-send-bar" role="status">
              <div className="delayed-send-text">
                <span className="delayed-send-label">
                  {delayedSendCountdownLabel(send, delayedNowMs)}
                </span>
                <span className="delayed-send-snippet">{send.body}</span>
              </div>
              <button
                type="button"
                className="delayed-send-cancel"
                onClick={() => onCancelDelayedSend?.(send.id)}
                aria-label={`Cancel delayed message: ${send.body}`}
              >
                Cancel
              </button>
            </div>
          ))}

      {voiceOpen ? (
        <VoiceRecorder
          onStageVoice={stageVoice}
          onClose={() => setVoiceOpen(false)}
        />
      ) : (
        <>
          {replyTo && (
            <div className="reply-chip">
              <div className="reply-chip-text">
                <span className="reply-chip-label">
                  Replying to {replyTo.sender}
                </span>
                <span className="reply-chip-snippet">
            {hideSignalPackLink(replyTo.body)}
          </span>
              </div>
              <button
                type="button"
                className="reply-chip-close"
                onClick={() => setReplyTo(null)}
                aria-label="Cancel reply"
                title="Cancel reply"
              >
                ×
              </button>
            </div>
          )}
          {editingMessage && (
            <div className="reply-chip">
              <div className="reply-chip-text">
                <span className="reply-chip-label">Editing message</span>
                <span className="reply-chip-snippet">
                  {editingMessage.body}
                </span>
              </div>
              {!isNote && (
                <>
                  <button
                    type="button"
                    className="edit-chip-button"
                    onClick={cancelEdit}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="edit-chip-button primary"
                    onClick={() => void send()}
                    disabled={draft.trim() === ""}
                  >
                    Save
                  </button>
                </>
              )}
              <button
                type="button"
                className="reply-chip-close"
                onClick={cancelEdit}
                aria-label="Cancel edit"
                title="Cancel edit"
              >
                ×
              </button>
            </div>
          )}
          {stageError && (
            <div className="media-note" role="status">
              <span className="media-note-text">{stageError}</span>
              <button
                type="button"
                className="media-note-close"
                onClick={() => setStageError(null)}
                aria-label="Dismiss"
                title="Dismiss"
              >
                ×
              </button>
            </div>
          )}
          {editError && (
            <div className="media-note" role="status">
              <span className="media-note-text">{editError}</span>
              <button
                type="button"
                className="media-note-close"
                onClick={() => setEditError(null)}
                aria-label="Dismiss"
                title="Dismiss"
              >
                ×
              </button>
            </div>
          )}
          {/* Round 66 — the typing indicator sits above the composer
              like the reply chip: the animated dots + "Name is
              typing", in a `role="status"` line so it is announced.
              It mounts only while someone is typing. Round 71,
              group UI — in a GROUP the typers' avatars sit to the
              LEFT of the dots, and the dots sit in an incoming-style
              bubble (one typer → one avatar, several → overlapping);
              1:1 keeps the plain dots with no avatar and no bubble. */}
          {typingText && (
            <div className="typing-indicator" role="status">
              {conversation?.isGroup && typingSenders.length > 0 && (
                <span className="typing-avatars">
                  {typingSenders.map((address) => {
                    const avatar = avatarFor?.(address) ?? null;
                    const name =
                      resolveContactName?.(address) ??
                      formatPhoneNumberForDisplay(address);
                    return (
                      <Avatar
                        key={address}
                        title={name}
                        size={28}
                        photoSrc={avatar?.src ?? null}
                        photoPath={avatar?.path ?? null}
                        photoVersion={avatar?.version ?? null}
                      />
                    );
                  })}
                </span>
              )}
              {conversation?.isGroup ? (
                <span className="typing-dots-bubble">
                  <TypingDots />
                </span>
              ) : (
                <TypingDots />
              )}
              <span className="typing-indicator-text">{typingText}</span>
            </div>
          )}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            {/* Round 69: the attach + is in note mode too — the note
                composer stages and sends attachments through
                `saveNoteMedia` (photos, files, and voice clips,
                encrypted + synced like mobile notes). */}
            <div className="attach-anchor" ref={attachRef}>
              {/* The + stays a + while the drawer is open: on desktop there
                  is a physical keyboard, so the mobile backspace swap is
                  not needed (round 3). */}
              <button
                type="button"
                className="composer-icon-button"
                onClick={() => {
                  // Round 73, item 6 — measure the menu's fixed
                  // position from the + button's rect on open: the
                  // menu portals to #overlay-root, so it needs
                  // viewport coordinates (see the portal below).
                  if (attachOpen) {
                    setAttachOpen(false);
                    return;
                  }
                  const rect = attachRef.current?.getBoundingClientRect();
                  if (rect) {
                    setAttachMenuPos(
                      computeAttachMenuPosition(rect, {
                        width: window.innerWidth,
                        height: window.innerHeight,
                      }),
                    );
                  }
                  setAttachOpen(true);
                }}
                disabled={composerDisabled || editingE2e}
                aria-label="Attach photos or files"
                aria-haspopup="menu"
                aria-expanded={attachOpen}
                title="Attach photos or files"
              >
                <AddCircleIcon size={26} />
              </button>
            </div>
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              aria-hidden="true"
              tabIndex={-1}
              onChange={(e) => {
                stageFiles(e.currentTarget.files, "photo");
                e.currentTarget.value = "";
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              aria-hidden="true"
              tabIndex={-1}
              onChange={(e) => {
                stageFiles(e.currentTarget.files, "file");
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              className={`composer-icon-button${pickerOpen ? " active" : ""}`}
              onClick={() => setPickerOpen((v) => !v)}
              disabled={composerDisabled}
              aria-label={
                isNote ? "Emoji" : "Emoji, GIFs and stickers"
              }
              aria-expanded={pickerOpen}
              title={isNote ? "Emoji" : "Emoji, GIFs and stickers"}
            >
              {/* Round 56 — the three tab glyphs share size={26} but
                  their VISIBLE extents differ: the smile's stroked
                  circle renders ~22.75px, the sticker's filled blob
                  spans the full viewBox (~26px) and the GIF frame
                  ~25x26px. The sticker and GIF render at 23 so all
                  three glyphs read the same size; the tab icons in
                  the drawer keep their own size. */}
              {isNote ? (
                <EmojiIcon size={26} />
              ) : pickerTab === "gif" ? (
                <GifIcon size={23} />
              ) : pickerTab === "sticker" ? (
                <StickerIcon size={23} />
              ) : (
                <EmojiIcon size={26} />
              )}
            </button>
            {/* The input box wraps the text field and, on an
                encrypted thread (1:1 or group), the little lock at its end
                (inside the pill, right end) — the desktop has no
                send button for the plane+lock mark to live on. */}
            <div className="composer-input-wrap">
              <input
                ref={inputRef}
                className={`composer-input${composerLocked ? " with-lock" : ""}`}
                type="text"
                placeholder={composerPlaceholder}
                value={draft}
                onChange={(e) => setDraft(e.currentTarget.value)}
                onPaste={handleComposerPaste}
                disabled={composerDisabled}
                aria-label="Relay message"
              />
              {composerLocked && (
                <span
                  className={`composer-lock${composerDisabled ? " disabled" : ""}`}
                  title="End-to-end encrypted"
                  aria-label="End-to-end encrypted"
                >
                  <EncryptedLockIcon size={16} />
                </span>
              )}
            </div>
            {/* Round 69: the mic records in note mode too — notes
                take voice attachments like mobile — but notes don't
                schedule, so once text is typed the spot stays empty
                there (Enter saves the entry). Round 48 — the button
                is green on a plain thread and blue on an encrypted
                one (composerLocked), like mobile's send button; a
                plain group stays green. Notes are encrypted, so
                the note mic stays brand blue too (isNote). */}
            {showMic ? (
              <button
                type="button"
                className={micButtonClassName(composerLocked, isNote)}
                onClick={() => setVoiceOpen(true)}
                disabled={composerDisabled}
                aria-label="Voice message"
                title="Voice message"
              >
                <MicIcon size={24} />
              </button>
            ) : !isNote && !editingE2e ? (
              /* No physical send button on desktop — Enter sends (the form
                 submits). Once text is typed, this spot becomes the
                 schedule button instead: the alarm clock opens the
                 schedule flow for the typed text, like mobile's
                 long-press on send. */
              <button
                type="button"
                className={`schedule-button${composerLocked ? "" : " composer-btn-plain"}`}
                onClick={() => setScheduleOpen(true)}
                disabled={composerDisabled}
                aria-label="Schedule message"
                title="Schedule this message"
              >
                <ScheduleIcon size={24} />
              </button>
            ) : null}
          </form>
        </>
      )}
      </div>

      {/* Round 73, item 6 — the attach menu, portaled to #overlay-root
          (a direct child of .app): it CANNOT live inside the composer
          form — the composer's scrim feather masked the menu out
          entirely (it sits above the composer's border box). The
          feather now lives on the composer's ::before scrim layer,
          but the portal stays: it escapes the composer's stacking
          context entirely, like the bubble menu above. Same
          portal-target rule as the
          bubble popup: #overlay-root, NOT document.body — the theme
          colors are custom properties scoped to .app[data-theme].
          Fixed positioning + the measured `attachMenuPos` (from the +
          button's rect at open time) reproduces the old in-flow spot
          (`bottom: calc(100% + 8px)` above the button); see
          `.attach-menu.portaled` in theme.css and
          `computeAttachMenuPosition` in lib/attachMenuPosition.ts. */}
      {attachOpen && attachMenuPos &&
        createPortal(
          <div
            className="attach-menu portaled"
            role="menu"
            style={{ left: attachMenuPos.left, top: attachMenuPos.top }}
          >
            <button
              type="button"
              role="menuitem"
              className="attach-menu-item"
              onClick={() => {
                setAttachOpen(false);
                photoInputRef.current?.click();
              }}
            >
              Photos
            </button>
            <button
              type="button"
              role="menuitem"
              className="attach-menu-item"
              onClick={() => {
                setAttachOpen(false);
                fileInputRef.current?.click();
              }}
            >
              Files
            </button>
          </div>,
          document.getElementById("overlay-root") ?? document.body,
        )}

      {scheduleOpen && (
        <ScheduleDialog
          conversationTitle={conversation.title}
          initialBody={draft}
          onSchedule={async (body, sendAt) => {
            const ok = await onScheduleMessage(
              conversation.id,
              body,
              sendAt,
            );
            if (ok) setDraft("");
          }}
          onClose={() => setScheduleOpen(false)}
        />
      )}

      {forwardMessage && (
        <Dialog
          title="Forward to…"
          cancelLabel="Cancel"
          onClose={() => setForwardMessage(null)}
        >
          {forwardBlocked ? (
            <p className="dialog-body">
              Only text can be forwarded — this message has no text.
            </p>
          ) : (
            <>
              {forwardTextOnly && (
                <p className="dialog-body">
                  Only the message text will be forwarded — the photo or
                  file stays in this conversation.
                </p>
              )}
              <div className="forward-list">
                {conversations
                  .filter((c) => c.id !== conversation.id)
                  .map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="forward-item"
                      onClick={() => forwardTo(c.id)}
                    >
                      {showAvatars && (
                        <Avatar
                          title={c.title}
                          size={36}
                          unknown={c.isContact === false}
                        />
                      )}
                      <span className="forward-item-title">{c.title}</span>
                    </button>
                  ))}
              </div>
            </>
          )}
        </Dialog>
      )}

      {pendingDelete && (
        <Dialog
          title="Delete message?"
          cancelLabel="Cancel"
          onClose={() => {
            if (!deleting) {
              setPendingDelete(null);
              setDeleteError(null);
            }
          }}
        >
          <p className="dialog-body">
            {isNote
              ? "Delete this entry? It will be removed from this note on all your devices."
              : canEditOrDeleteForEveryone(pendingDelete)
                ? "Delete this message for you, or for everyone in this conversation?"
                : "Delete this message? It will be removed from this conversation on all your devices."}
          </p>
          {deleteError !== null && (
            <p className="new-group-error">{deleteError}</p>
          )}
          <div className="delete-scope-actions">
            {isNote ? (
              <button
                type="button"
                className="dialog-button primary destructive"
                disabled={deleting}
                onClick={() => void confirmDelete("everyone")}
              >
                Delete
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="dialog-button primary destructive"
                  disabled={deleting}
                  onClick={() => void confirmDelete("me")}
                >
                  Delete for me
                </button>
                {canEditOrDeleteForEveryone(pendingDelete) && (
                  <button
                    type="button"
                    className="dialog-button primary destructive"
                    disabled={deleting}
                    onClick={() => void confirmDelete("everyone")}
                  >
                    Delete for everyone
                  </button>
                )}
              </>
            )}
          </div>
        </Dialog>
      )}

      {pendingUnpin && pinnedMessage && (
        <Dialog
          title="Unpin message?"
          body="Remove this message from the top of the conversation?"
          confirmLabel="Unpin"
          destructive
          onConfirm={unpin}
          onClose={() => setPendingUnpin(false)}
        />
      )}

      {/* Round 71, group UI — rename this group (any member can).
          The new name syncs to every Relay user in the group via the
          phone's `conversation_updated` echo. A blank name cannot be
          saved; a refusal from the phone reports through App's
          action-error dialog. */}
      {renameOpen && conversation !== null && conversation.isGroup && (
        <Dialog
          title="Rename group"
          confirmLabel="Save"
          confirmDisabled={renameValue.trim() === "" || renaming}
          onConfirm={() => {
            if (onRenameConversation === undefined) return;
            setRenaming(true);
            void onRenameConversation(conversation.id, renameValue).then(
              (result) => {
                setRenaming(false);
                if (result.ok) {
                  setRenameOpen(false);
                } else {
                  setRenameError(result.message);
                }
              },
            );
          }}
          onClose={() => {
            if (!renaming) setRenameOpen(false);
          }}
        >
          <input
            className="new-group-name-input"
            type="text"
            value={renameValue}
            onChange={(e) => {
              setRenameValue(e.currentTarget.value);
              setRenameError(null);
            }}
            placeholder="Group name"
            aria-label="Group name"
            disabled={renaming}
            maxLength={40}
            autoFocus
          />
          {renameError !== null && (
            <p className="new-group-error">{renameError}</p>
          )}
        </Dialog>
      )}
    </div>
  );
}

function statusLabel(status: Message["status"]): string {
  switch (status) {
    case "sending":
      return "Sending…";
    case "sent":
      return "Sent";
    case "delivered":
      return "Delivered";
    case "read":
      return "Read";
    case "failed":
      return "Failed";
  }
}
