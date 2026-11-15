import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  Conversation,
  Message,
  MessageAttachment,
  PinnedEntry,
  SendDisabledReason,
  SyncAttachment,
} from "../lib/types";
import { formatTime } from "../lib/dateGroups";
import { detectOtpCode } from "../lib/categories";
import { isEmojiOnlyMessage, stickerSvgUrl } from "../lib/twemoji";
import { loadJson, saveJson } from "../lib/prefs";
import type { KlipyGif } from "../lib/klipy";
import {
  EMOJI_GRID_EMOJIS,
  EMOJI_SECTIONS,
  emojiMatchesQuery,
} from "../lib/emojiData";
import { Avatar } from "./Avatar";
import { Dialog } from "./Dialog";
import { LinkPreviewCard } from "./LinkPreviewCard";
import { ScheduleDialog } from "./ScheduleDialog";
import { PickerDrawer, type PickerTab } from "./PickerDrawer";
import {
  AddCircleIcon,
  ArrowBackIcon,
  CloseCircleIcon,
  CopyIcon,
  EmojiIcon,
  GifIcon,
  MicIcon,
  MoreVertIcon,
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
  /**
   * True once a phone has been linked (connected now, a hub seen this
   * session, or messages already in the cache). The empty state hides
   * its "Link your phone" hint and Link device button when true — the
   * phone is already linked, so prompting to link again is wrong. The
   * prompt stays for the genuinely unlinked case.
   */
  isLinked: boolean;
  /**
   * Send a text message. `replyToMessageId` is the quoted message's
   * phone id (for the wire); `replyTo` is the quote snapshot for the
   * optimistic row. `attachment` only rides along in the browser
   * preview — the linked app has no media send path yet.
   */
  onSend: (
    conversationId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
    attachment?: MessageAttachment,
  ) => void;
  onReact: (conversationId: string, messageId: string, emoji: string) => void;
  onDeleteMessage: (conversationId: string, messageId: string) => void;
  /** Forward is a send to another conversation (text only when linked). */
  onForward: (
    conversationId: string,
    body: string,
    attachment?: MessageAttachment,
  ) => void;
  /** Schedule the composer's text (the alarm-clock button when typing). */
  onScheduleMessage: (
    conversationId: string,
    body: string,
    sendAt: number,
  ) => void;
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
   * False in the linked app: media has no send path yet (Slice 3), so
   * GIF / sticker / file inserts show a note instead of staging. True
   * in the browser preview, where the mock send accepts them.
   */
  canSendMedia: boolean;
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

/** One staged attachment in the composer. Files are mock-only names (real
 * file sending arrives with sync); a GIF or sticker carries what the
 * message needs to render it. */
type StagedItem =
  | { kind: "file"; name: string }
  | { kind: "gif"; gif: KlipyGif }
  | { kind: "sticker"; emoji: string };

/** The message attachment for a staged GIF or sticker (files have none). */
function stagedAttachment(item: StagedItem): MessageAttachment | undefined {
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
    return {
      kind: "sticker",
      url: stickerSvgUrl(item.emoji),
      width: 1,
      height: 1,
      title: item.emoji,
    };
  }
  return undefined;
}

/** List/quote label for an attachment-only message ("GIF" / "Sticker"). */
function attachmentLabel(attachment: MessageAttachment): string {
  return attachment.kind === "sticker" ? "Sticker" : "GIF";
}

/** Human size for a synced attachment placeholder ("412 KB", "3.2 MB"). */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Honest label for a synced MMS attachment (Slice 2 carries metadata
 * only — no bytes yet, so the thread shows what the file IS, not the
 * file itself): "Photo · 412 KB", "Voice message · 0:12", "report.pdf
 * · 84 KB". The bytes arrive in a follow-up slice.
 */
function syncAttachmentLabel(attachment: SyncAttachment): string {
  const size = formatBytes(attachment.sizeBytes);
  const kind = attachment.mimeType.split("/")[0];
  if (kind === "image") return `Photo · ${size}`;
  if (kind === "video") return `Video · ${size}`;
  if (kind === "audio") {
    const seconds = attachment.durationMs
      ? Math.round(attachment.durationMs / 1000)
      : 0;
    return seconds > 0
      ? `Voice message · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
      : `Audio · ${size}`;
  }
  return `${attachment.fileName ?? "File"} · ${size}`;
}

/** Text fallback for a message with no body (quote / pinned preview). */
function messageTextFallback(message: Message): string {
  if (message.body) return message.body;
  if (message.attachment) return attachmentLabel(message.attachment);
  const first = message.syncAttachments?.[0];
  return first ? syncAttachmentLabel(first) : "";
}

/** Display name for a staged chip. */
function stagedLabel(item: StagedItem): string {
  if (item.kind === "file") return item.name;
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
  isLinked,
  onSend,
  onReact,
  onDeleteMessage,
  onForward,
  onScheduleMessage,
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
  canSendMedia,
}: ThreadViewProps) {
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
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [staged, setStaged] = useState<StagedItem[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [phoneNoteOpen, setPhoneNoteOpen] = useState(false);
  // Click-only popup, like mobile's tap: quick reactions + menu, or the
  // full emoji grid in picker mode. No hover behavior on bubbles.
  const [popup, setPopup] = useState<PopupAnchor | null>(null);
  const [pickerQuery, setPickerQuery] = useState("");
  const [recents, setRecents] = useState<string[]>(loadRecents);
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [forwardMessage, setForwardMessage] = useState<Message | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Message | null>(null);
  const [pendingUnpin, setPendingUnpin] = useState(false);
  const [copiedOtpId, setCopiedOtpId] = useState<string | null>(null);
  const otpCopyTimerRef = useRef<number | null>(null);
  // "Photos and GIFs from the desktop come in a later update" — shown
  // when a GIF / sticker / file insert is blocked (no media send path
  // yet). Cleared on send, on conversation switch, or by its X.
  const [mediaNote, setMediaNote] = useState(false);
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
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachRef = useRef<HTMLDivElement>(null);
  const phoneRef = useRef<HTMLDivElement>(null);
  const highlightTimer = useRef<number | null>(null);

  // Keep the thread pinned to the latest message (not while searching).
  useEffect(() => {
    const el = listRef.current;
    if (el && !searchQuery) el.scrollTop = el.scrollHeight;
  }, [messages, conversation?.id, searchQuery]);

  // Close the attach menu on an outside click or Escape.
  useEffect(() => {
    if (!attachOpen) return;
    const onPointerDown = (e: PointerEvent) => {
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

  // Close the phone note on an outside click or Escape.
  useEffect(() => {
    if (!phoneNoteOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (phoneRef.current && !phoneRef.current.contains(e.target as Node)) {
        setPhoneNoteOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPhoneNoteOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [phoneNoteOpen]);

  // Close the bubble popup on Escape, an outside click, or a scroll —
  // except a scroll inside the popup itself (the picker grid scrolls).
  useEffect(() => {
    if (!popup) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopup(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".bubble-menu") && !target.closest(".bubble")) {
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
    setMediaNote(false);
  }, [conversation?.id]);

  useEffect(() => {
    return () => {
      if (highlightTimer.current !== null) {
        window.clearTimeout(highlightTimer.current);
      }
    };
  }, []);

  const visibleMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) => m.body.toLowerCase().includes(q));
  }, [messages, searchQuery]);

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

  // Empty state — AFTER all hooks. It used to sit above the banner
  // effect and the OTP memo, so the first render (no conversation) ran
  // fewer hooks than the render after a tap: React error #310, the
  // white screen on first tap (2026-11-13). Everything below sees a
  // non-null conversation; everything above is null-safe.
  if (!conversation) {
    return (
      <div className="thread-pane thread-empty">
        <div className="thread-empty-brand">
          <span className="thread-empty-logo">
            <RelayLogo size={96} />
          </span>
          <p className="thread-empty-name">Relay Desktop</p>
          <p className="thread-empty-line">Select a conversation to start messaging.</p>
          {/* Only prompt to link when no phone is linked yet — once a
              phone is linked (notably on the Scheduled view, which
              always shows this empty state) the hint and button are
              wrong: there is nothing left to link. */}
          {!isLinked && (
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

  const send = () => {
    if (sendDisabledReason !== null) return;
    const body = draft.trim();
    // One image attachment per message (preview only — the linked app
    // never stages one, so this is always undefined there): the first
    // staged GIF or sticker rides along; file chips are mock-only and
    // clear. A GIF/sticker-only message (no text) sends fine.
    const attachment = staged
      .map(stagedAttachment)
      .find((a) => a !== undefined);
    if (!body && !attachment) return;
    onSend(
      conversation.id,
      body,
      replyTo?.messageId,
      replyTo ? { sender: replyTo.sender, body: replyTo.body } : undefined,
      attachment,
    );
    setDraft("");
    setReplyTo(null);
    setMediaNote(false);
    // Staged files are mock-only: sending clears them. Real attachment
    // sending arrives with the sync protocol.
    setStaged([]);
  };

  const stageFiles = (files: FileList | null) => {
    if (!files) return;
    setStaged((prev) => [
      ...prev,
      ...Array.from(
        files,
        (f): StagedItem => ({ kind: "file", name: f.name }),
      ),
    ]);
  };

  // Like mobile (ThreadScreen): a GIF or sticker tap stages the file
  // through the attachment path and closes the panel — the staged chip
  // sits in the composer bar above, and Send dispatches it with the
  // message. In the linked app there is no media send path yet, so the
  // tap shows the note instead and the picker stays open for browsing
  // (silently dropping the attachment would be worse).
  const stageGif = (gif: KlipyGif) => {
    if (!canSendMedia) {
      setMediaNote(true);
      return;
    }
    setStaged((prev) => [...prev, { kind: "gif", gif }]);
    setPickerOpen(false);
  };

  const stageSticker = (emoji: string) => {
    if (!canSendMedia) {
      setMediaNote(true);
      return;
    }
    setStaged((prev) => [...prev, { kind: "sticker", emoji }]);
    setPickerOpen(false);
  };

  const openPopup = (message: Message, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    setPickerQuery("");
    setPopup((prev) =>
      prev?.messageId === message.id
        ? null
        : {
            messageId: message.id,
            x: message.isOutgoing ? rect.right : rect.left,
            y: rect.bottom,
            outgoing: message.isOutgoing,
            picker: false,
          },
    );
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
    onReact(conversation.id, messageId, emoji);
    setRecents((prev) => {
      const next = [emoji, ...prev.filter((e) => e !== emoji)].slice(0, 6);
      saveJson(RECENT_REACTIONS_KEY, next);
      return next;
    });
    setPopup(null);
  };

  // Chip tap = removal only. It must NOT touch recents: removing someone
  // else's reaction (or your own, via the chip) is not "using" the emoji,
  // and feeding it into recents would change the popup's quick-reaction
  // row for an unrelated action.
  const removeReaction = (messageId: string, emoji: string) => {
    onReact(conversation.id, messageId, emoji);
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

  const confirmDelete = () => {
    if (!pendingDelete) return;
    onDeleteMessage(conversation.id, pendingDelete.id);
    setPendingDelete(null);
  };

  const jumpToPinned = (message: Message) => {
    const el = document.getElementById(`message-${message.id}`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    setHighlightedId(message.id);
    if (highlightTimer.current !== null) {
      window.clearTimeout(highlightTimer.current);
    }
    highlightTimer.current = window.setTimeout(
      () => setHighlightedId(null),
      1500,
    );
  };

  const lastOutgoing = [...messages].reverse().find((m) => m.isOutgoing);
  const showMic = draft.trim().length === 0;
  // The composer hint doubles as the disabled-state explanation: while
  // the hub isn't the default app the list banner carries the full
  // story, so the placeholder reuses its words in short form.
  const composerPlaceholder =
    sendDisabledReason === "reconnecting"
      ? "Reconnecting…"
      : sendDisabledReason === "not-connected"
        ? "Not connected"
        : sendDisabledReason === "hub-not-default"
          ? "Set Relay as the default on your phone to send"
          : "Relay message";
  const composerDisabled = sendDisabledReason !== null;
  const popupMessage = popup
    ? messages.find((m) => m.id === popup.messageId)
    : undefined;
  const popupPinned =
    conversation !== null &&
    popupMessage !== undefined &&
    pinnedByConversation[conversation.id]?.messageId === popupMessage.id;

  // Forwarding a media message in the linked app: with no body text
  // there is nothing sendable (the note replaces the target list);
  // with text, only the text goes, and the dialog says so up front.
  const forwardHasMedia =
    forwardMessage !== null &&
    (forwardMessage.attachment !== undefined ||
      (forwardMessage.syncAttachments?.length ?? 0) > 0);
  const forwardBlocked =
    forwardMessage !== null &&
    !canSendMedia &&
    forwardHasMedia &&
    forwardMessage.body.trim() === "";
  const forwardTextOnly =
    forwardMessage !== null &&
    !canSendMedia &&
    forwardHasMedia &&
    forwardMessage.body.trim() !== "";

  return (
    <div className="thread-pane">
      <header className="thread-header">
        {showAvatars && <Avatar title={conversation.title} size={40} />}
        <div className="thread-header-text">
          <span className="thread-title">{conversation.title}</span>
          <span className="thread-subtitle">
            {conversation.isGroup
              ? conversation.participants.join(", ")
              : (conversation.phoneNumber ?? "Text messages")}
          </span>
        </div>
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
          <div className="phone-note-anchor" ref={phoneRef}>
            <button
              type="button"
              className="icon-button"
              onClick={() => setPhoneNoteOpen((v) => !v)}
              aria-label="Call"
              aria-expanded={phoneNoteOpen}
              title="Call"
            >
              <PhoneIcon size={22} />
            </button>
            {phoneNoteOpen && (
              <div className="phone-note">
                Calling arrives with phone sync — calls go through the hub phone.
              </div>
            )}
          </div>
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

      <div className="message-list-wrap">
        {/* Pinned-message banner, like mobile: a rounded brand-blue bubble
            floating over the top of the list (the first message peeks out
            from behind it). Tap jumps to the message, X unpins (with a
            confirm). It slides up into place when pinned and flies up out
            when unpinned — `shownPinned` keeps the last pinned message
            drawn through the exit animation. Hidden while searching. */}
        {shownPinned && (
          <div
            className={`pinned-banner${pinExiting ? " exiting" : ""}`}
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

        <div className="message-list" ref={listRef}>
        {visibleMessages.length === 0 && searchQuery.trim() && (
          <div className="empty-state">
            <p className="empty-title">No matches</p>
            <p className="empty-body">
              Nothing in this conversation matches that search.
            </p>
          </div>
        )}
        {visibleMessages.map((message) => {
          // Round 17 — a message that is only emoji (1–3) renders big
          // with no bubble background; the timestamp stays below the
          // emoji. Media messages never take the big-emoji path (mobile
          // renders them through its media bubble instead).
          const bigEmoji =
            message.attachment === undefined &&
            isEmojiOnlyMessage(message.body);
          const hasCaption = message.body.trim().length > 0;
          return (
          <div
            key={message.id}
            id={`message-${message.id}`}
            className={`message-row${message.isOutgoing ? " outgoing" : " incoming"}${highlightedId === message.id ? " flash" : ""}${message.sendError ? " has-send-error" : ""}`}
          >
            <div
              className={`bubble${bigEmoji ? " big-emoji" : ""}${message.attachment ? " bubble-media" : ""}${message.attachment?.kind === "sticker" ? " bubble-sticker" : ""}`}
              onClick={(e) => handleBubbleClick(message, e.currentTarget)}
            >
              {message.senderName && (
                <div className="bubble-sender">{message.senderName}</div>
              )}
              {message.replyTo && (
                <div className="bubble-quote">
                  <div className="bubble-quote-sender">{message.replyTo.sender}</div>
                  <div className="bubble-quote-body">{message.replyTo.body}</div>
                </div>
              )}
              {/* GIFs animate natively in the webview <img> (mobile needs
                  a GIF decoder; the browser does not). Stickers are the
                  bundled Twemoji SVG, vector-crisp at the 240px thread
                  size (mobile renders the same SVG at 512px, round 16).
                  `draggable={false}` (plus `-webkit-user-drag: none` in
                  CSS): images are draggable by default, and the webview
                  starts a drag on mousedown + a pixel of movement — which
                  swallows the click, so tapping a GIF/sticker never
                  opened the bubble popup and it could not be reacted to. */}
              {message.attachment && (
                <img
                  className={`bubble-image${message.attachment.kind === "sticker" ? " sticker" : ""}`}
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
              {/* Synced MMS attachments (metadata only in Slice 2): an
                  honest placeholder per file — what it is and how big —
                  instead of nothing. The bytes arrive in a follow-up
                  slice; tapping does nothing yet. */}
              {message.syncAttachments?.map((syncAttachment) => (
                <div
                  key={syncAttachment.id}
                  className="sync-attachment"
                  title="Attachment downloads arrive in a later update"
                >
                  <span className="sync-attachment-label">
                    {syncAttachmentLabel(syncAttachment)}
                  </span>
                  <span className="sync-attachment-note">
                    Downloads arrive in a later update
                  </span>
                </div>
              ))}
              {/* Link preview (mobile round 17): the first URL in the
                  body gets its Open Graph card above the text. Text
                  bubbles only — media bubbles show no card on mobile
                  either — and skipped on FAILED messages, where the
                  card tap would fight the tap-to-retry. */}
              {!message.attachment && message.status !== "failed" && (
                <LinkPreviewCard body={message.body} />
              )}
              {hasCaption && <div className="bubble-body">{message.body}</div>}
              {/* Mobile's OTP copy pill: the code + copy icon under the
                  text, incoming only. stopPropagation keeps the tap from
                  opening the bubble menu (mobile's inner clickable wins
                  the same way). Text bubbles only — a media caption
                  carries no pill, like mobile. */}
              {!message.attachment && otpById.get(message.id) && (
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
              {/* No caption on a media message: the time overlays the
                  image's bottom-right corner (white on a dark scrim),
                  like mobile's media bubble. Otherwise it sits below the
                  text as usual. The status shows on the last outgoing
                  message — and on ANY failed one, so a failed send is
                  visible even after newer messages arrive. */}
              <div
                className={`bubble-meta${message.attachment && !hasCaption ? " overlay" : ""}`}
              >
                {formatTime(new Date(message.timestamp))}
                {message.isOutgoing &&
                  (message.id === lastOutgoing?.id ||
                    message.status === "failed") && (
                    <span className="bubble-status">
                      {" · "}
                      {message.status === "failed" &&
                      retryableIds.has(message.id)
                        ? "Failed · Tap to retry"
                        : statusLabel(message.status)}
                    </span>
                  )}
              </div>
            </div>
            {/* Why the send failed, inline under the bubble — the
                hub-not-default wording matches the list banner, so the
                user gets one consistent explanation. */}
            {message.sendError && (
              <div className="send-error" role="alert">
                {message.sendError}
              </div>
            )}
            {/* The reaction chip lives OUTSIDE the bubble: media bubbles
                (GIF / sticker / image) hide overflow to round the image
                corners, which clipped the chip hanging 12px below the
                bubble's edge. As a child of the row it keeps the same
                spot (the row wraps the bubble) and is never clipped. */}
            {message.reaction && (
              <button
                type="button"
                className="reaction-chip"
                onClick={(e) => {
                  e.stopPropagation();
                  removeReaction(message.id, message.reaction as string);
                }}
                aria-label={`Remove ${message.reaction} reaction`}
                title="Remove reaction"
              >
                {message.reaction}
              </button>
            )}
          </div>
          );
        })}
        </div>
      </div>

      {/* Portaled to body: the popup must paint above the scrolling
          message list, and WebKitGTK composites the list's layer above
          a z-30 fixed sibling inside the thread pane no matter the
          z-index (proven on device) — the portal takes it out of the
          thread pane's layer tree entirely. Fixed positioning + viewport
          coordinates are unchanged, so placement is identical. */}
      {popup && popupMessage &&
        createPortal(
          <div
          className={`bubble-menu${popup.outgoing ? " outgoing" : ""}${popup.picker ? " picker" : ""}`}
          style={{
            left: popup.x,
            // Clamp inside the viewport: the popup is ~340px tall in menu
            // mode and ~470px in picker mode, so a bubble near the bottom
            // of the list would otherwise run it off the bottom edge.
            top: Math.max(
              8,
              Math.min(popup.y + 6, window.innerHeight - (popup.picker ? 478 : 348)),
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
                  aria-label="Back to menu"
                  title="Back to menu"
                >
                  <ArrowBackIcon size={20} />
                </button>
                <span className="bubble-picker-title">React</span>
              </div>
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
          ) : (
            <>
              <div className="bubble-menu-reactions">
                {quickReactionEmojis(recents).map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    className={`quick-reaction${popupMessage.reaction === emoji ? " active" : ""}`}
                    onClick={() => pickReaction(popupMessage.id, emoji)}
                    aria-label={`React ${emoji}`}
                  >
                    {emoji}
                  </button>
                ))}
                <button
                  type="button"
                  className="quick-reaction more"
                  onClick={() => setPopup({ ...popup, picker: true })}
                  aria-label="More reactions"
                >
                  +
                </button>
              </div>
              {/* Menu order mirrors mobile's BubbleMenu, minus Translate
                  and Starred (Kristin's exclusions) — and minus React:
                  the + in the reaction row above already opens the full
                  grid, so a second way in is redundant. Copy is offered
                  only when there is text to copy (mobile passes no
                  onCopy for a caption-less media message). */}
              {popupMessage.body.trim().length > 0 && (
                <button
                  type="button"
                  className="bubble-menu-item"
                  onClick={() => void copyMessage(popupMessage.body)}
                >
                  Copy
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
              <button
                type="button"
                className="bubble-menu-item destructive"
                onClick={() => {
                  setPendingDelete(popupMessage);
                  setPopup(null);
                }}
              >
                Delete
              </button>
            </>
          )}
          </div>,
          document.body,
        )}

      {pickerOpen && (
        <PickerDrawer
          tab={pickerTab}
          onTabChange={setPickerTab}
          onInsertEmoji={(emoji) => {
            setDraft((d) => d + emoji);
            inputRef.current?.focus();
          }}
          onSelectGif={stageGif}
          onSelectSticker={stageSticker}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {staged.length > 0 && (
        <div className="staged-row" aria-label="Staged attachments">
          {staged.map((item, i) => (
            <span key={`${item.kind}-${i}`} className="staged-chip">
              {item.kind === "gif" && (
                <img
                  className="staged-chip-thumb"
                  src={item.gif.thumbnailUrl}
                  alt={item.gif.title || "GIF"}
                />
              )}
              {item.kind === "sticker" && (
                <img
                  className="staged-chip-thumb"
                  src={stickerSvgUrl(item.emoji)}
                  alt={item.emoji}
                />
              )}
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

      {voiceOpen ? (
        <div className="voice-stub">
          <span className="voice-stub-dot" aria-hidden="true" />
          <span className="voice-stub-text">
            Voice messages arrive with phone sync — recording is not available yet.
          </span>
          <button
            type="button"
            className="icon-button"
            onClick={() => setVoiceOpen(false)}
            aria-label="Dismiss voice message note"
          >
            ×
          </button>
        </div>
      ) : (
        <>
          {replyTo && (
            <div className="reply-chip">
              <div className="reply-chip-text">
                <span className="reply-chip-label">
                  Replying to {replyTo.sender}
                </span>
                <span className="reply-chip-snippet">{replyTo.body}</span>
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
          {mediaNote && (
            <div className="media-note" role="status">
              <span className="media-note-text">
                Photos and GIFs from the desktop come in a later update.
              </span>
              <button
                type="button"
                className="media-note-close"
                onClick={() => setMediaNote(false)}
                aria-label="Dismiss"
                title="Dismiss"
              >
                ×
              </button>
            </div>
          )}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <div className="attach-anchor" ref={attachRef}>
              {/* The + stays a + while the drawer is open: on desktop there
                  is a physical keyboard, so the mobile backspace swap is
                  not needed (round 3). In the linked app there is no media
                  send path yet, so + shows the note instead of the menu. */}
              <button
                type="button"
                className="composer-icon-button"
                onClick={() => {
                  if (!canSendMedia) {
                    setMediaNote(true);
                    return;
                  }
                  setAttachOpen((v) => !v);
                }}
                disabled={composerDisabled}
                aria-label="Attach photos or files"
                aria-haspopup="menu"
                aria-expanded={attachOpen}
                title="Attach photos or files"
              >
                <AddCircleIcon size={26} />
              </button>
              {attachOpen && (
                <div className="attach-menu" role="menu">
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
                </div>
              )}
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
                stageFiles(e.currentTarget.files);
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
                stageFiles(e.currentTarget.files);
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              className={`composer-icon-button${pickerOpen ? " active" : ""}`}
              onClick={() => setPickerOpen((v) => !v)}
              disabled={composerDisabled}
              aria-label="Emoji, GIFs and stickers"
              aria-expanded={pickerOpen}
              title="Emoji, GIFs and stickers"
            >
              {pickerTab === "gif" ? (
                <GifIcon size={26} />
              ) : pickerTab === "sticker" ? (
                <StickerIcon size={26} />
              ) : (
                <EmojiIcon size={26} />
              )}
            </button>
            <input
              ref={inputRef}
              className="composer-input"
              type="text"
              placeholder={composerPlaceholder}
              value={draft}
              onChange={(e) => setDraft(e.currentTarget.value)}
              disabled={composerDisabled}
              aria-label="Relay message"
            />
            {showMic ? (
              <button
                type="button"
                className="mic-button"
                onClick={() => setVoiceOpen(true)}
                disabled={composerDisabled}
                aria-label="Voice message"
                title="Voice message"
              >
                <MicIcon size={24} />
              </button>
            ) : (
              /* No physical send button on desktop — Enter sends (the form
                 submits). Once text is typed, this spot becomes the
                 schedule button instead: the alarm clock opens the
                 schedule flow for the typed text, like mobile's
                 long-press on send. */
              <button
                type="button"
                className="schedule-button"
                onClick={() => setScheduleOpen(true)}
                disabled={composerDisabled}
                aria-label="Schedule message"
                title="Schedule this message"
              >
                <ScheduleIcon size={24} />
              </button>
            )}
          </form>
        </>
      )}

      {scheduleOpen && (
        <ScheduleDialog
          conversationTitle={conversation.title}
          initialBody={draft}
          onSchedule={(body, sendAt) => {
            onScheduleMessage(conversation.id, body, sendAt);
            setDraft("");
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
              Photos and GIFs from the desktop come in a later update.
            </p>
          ) : (
            <>
              {forwardTextOnly && (
                <p className="dialog-body">
                  Only the message text will be forwarded — photos and
                  GIFs from the desktop come in a later update.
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
                      {showAvatars && <Avatar title={c.title} size={36} />}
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
          body="Delete this message? It will be removed from this conversation on this device."
          confirmLabel="Delete"
          destructive
          onConfirm={confirmDelete}
          onClose={() => setPendingDelete(null)}
        />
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
