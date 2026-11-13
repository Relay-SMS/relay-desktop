import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { Conversation, Message } from "../lib/types";
import { formatTime } from "../lib/dateGroups";
import { loadJson, saveJson } from "../lib/prefs";
import type { KlipyGif } from "../lib/klipy";
import {
  EMOJI_GRID_EMOJIS,
  EMOJI_SECTIONS,
  emojiMatchesQuery,
} from "../lib/emojiData";
import { Avatar } from "./Avatar";
import { Dialog } from "./Dialog";
import { PickerDrawer } from "./PickerDrawer";
import {
  AddCircleIcon,
  ArrowBackIcon,
  EmojiIcon,
  MicIcon,
  MoreVertIcon,
  PhoneIcon,
  RelayLogo,
  SearchIcon,
  SendIcon,
} from "./icons";

interface ThreadViewProps {
  conversation: Conversation | null;
  messages: Message[];
  /** Unarchived conversations, for the Forward picker. */
  conversations: Conversation[];
  /** Settings → Conversations: hide avatars in the thread header and forward picker when off. */
  showAvatars: boolean;
  onSend: (
    conversationId: string,
    body: string,
    replyTo?: Message["replyTo"],
  ) => void;
  onReact: (conversationId: string, messageId: string, emoji: string) => void;
  onDeleteMessage: (conversationId: string, messageId: string) => void;
  /** Mock forward: appends the body to the target conversation. */
  onForward: (conversationId: string, body: string) => void;
  /** Open a conversation (used after forwarding). */
  onOpenConversation: (conversationId: string) => void;
  detailOpen: boolean;
  onToggleDetail: () => void;
  onOpenSettings: () => void;
}

const RECENT_REACTIONS_KEY = "relay.recentReactions";
const PINNED_MESSAGES_KEY = "relay.pinnedMessages";
/** Mobile's QuickReactionBar defaults, in mobile's order. */
const DEFAULT_RECENTS = ["❤️", "👍", "😂", "😮", "😢", "🙏"];

/**
 * Mobile's quickReactionEmojis: recents first, topped up with the
 * defaults (skipping any already present), capped at 6.
 */
function quickReactionEmojis(recents: string[]): string[] {
  return [...new Set([...recents, ...DEFAULT_RECENTS])].slice(0, 6);
}

function loadRecents(): string[] {
  const value = loadJson<unknown>(RECENT_REACTIONS_KEY, DEFAULT_RECENTS);
  return Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => typeof v === "string")
    ? (value as string[]).slice(0, 6)
    : DEFAULT_RECENTS;
}

/** conversationId → pinned messageId, one pin per conversation (like mobile). */
function loadPinned(): Record<string, string> {
  const value = loadJson<unknown>(PINNED_MESSAGES_KEY, {});
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  return {};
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
  onSend,
  onReact,
  onDeleteMessage,
  onForward,
  onOpenConversation,
  detailOpen,
  onToggleDetail,
  onOpenSettings,
}: ThreadViewProps) {
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [staged, setStaged] = useState<string[]>([]);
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
  const [pinnedByConversation, setPinnedByConversation] =
    useState<Record<string, string>>(loadPinned);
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

  if (!conversation) {
    return (
      <div className="thread-pane thread-empty">
        <div className="thread-empty-brand">
          <span className="thread-empty-logo">
            <RelayLogo size={96} />
          </span>
          <p className="thread-empty-name">Relay Desktop</p>
          <p className="thread-empty-line">Select a conversation to start messaging.</p>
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
        </div>
      </div>
    );
  }

  const pinnedMessageId = pinnedByConversation[conversation.id];
  const pinnedMessage = pinnedMessageId
    ? messages.find((m) => m.id === pinnedMessageId)
    : undefined;

  const send = () => {
    const body = draft.trim();
    if (!body) return;
    onSend(
      conversation.id,
      body,
      replyTo ? { sender: replyTo.sender, body: replyTo.body } : undefined,
    );
    setDraft("");
    setReplyTo(null);
    // Staged files are mock-only: sending clears them. Real attachment
    // sending arrives with the sync protocol.
    setStaged([]);
  };

  const stageFiles = (files: FileList | null) => {
    if (!files) return;
    setStaged((prev) => [...prev, ...Array.from(files, (f) => f.name)]);
  };

  const stageGif = (gif: KlipyGif) => {
    setStaged((prev) => [...prev, gif.title || "GIF"]);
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

  const pickReaction = (messageId: string, emoji: string) => {
    onReact(conversation.id, messageId, emoji);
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

  const startReply = (message: Message) => {
    setReplyTo({
      messageId: message.id,
      sender: message.isOutgoing
        ? "You"
        : (message.senderName ?? conversation.title),
      body: message.body,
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
    onForward(targetId, forwardMessage.body);
    setForwardMessage(null);
    // Like mobile, forwarding opens the target thread.
    onOpenConversation(targetId);
  };

  // Pinning needs no confirm; unpinning does (like mobile). One pin per
  // conversation — pinning another message replaces the current pin.
  const togglePin = (message: Message) => {
    setPopup(null);
    if (pinnedByConversation[conversation.id] === message.id) {
      setPendingUnpin(true);
    } else {
      setPinnedByConversation((prev) => {
        const next = { ...prev, [conversation.id]: message.id };
        saveJson(PINNED_MESSAGES_KEY, next);
        return next;
      });
    }
  };

  const unpin = () => {
    setPinnedByConversation((prev) => {
      const next = { ...prev };
      delete next[conversation.id];
      saveJson(PINNED_MESSAGES_KEY, next);
      return next;
    });
    setPendingUnpin(false);
  };

  const confirmDelete = () => {
    if (!pendingDelete) return;
    onDeleteMessage(conversation.id, pendingDelete.id);
    // Deleting the pinned message clears the pin with it.
    if (pinnedByConversation[conversation.id] === pendingDelete.id) {
      setPinnedByConversation((prev) => {
        const next = { ...prev };
        delete next[conversation.id];
        saveJson(PINNED_MESSAGES_KEY, next);
        return next;
      });
    }
    setPendingDelete(null);
  };

  const jumpToPinned = () => {
    if (!pinnedMessage) return;
    const el = document.getElementById(`message-${pinnedMessage.id}`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    setHighlightedId(pinnedMessage.id);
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
  const popupMessage = popup
    ? messages.find((m) => m.id === popup.messageId)
    : undefined;
  const popupPinned =
    popupMessage !== undefined &&
    pinnedByConversation[conversation.id] === popupMessage.id;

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

      {/* Pinned-message banner, like mobile: tap jumps to the message,
          X unpins (with a confirm). Hidden while searching. */}
      {pinnedMessage && !searchOpen && (
        <div className="pinned-banner">
          <button
            type="button"
            className="pinned-banner-content"
            onClick={jumpToPinned}
            title="Jump to pinned message"
          >
            <span className="pinned-banner-label">Pinned</span>
            <span className="pinned-banner-text">{pinnedMessage.body}</span>
          </button>
          <button
            type="button"
            className="pinned-banner-close"
            onClick={() => setPendingUnpin(true)}
            aria-label="Unpin message"
            title="Unpin message"
          >
            ×
          </button>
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
        {visibleMessages.map((message) => (
          <div
            key={message.id}
            id={`message-${message.id}`}
            className={`message-row${message.isOutgoing ? " outgoing" : " incoming"}${highlightedId === message.id ? " flash" : ""}`}
          >
            <div
              className="bubble"
              onClick={(e) => openPopup(message, e.currentTarget)}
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
              <div className="bubble-body">{message.body}</div>
              <div className="bubble-meta">
                {formatTime(new Date(message.timestamp))}
                {message.isOutgoing && message.id === lastOutgoing?.id && (
                  <span className="bubble-status"> · {statusLabel(message.status)}</span>
                )}
              </div>
              {message.reaction && (
                <button
                  type="button"
                  className="reaction-chip"
                  onClick={(e) => {
                    e.stopPropagation();
                    pickReaction(message.id, message.reaction as string);
                  }}
                  aria-label={`Remove ${message.reaction} reaction`}
                  title="Remove reaction"
                >
                  {message.reaction}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {popup && popupMessage && (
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
            transform: popup.outgoing ? "translateX(-100%)" : undefined,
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
                  and Starred (Kristin's exclusions). */}
              <button
                type="button"
                className="bubble-menu-item"
                onClick={() => void copyMessage(popupMessage.body)}
              >
                Copy
              </button>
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
                onClick={() => setPopup({ ...popup, picker: true })}
              >
                React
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
        </div>
      )}

      {pickerOpen && (
        <PickerDrawer
          onInsertEmoji={(emoji) => {
            setDraft((d) => d + emoji);
            inputRef.current?.focus();
          }}
          onSelectGif={stageGif}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {staged.length > 0 && (
        <div className="staged-row" aria-label="Staged attachments">
          {staged.map((name, i) => (
            <span key={`${name}-${i}`} className="staged-chip">
              <span className="staged-chip-name">{name}</span>
              <button
                type="button"
                className="staged-chip-remove"
                onClick={() => setStaged((prev) => prev.filter((_, j) => j !== i))}
                aria-label={`Remove ${name}`}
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
                  not needed (round 3). */}
              <button
                type="button"
                className="composer-icon-button"
                onClick={() => setAttachOpen((v) => !v)}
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
              aria-label="Emoji, GIFs and stickers"
              aria-expanded={pickerOpen}
              title="Emoji, GIFs and stickers"
            >
              <EmojiIcon size={26} />
            </button>
            <input
              ref={inputRef}
              className="composer-input"
              type="text"
              placeholder="Relay message"
              value={draft}
              onChange={(e) => setDraft(e.currentTarget.value)}
              aria-label="Relay message"
            />
            {showMic ? (
              <button
                type="button"
                className="mic-button"
                onClick={() => setVoiceOpen(true)}
                aria-label="Voice message"
                title="Voice message"
              >
                <MicIcon size={24} />
              </button>
            ) : (
              <button
                type="submit"
                className="send-button"
                aria-label="Send message"
              >
                <SendIcon size={22} />
              </button>
            )}
          </form>
        </>
      )}

      {forwardMessage && (
        <Dialog
          title="Forward to…"
          cancelLabel="Cancel"
          onClose={() => setForwardMessage(null)}
        >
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
