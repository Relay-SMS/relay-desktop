import { useEffect, useMemo, useRef, useState } from "react";
import type { Conversation, Message } from "../lib/types";
import { formatTime } from "../lib/dateGroups";
import { loadJson, saveJson } from "../lib/prefs";
import type { KlipyGif } from "../lib/klipy";
import { Avatar } from "./Avatar";
import { PickerDrawer } from "./PickerDrawer";
import {
  AddCircleIcon,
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
  onSend: (conversationId: string, body: string) => void;
  onReact: (conversationId: string, messageId: string, emoji: string) => void;
  onDeleteMessage: (conversationId: string, messageId: string) => void;
  detailOpen: boolean;
  onToggleDetail: () => void;
  onOpenSettings: () => void;
}

const RECENT_REACTIONS_KEY = "relay.recentReactions";
const DEFAULT_RECENTS = ["❤️", "😂", "👍", "😮", "😢", "😡"];

/** Extra emojis behind the "+" in the quick-reaction popup. */
const MORE_REACTIONS = [
  "😍", "🥰", "😘", "😊", "🤔", "😅",
  "😭", "😴", "🤯", "🥳", "👏", "🙏",
  "💪", "👋", "🔥", "🎉", "💯", "🙌",
  "😎", "🤣", "😉", "😇", "🥺", "😤",
];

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
}

export function ThreadView({
  conversation,
  messages,
  onSend,
  onReact,
  onDeleteMessage,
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
  const [hoverPopup, setHoverPopup] = useState<PopupAnchor | null>(null);
  const [menuPopup, setMenuPopup] = useState<PopupAnchor | null>(null);
  const [reactionsExpanded, setReactionsExpanded] = useState(false);
  const [recents, setRecents] = useState<string[]>(loadRecents);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachRef = useRef<HTMLDivElement>(null);
  const phoneRef = useRef<HTMLDivElement>(null);
  const hoverCloseTimer = useRef<number | null>(null);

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

  // Close the bubble menu on Escape or when the list scrolls.
  useEffect(() => {
    if (!menuPopup) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuPopup(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".bubble-menu") && !target.closest(".bubble")) {
        setMenuPopup(null);
      }
    };
    const onScroll = () => setMenuPopup(null);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menuPopup]);

  // Switching conversations closes the picker, popups, and search.
  useEffect(() => {
    setPickerOpen(false);
    setVoiceOpen(false);
    setStaged([]);
    setDraft("");
    setSearchOpen(false);
    setSearchQuery("");
    setHoverPopup(null);
    setMenuPopup(null);
  }, [conversation?.id]);

  useEffect(() => {
    return () => {
      if (hoverCloseTimer.current !== null) {
        window.clearTimeout(hoverCloseTimer.current);
      }
    };
  }, []);

  const visibleMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) => m.body.toLowerCase().includes(q));
  }, [messages, searchQuery]);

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

  const send = () => {
    const body = draft.trim();
    if (!body) return;
    onSend(conversation.id, body);
    setDraft("");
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

  const cancelHoverClose = () => {
    if (hoverCloseTimer.current !== null) {
      window.clearTimeout(hoverCloseTimer.current);
      hoverCloseTimer.current = null;
    }
  };

  const scheduleHoverClose = () => {
    cancelHoverClose();
    hoverCloseTimer.current = window.setTimeout(() => setHoverPopup(null), 120);
  };

  const onBubbleHover = (messageId: string, el: HTMLElement, outgoing: boolean) => {
    if (menuPopup) return;
    cancelHoverClose();
    if (hoverPopup?.messageId !== messageId) setReactionsExpanded(false);
    const rect = el.getBoundingClientRect();
    setHoverPopup({
      messageId,
      x: outgoing ? rect.right : rect.left,
      y: rect.top,
      outgoing,
    });
  };

  const pickReaction = (messageId: string, emoji: string) => {
    onReact(conversation.id, messageId, emoji);
    setRecents((prev) => {
      const next = [emoji, ...prev.filter((e) => e !== emoji)].slice(0, 6);
      saveJson(RECENT_REACTIONS_KEY, next);
      return next;
    });
    setHoverPopup(null);
    setMenuPopup(null);
    setReactionsExpanded(false);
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
    setMenuPopup(null);
  };

  const lastOutgoing = [...messages].reverse().find((m) => m.isOutgoing);
  const showMic = draft.trim().length === 0;
  const hoverMessage = hoverPopup
    ? messages.find((m) => m.id === hoverPopup.messageId)
    : undefined;
  const menuMessage = menuPopup
    ? messages.find((m) => m.id === menuPopup.messageId)
    : undefined;

  return (
    <div className="thread-pane">
      <header className="thread-header">
        <Avatar title={conversation.title} size={40} />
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
            className={`message-row${message.isOutgoing ? " outgoing" : " incoming"}`}
            onMouseLeave={scheduleHoverClose}
          >
            <div
              className="bubble"
              onMouseEnter={(e) =>
                onBubbleHover(message.id, e.currentTarget, message.isOutgoing)
              }
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setHoverPopup(null);
                setMenuPopup((prev) =>
                  prev?.messageId === message.id
                    ? null
                    : {
                        messageId: message.id,
                        x: message.isOutgoing ? rect.right : rect.left,
                        y: rect.bottom,
                        outgoing: message.isOutgoing,
                      },
                );
              }}
            >
              {message.senderName && (
                <div className="bubble-sender">{message.senderName}</div>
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

      {hoverPopup && hoverMessage && !menuPopup && (
        <div
          className={`quick-reactions${hoverPopup.outgoing ? " outgoing" : ""}${reactionsExpanded ? " expanded" : ""}`}
          style={{
            left: hoverPopup.x,
            top: hoverPopup.y,
            transform: hoverPopup.outgoing
              ? "translate(-100%, calc(-100% - 6px))"
              : "translate(0, calc(-100% - 6px))",
          }}
          onMouseEnter={cancelHoverClose}
          onMouseLeave={scheduleHoverClose}
        >
          {recents.map((emoji) => (
            <button
              key={emoji}
              type="button"
              className={`quick-reaction${hoverMessage.reaction === emoji ? " active" : ""}`}
              onClick={() => pickReaction(hoverMessage.id, emoji)}
              aria-label={`React ${emoji}`}
            >
              {emoji}
            </button>
          ))}
          {reactionsExpanded ? (
            MORE_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className="quick-reaction"
                onClick={() => pickReaction(hoverMessage.id, emoji)}
                aria-label={`React ${emoji}`}
              >
                {emoji}
              </button>
            ))
          ) : (
            <button
              type="button"
              className="quick-reaction more"
              onClick={() => setReactionsExpanded(true)}
              aria-label="More reactions"
            >
              +
            </button>
          )}
        </div>
      )}

      {menuPopup && menuMessage && (
        <div
          className={`bubble-menu${menuPopup.outgoing ? " outgoing" : ""}`}
          style={{
            left: menuPopup.x,
            // Clamp inside the viewport: the menu is ~150px tall, so a
            // bubble near the bottom of the list would otherwise run it
            // off the bottom edge.
            top: Math.min(menuPopup.y + 6, window.innerHeight - 170),
            transform: menuPopup.outgoing ? "translateX(-100%)" : undefined,
          }}
        >
          <div className="bubble-menu-reactions">
            {recents.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className={`quick-reaction${menuMessage.reaction === emoji ? " active" : ""}`}
                onClick={() => pickReaction(menuMessage.id, emoji)}
                aria-label={`React ${emoji}`}
              >
                {emoji}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="bubble-menu-item"
            onClick={() => void copyMessage(menuMessage.body)}
          >
            Copy
          </button>
          <button
            type="button"
            className="bubble-menu-item destructive"
            onClick={() => {
              onDeleteMessage(conversation.id, menuMessage.id);
              setMenuPopup(null);
            }}
          >
            Delete
          </button>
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
