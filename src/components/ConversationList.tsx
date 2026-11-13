import { useMemo } from "react";
import type { Conversation } from "../lib/types";
import { GROUP_ORDER, formatListTime, groupFor, type DateGroup } from "../lib/dateGroups";
import { Avatar } from "./Avatar";

interface ConversationListProps {
  conversations: Conversation[];
  selectedId: string | null;
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (id: string) => void;
}

export function ConversationList({
  conversations,
  selectedId,
  query,
  onQueryChange,
  onSelect,
}: ConversationListProps) {
  const trimmed = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!trimmed) return conversations;
    return conversations.filter(
      (c) =>
        c.title.toLowerCase().includes(trimmed) ||
        c.lastMessage.toLowerCase().includes(trimmed),
    );
  }, [conversations, trimmed]);

  // Searching flattens the list (like the mobile app); otherwise group by date.
  const groups = useMemo(() => {
    if (trimmed) return null;
    const byGroup = new Map<DateGroup, Conversation[]>();
    for (const conversation of filtered) {
      const group = groupFor(conversation.lastMessageAt);
      const list = byGroup.get(group) ?? [];
      list.push(conversation);
      byGroup.set(group, list);
    }
    return GROUP_ORDER.filter((g) => (byGroup.get(g) ?? []).length > 0).map(
      (g) => [g, byGroup.get(g) as Conversation[]] as const,
    );
  }, [filtered, trimmed]);

  return (
    <div className="list-pane">
      <div className="search-wrap">
        <span className="search-icon" aria-hidden="true">
          🔍
        </span>
        <input
          className="search-pill"
          type="search"
          placeholder="Search conversations"
          value={query}
          onChange={(e) => onQueryChange(e.currentTarget.value)}
          aria-label="Search conversations"
        />
      </div>

      <div className="conversation-list" role="list">
        {filtered.length === 0 && (
          <div className="empty-state">
            <p className="empty-title">No conversations found</p>
            <p className="empty-body">Try a different search.</p>
          </div>
        )}

        {groups === null
          ? filtered.map((conversation) => (
              <ConversationRow
                key={conversation.id}
                conversation={conversation}
                selected={conversation.id === selectedId}
                onSelect={onSelect}
              />
            ))
          : groups.map(([group, list]) => (
              <div key={group}>
                <div className="group-header">{group}</div>
                {list.map((conversation) => (
                  <ConversationRow
                    key={conversation.id}
                    conversation={conversation}
                    selected={conversation.id === selectedId}
                    onSelect={onSelect}
                  />
                ))}
              </div>
            ))}
      </div>
    </div>
  );
}

function ConversationRow({
  conversation,
  selected,
  onSelect,
}: {
  conversation: Conversation;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      role="listitem"
      className={`conversation-row${selected ? " selected" : ""}`}
      onClick={() => onSelect(conversation.id)}
    >
      <Avatar title={conversation.title} />
      <span className="row-text">
        <span className="row-top">
          <span className="row-title">{conversation.title}</span>
          <span className="row-time">{formatListTime(conversation.lastMessageAt)}</span>
        </span>
        <span className="row-bottom">
          <span className="row-preview">{conversation.lastMessage}</span>
          {conversation.unread > 0 && (
            <span className="unread-badge">{conversation.unread}</span>
          )}
        </span>
      </span>
    </button>
  );
}
