import { useEffect, useRef, useState } from "react";
import type { Conversation, Message } from "../lib/types";
import { formatTime } from "../lib/dateGroups";
import { Avatar } from "./Avatar";

interface ThreadViewProps {
  conversation: Conversation | null;
  messages: Message[];
  onSend: (conversationId: string, body: string) => void;
}

export function ThreadView({ conversation, messages, onSend }: ThreadViewProps) {
  const [draft, setDraft] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  // Keep the thread pinned to the latest message.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, conversation?.id]);

  if (!conversation) {
    return (
      <div className="thread-pane thread-empty">
        <div className="empty-state">
          <p className="empty-title">Select a conversation</p>
          <p className="empty-body">Choose a conversation on the left to read and reply.</p>
        </div>
      </div>
    );
  }

  const send = () => {
    const body = draft.trim();
    if (!body) return;
    onSend(conversation.id, body);
    setDraft("");
  };

  const lastOutgoing = [...messages].reverse().find((m) => m.isOutgoing);

  return (
    <div className="thread-pane">
      <header className="thread-header">
        <Avatar title={conversation.title} size={40} />
        <div className="thread-header-text">
          <span className="thread-title">{conversation.title}</span>
          <span className="thread-subtitle">
            {conversation.isGroup
              ? conversation.participants.join(", ")
              : "Text messages"}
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

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <input
          className="composer-input"
          type="text"
          placeholder="Type a message"
          value={draft}
          onChange={(e) => setDraft(e.currentTarget.value)}
          aria-label="Type a message"
        />
        <button
          type="submit"
          className="send-button"
          disabled={draft.trim().length === 0}
          aria-label="Send message"
        >
          ➤
        </button>
      </form>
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
