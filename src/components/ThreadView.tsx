import { useEffect, useRef, useState } from "react";
import type { Conversation, Message } from "../lib/types";
import { formatTime } from "../lib/dateGroups";
import { Avatar } from "./Avatar";
import { PickerDrawer } from "./PickerDrawer";
import {
  AddCircleIcon,
  BackspaceIcon,
  EmojiIcon,
  MicIcon,
  RelayLogo,
  SendIcon,
} from "./icons";

interface ThreadViewProps {
  conversation: Conversation | null;
  messages: Message[];
  onSend: (conversationId: string, body: string) => void;
}

/** Drop the last grapheme (a whole emoji), like the mobile composer. */
function dropLastGrapheme(text: string): string {
  const chars = Array.from(text);
  chars.pop();
  return chars.join("");
}

export function ThreadView({ conversation, messages, onSend }: ThreadViewProps) {
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [staged, setStaged] = useState<string[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachRef = useRef<HTMLDivElement>(null);

  // Keep the thread pinned to the latest message.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, conversation?.id]);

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

  // Switching conversations closes the picker and clears staged files.
  useEffect(() => {
    setPickerOpen(false);
    setVoiceOpen(false);
    setStaged([]);
    setDraft("");
  }, [conversation?.id]);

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
            Link your phone from the mobile app&apos;s Settings → Linked devices
            to see your messages here.
          </p>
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

  const lastOutgoing = [...messages].reverse().find((m) => m.isOutgoing);
  const showMic = draft.trim().length === 0;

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
      </header>

      <div className="message-list" ref={listRef}>
        {messages.map((message) => (
          <div
            key={message.id}
            className={`message-row${message.isOutgoing ? " outgoing" : " incoming"}`}
          >
            <div className="bubble">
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
            </div>
          </div>
        ))}
      </div>

      {pickerOpen && (
        <PickerDrawer
          onInsertEmoji={(emoji) => {
            setDraft((d) => d + emoji);
            inputRef.current?.focus();
          }}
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
            {pickerOpen ? (
              <button
                type="button"
                className="composer-icon-button"
                onClick={() => setDraft((d) => dropLastGrapheme(d))}
                aria-label="Delete last character"
                title="Delete last character"
              >
                <BackspaceIcon size={24} />
              </button>
            ) : (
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
            )}
            {attachOpen && !pickerOpen && (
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
