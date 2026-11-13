import { useEffect, useMemo, useRef, useState } from "react";
import type { Conversation } from "../lib/types";
import { GROUP_ORDER, formatListTime, groupFor, type DateGroup } from "../lib/dateGroups";
import {
  CATEGORY_ORDER,
  classifyConversation,
  type MessageCategory,
} from "../lib/categories";
import { Avatar } from "./Avatar";
import { CategoryTabs, type CategoryTabData } from "./CategoryTabs";
import { MoreVertIcon, SearchIcon } from "./icons";

interface ConversationListProps {
  conversations: Conversation[];
  selectedId: string | null;
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (id: string) => void;
  onOpenSettings: () => void;
  onMarkAllRead: () => void;
}

export function ConversationList({
  conversations,
  selectedId,
  query,
  onQueryChange,
  onSelect,
  onOpenSettings,
  onMarkAllRead,
}: ConversationListProps) {
  const [category, setCategory] = useState<MessageCategory | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // Close the overflow menu on an outside click or Escape.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  // Category per conversation, from its latest message (like the mobile app).
  const categoryById = useMemo(() => {
    const map = new Map<string, MessageCategory>();
    for (const conversation of conversations) {
      map.set(conversation.id, classifyConversation(conversation));
    }
    return map;
  }, [conversations]);

  // Tabs: All plus every category with at least one conversation.
  const tabs = useMemo<CategoryTabData[]>(() => {
    const unreadByCategory = new Map<MessageCategory, number>();
    let allUnread = 0;
    for (const conversation of conversations) {
      allUnread += conversation.unread;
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
  }, [conversations, categoryById]);

  const trimmed = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    let list = conversations;
    if (category !== null) {
      list = list.filter((c) => categoryById.get(c.id) === category);
    }
    if (trimmed) {
      list = list.filter(
        (c) =>
          c.title.toLowerCase().includes(trimmed) ||
          c.lastMessage.toLowerCase().includes(trimmed),
      );
    }
    return list;
  }, [conversations, category, categoryById, trimmed]);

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
          <SearchIcon size={19} />
        </span>
        <input
          className="search-pill"
          type="search"
          placeholder="Search conversations"
          value={query}
          onChange={(e) => onQueryChange(e.currentTarget.value)}
          aria-label="Search conversations"
        />
        <div className="search-menu-anchor" ref={menuRef}>
          <button
            type="button"
            className="search-menu-button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label="More options"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="More options"
          >
            <MoreVertIcon size={22} />
          </button>
          {menuOpen && (
            <div className="search-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                className="search-menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSettings();
                }}
              >
                Settings
              </button>
              <button
                type="button"
                role="menuitem"
                className="search-menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  onMarkAllRead();
                }}
              >
                Mark all as read
              </button>
            </div>
          )}
        </div>
      </div>

      <CategoryTabs tabs={tabs} selected={category} onSelect={setCategory} />

      <div className="conversation-list" role="list">
        {filtered.length === 0 && (
          <div className="empty-state">
            <p className="empty-title">No conversations found</p>
            <p className="empty-body">Try a different search or category.</p>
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
