import { useEffect, useMemo, useState } from "react";
import type { AvatarSource, Conversation, ListView, ScheduledMessage, SortOrder } from "../lib/types";
import { formatListTime, formatTime } from "../lib/dateGroups";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import type { MessageCategory } from "../lib/categories";
import { sectionConversations } from "../lib/listSections";
import { Avatar } from "./Avatar";
import { GroupAvatar } from "./GroupAvatar";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { ArchiveIcon, CloseDrawerIcon, FilterIcon, ScheduleIcon, SearchIcon, VolumeMuteIcon } from "./icons";

export interface ConversationListActions {
  onTogglePin: (id: string) => void;
  onToggleArchive: (id: string) => void;
  onToggleMute: (id: string) => void;
  onToggleUnread: (id: string) => void;
  onToggleBlock: (id: string) => void;
  /** Immediate delete (bulk bar). */
  onDelete: (id: string) => void;
  /** Delete via the confirm dialog (context menu). */
  onRequestDelete: (id: string) => void;
}

interface ConversationListProps {
  /** Conversations for the current list view, already sorted by App. */
  conversations: Conversation[];
  /** The list sort order (App-owned, persisted) + its setter. */
  sort: SortOrder;
  onSortChange: (sort: SortOrder) => void;
  listView: ListView;
  selectedId: string | null;
  query: string;
  onQueryChange: (query: string) => void;
  category: MessageCategory | null;
  categoryById: Map<string, MessageCategory>;
  pinnedIds: string[];
  mutedIds: string[];
  blockedIds: string[];
  /** Settings → Conversations: hide avatars in list rows when off. */
  showAvatars: boolean;
  /** Settings → Conversations: clamp the preview to 1 or 2 lines. */
  previewLines: 1 | 2;
  onSelect: (id: string) => void;
  /** Back to the conversation list from the Scheduled/Archived views. */
  onCloseView: () => void;
  actions: ConversationListActions;
  /** Messages waiting for their send time (the Scheduled view). */
  scheduled: ScheduledMessage[];
  /** Cancel a scheduled message (removes it from the Scheduled view). */
  onCancelScheduled: (id: string) => void;
  /**
   * Connected, and the phone reports it is not the default SMS app:
   * show the persistent live-sync warning above the search pill. It
   * has no dismiss — it clears on its own when the phone reports it
   * is the default again.
   */
  showDefaultSmsWarning: boolean;
  /**
   * Resolve a 1:1 address to its cached avatar (Slice 5) — null when
   * there is no contact, no photo, or no downloaded file yet.
   * Absent outside the desktop app (the preview has no directory).
   */
  avatarFor?: (address: string) => AvatarSource | null;
  /** Request one contact photo (the row's request-on-render). */
  onRequestAvatar?: (address: string) => void;
  /**
   * Resolve a member address to its contact name for the group-row
   * minis (Slice 5 §9, question 3 — two overlapping minis like the
   * phone). Null when the address has no contact name; the mini then
   * falls back to the raw address, like the thread subtitle.
   */
  resolveContactName?: (address: string) => string | null;
}

/**
 * Middle column: the search pill (clean — no menu, per the round-3
 * mockups), then the conversation list grouped by date with a Pinned
 * section above Today. The first section header carries the sort
 * control (filter icon, right end) — "Most recent first" or "Unread
 * first"; with Unread first the unread conversations come first in
 * their own "Unread" section, then the read remainder date-grouped.
 * Right-clicking a row opens the context menu (Pin, Archive, Mute,
 * Mark unread, Select Multiple, Block, Delete — no "Move to vault").
 * Select Multiple enters multi-select mode with checkboxes and a
 * bulk action bar.
 *
 * Blocked conversations mirror mobile exactly (v1.25.3): they are
 * neither deleted nor hidden — they render at the bottom of the list
 * under an uppercase BLOCKED section header, with the orange row
 * treatment and a "Blocked" label on the preview. They never appear in
 * the Pinned section and do not participate in multi-select; their
 * right-click menu offers only Unblock and Delete.
 *
 * Scheduled and Archived are separate list views: Scheduled lists the
 * messages waiting for their send time (soonest first), with a cancel
 * button on each; Archived lists the archived conversations, with
 * Unarchive in their context menu.
 */
export function ConversationList({
  conversations,
  sort,
  onSortChange,
  listView,
  selectedId,
  query,
  onQueryChange,
  category,
  categoryById,
  pinnedIds,
  mutedIds,
  blockedIds,
  showAvatars,
  previewLines,
  onSelect,
  onCloseView,
  actions,
  scheduled,
  onCancelScheduled,
  showDefaultSmsWarning,
  avatarFor,
  onRequestAvatar,
  resolveContactName,
}: ConversationListProps) {
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [multiSelected, setMultiSelected] = useState<Set<string> | null>(null);
  // The sort menu's anchor (the sort button's bottom-right corner).
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const mutedSet = useMemo(() => new Set(mutedIds), [mutedIds]);
  const blockedSet = useMemo(() => new Set(blockedIds), [blockedIds]);

  const trimmed = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    let list = conversations;
    if (listView === "conversations" && category !== null) {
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
  }, [conversations, listView, category, categoryById, trimmed]);

  // Scheduled messages, soonest first, filtered by the search pill
  // (title or message body) like the conversation list.
  const filteredScheduled = useMemo(() => {
    const sorted = [...scheduled].sort((a, b) => a.sendAt - b.sendAt);
    if (!trimmed) return sorted;
    return sorted.filter(
      (s) =>
        s.title.toLowerCase().includes(trimmed) ||
        s.body.toLowerCase().includes(trimmed),
    );
  }, [scheduled, trimmed]);

  // Scheduled day groups (Today / Tomorrow / weekday / date), like the
  // conversation list's date groups. Searching flattens the list.
  const scheduledGroups = useMemo(() => {
    if (trimmed) return null;
    const byGroup = new Map<string, ScheduledMessage[]>();
    for (const item of filteredScheduled) {
      const group = groupForSend(item.sendAt);
      const list = byGroup.get(group) ?? [];
      list.push(item);
      byGroup.set(group, list);
    }
    return [...byGroup.entries()];
  }, [filteredScheduled, trimmed]);

  // Mirror mobile: blocked conversations are partitioned out and render
  // at the bottom under a BLOCKED header. `filter` is stable, so the sort
  // order is preserved within each group — nothing moves for anyone who
  // has blocked nothing.
  const active = useMemo(
    () => filtered.filter((c) => !blockedSet.has(c.id)),
    [filtered, blockedSet],
  );
  const blocked = useMemo(
    () => filtered.filter((c) => blockedSet.has(c.id)),
    [filtered, blockedSet],
  );

  // Pinned first (above Today, like mobile), then the rest by date group.
  // Searching flattens the list (like the mobile app). Pinned is split
  // from ACTIVE conversations only — a blocked conversation never appears
  // in the Pinned section.
  const pinned = useMemo(
    () =>
      listView === "conversations" && !trimmed
        ? active.filter((c) => pinnedSet.has(c.id))
        : [],
    [active, listView, pinnedSet, trimmed],
  );
  // The main sections: date groups, or (with "Unread first") an
  // "Unread" section first and the read remainder date-grouped —
  // the sectioning lives in `sectionConversations` so the layout is
  // unit-tested. In the conversations view the pinned rows live in
  // their own section above; in the archived view there is no
  // pinned section, so pinned conversations stay in their section.
  const sections = useMemo(() => {
    if (trimmed) return null;
    const rest =
      listView === "conversations"
        ? active.filter((c) => !pinnedSet.has(c.id))
        : active;
    return sectionConversations(rest, sort);
  }, [active, pinnedSet, trimmed, listView, sort]);

  // The sort menu anchors to the sort button's bottom-right corner
  // (the menu right-aligns to it).
  const openSortMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setSortMenu({ x: rect.right, y: rect.bottom });
  };

  const menuItems = (conversation: Conversation): ContextMenuItem[] => {
    const isPinned = pinnedSet.has(conversation.id);
    const isMuted = mutedSet.has(conversation.id);
    const isBlocked = blockedSet.has(conversation.id);
    // Mirror mobile: a blocked row's only two actions are explicit —
    // Unblock and Delete. No pin/archive/mute/select on a blocked row.
    if (isBlocked) {
      return [
        {
          label: "Unblock",
          onSelect: () => actions.onToggleBlock(conversation.id),
        },
        {
          label: "Delete",
          destructive: true,
          onSelect: () => actions.onRequestDelete(conversation.id),
        },
      ];
    }
    const archived = listView === "archived";
    const items: ContextMenuItem[] = [];
    if (!archived) {
      items.push({
        label: isPinned ? "Unpin" : "Pin",
        onSelect: () => actions.onTogglePin(conversation.id),
      });
    }
    items.push({
      label: archived ? "Unarchive" : "Archive",
      onSelect: () => actions.onToggleArchive(conversation.id),
    });
    items.push({
      label: isMuted ? "Unmute" : "Mute",
      onSelect: () => actions.onToggleMute(conversation.id),
    });
    items.push({
      label: conversation.unread > 0 ? "Mark read" : "Mark unread",
      onSelect: () => actions.onToggleUnread(conversation.id),
    });
    if (!archived) {
      items.push({
        label: "Select Multiple",
        onSelect: () => setMultiSelected(new Set([conversation.id])),
      });
    }
    items.push({
      label: "Block",
      destructive: true,
      onSelect: () => actions.onToggleBlock(conversation.id),
    });
    items.push({
      label: "Delete",
      destructive: true,
      onSelect: () => actions.onRequestDelete(conversation.id),
    });
    return items;
  };

  const toggleMultiSelect = (id: string) => {
    setMultiSelected((prev) => {
      if (prev === null) return prev;
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const bulkAction = (fn: (id: string) => void) => {
    if (!multiSelected) return;
    // Blocked rows never participate in multi-select: they cannot be
    // checked, and this guard covers the edge where one was blocked from
    // the detail pane while already selected.
    for (const id of multiSelected) {
      if (!blockedSet.has(id)) fn(id);
    }
    setMultiSelected(null);
  };

  const rowProps = (conversation: Conversation) => {
    // Mirror mobile: blocked rows use the plain row — no checkbox, no
    // selection visuals — and a tap still opens the thread.
    const isBlocked = blockedSet.has(conversation.id);
    return {
      conversation,
      selected: conversation.id === selectedId,
      blocked: isBlocked,
      muted: mutedSet.has(conversation.id),
      showAvatars,
      multiSelect: multiSelected !== null && !isBlocked,
      multiChecked: multiSelected?.has(conversation.id) ?? false,
      avatarFor,
      onRequestAvatar,
      resolveContactName,
      onClick: () => {
        if (multiSelected !== null && !isBlocked) toggleMultiSelect(conversation.id);
        else onSelect(conversation.id);
      },
      onContextMenu: (e: React.MouseEvent) => {
        e.preventDefault();
        if (multiSelected !== null) return;
        setMenu({ x: e.clientX, y: e.clientY, id: conversation.id });
      },
    };
  };

  return (
    <div className="list-pane">
      {showDefaultSmsWarning && (
        <div className="default-sms-banner" role="alert">
          Relay on your phone isn't your default messaging app, so new
          messages won't reach this computer. Set Relay as the default
          on your phone to turn on live sync.
        </div>
      )}
      <div className={`search-wrap${listView !== "conversations" ? " has-close" : ""}`}>
        <span className="search-icon" aria-hidden="true">
          <SearchIcon size={19} />
        </span>
        <input
          className="search-pill"
          type="search"
          placeholder={
            listView === "scheduled"
              ? "Search scheduled"
              : listView === "archived"
                ? "Search archived"
                : "Search conversations"
          }
          value={query}
          onChange={(e) => onQueryChange(e.currentTarget.value)}
          aria-label="Search conversations"
        />
        {listView !== "conversations" && (
          <button
            type="button"
            className="search-close"
            onClick={onCloseView}
            aria-label="Back to conversations"
            title="Back to conversations"
          >
            <CloseDrawerIcon size={22} />
          </button>
        )}
      </div>

      {multiSelected !== null && (
        <div className="bulk-bar" role="toolbar" aria-label="Bulk actions">
          <span className="bulk-count">
            {multiSelected.size} selected
          </span>
          <button
            type="button"
            className="bulk-button"
            disabled={multiSelected.size === 0}
            onClick={() => bulkAction(actions.onToggleArchive)}
          >
            Archive
          </button>
          <button
            type="button"
            className="bulk-button"
            disabled={multiSelected.size === 0}
            onClick={() => bulkAction(actions.onToggleMute)}
          >
            Mute
          </button>
          <button
            type="button"
            className="bulk-button"
            disabled={multiSelected.size === 0}
            onClick={() =>
              bulkAction((id) => {
                const c = conversations.find((conv) => conv.id === id);
                if (c && c.unread > 0) actions.onToggleUnread(id);
              })
            }
          >
            Mark read
          </button>
          <button
            type="button"
            className="bulk-button destructive"
            disabled={multiSelected.size === 0}
            onClick={() => bulkAction(actions.onDelete)}
          >
            Delete
          </button>
          <button
            type="button"
            className="bulk-button"
            onClick={() => setMultiSelected(null)}
          >
            Done
          </button>
        </div>
      )}

      <div
        className={`conversation-list${previewLines === 1 ? " preview-1" : ""}`}
        role="list"
      >
        {listView === "scheduled" && filteredScheduled.length === 0 && (
          <div className="empty-state">
            <span className="empty-state-icon">
              <ScheduleIcon size={48} />
            </span>
            <p className="empty-title">No scheduled messages</p>
            <p className="empty-body">
              Messages you schedule will wait here until it is time to send them.
            </p>
          </div>
        )}

        {listView === "scheduled" &&
          (scheduledGroups === null
            ? filteredScheduled.map((item) => (
                <ScheduledRowItem
                  key={item.id}
                  item={item}
                  showAvatars={showAvatars}
                  onOpen={onSelect}
                  onCancel={onCancelScheduled}
                />
              ))
            : scheduledGroups.map(([group, list]) => (
                <div key={group}>
                  <div className="group-header">{group}</div>
                  {list.map((item) => (
                    <ScheduledRowItem
                      key={item.id}
                      item={item}
                      showAvatars={showAvatars}
                      onOpen={onSelect}
                      onCancel={onCancelScheduled}
                    />
                  ))}
                </div>
              )))}

        {listView === "archived" && filtered.length === 0 && (
          <div className="empty-state">
            <span className="empty-state-icon">
              <ArchiveIcon size={48} />
            </span>
            <p className="empty-title">Nothing archived</p>
            <p className="empty-body">
              Conversations you archive will show up here.
            </p>
          </div>
        )}

        {listView === "conversations" && filtered.length === 0 && (
          <div className="empty-state">
            <p className="empty-title">No conversations found</p>
            <p className="empty-body">Try a different search or category.</p>
          </div>
        )}

        {listView !== "scheduled" && pinned.length > 0 && (
          <div>
            <div className="group-header">Pinned</div>
            {pinned.map((conversation) => (
              <ConversationRow key={conversation.id} {...rowProps(conversation)} />
            ))}
          </div>
        )}

        {listView !== "scheduled" &&
          (sections === null
            ? active.map((conversation) => (
                <ConversationRow key={conversation.id} {...rowProps(conversation)} />
              ))
            : sections.map((section, sectionIndex) => (
                <div key={section.title}>
                  <div className="group-header">
                    {section.title}
                    {/* The sort control: once, on the first main
                        section header (the first date group, or the
                        Unread section) — never repeated per group,
                        and never on Pinned / BLOCKED / scheduled. */}
                    {sectionIndex === 0 && (
                      <button
                        type="button"
                        className="group-sort-button"
                        onClick={openSortMenu}
                        aria-label="Sort conversations"
                        title="Sort conversations"
                      >
                        <FilterIcon size={16} />
                      </button>
                    )}
                  </div>
                  {section.conversations.map((conversation) => (
                    <ConversationRow key={conversation.id} {...rowProps(conversation)} />
                  ))}
                </div>
              )))}

        {listView !== "scheduled" && blocked.length > 0 && (
          <div>
            <div className="group-header">BLOCKED</div>
            {blocked.map((conversation) => (
              <ConversationRow key={conversation.id} {...rowProps(conversation)} />
            ))}
          </div>
        )}
      </div>

      {menu &&
        (() => {
          const conversation = conversations.find((c) => c.id === menu.id);
          if (!conversation) return null;
          return (
            <ContextMenu
              x={menu.x}
              y={menu.y}
              items={menuItems(conversation)}
              onClose={() => setMenu(null)}
            />
          );
        })()}

      {sortMenu !== null && (
        <ContextMenu
          x={sortMenu.x}
          y={sortMenu.y}
          alignRight
          items={[
            {
              label: "Most recent first",
              selected: sort === "recent",
              onSelect: () => onSortChange("recent"),
            },
            {
              label: "Unread first",
              selected: sort === "unread",
              onSelect: () => onSortChange("unread"),
            },
          ]}
          onClose={() => setSortMenu(null)}
        />
      )}
    </div>
  );
}

function ConversationRow({
  conversation,
  selected,
  blocked,
  muted,
  showAvatars,
  multiSelect,
  multiChecked,
  avatarFor,
  onRequestAvatar,
  resolveContactName,
  onClick,
  onContextMenu,
}: {
  conversation: Conversation;
  selected: boolean;
  blocked: boolean;
  muted: boolean;
  showAvatars: boolean;
  multiSelect: boolean;
  multiChecked: boolean;
  avatarFor?: (address: string) => AvatarSource | null;
  onRequestAvatar?: (address: string) => void;
  resolveContactName?: (address: string) => string | null;
  onClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  // 1:1 rows show the contact photo when one is cached. Group rows
  // show the first two members as overlapping minis, like the phone
  // (Slice 5 §9, question 3 — two overlapping minis, Kristin's call);
  // a group with no member addresses falls back to title initials.
  // The requests fire on render — the download manager dedupes and
  // checks the cache before anything goes on the wire.
  const address = !conversation.isGroup
    ? (conversation.phoneNumber ?? conversation.addresses?.[0] ?? null)
    : null;
  const avatar = address !== null ? (avatarFor?.(address) ?? null) : null;
  const memberAddresses = useMemo(
    () =>
      conversation.isGroup
        ? (conversation.addresses ?? conversation.participants ?? []).slice(0, 2)
        : [],
    [conversation.isGroup, conversation.addresses, conversation.participants],
  );
  // A joined key, so the request effect re-runs exactly when the
  // member list changes (the array identity is not stable).
  const memberKey = memberAddresses.join("\0");
  // The avatar paths this row renders (1:1 path + member paths):
  // the connect-time directory upsert can INVALIDATE a cached avatar
  // (the phone's photo version moved — the file is deleted, the path
  // clears) while the row stays mounted, and the request effect's
  // deps (address, members) don't change — without this key the row
  // never re-requests and the avatar stays gone until a remount
  // (a category click). A path change re-fires the request; the
  // download manager cache-checks first, so a landed download
  // re-fires once and returns cached.
  const avatarPathsKey = [
    avatar?.path ?? "",
    ...memberAddresses.map((m) => avatarFor?.(m)?.path ?? ""),
  ].join("\0");
  useEffect(() => {
    if (address !== null) onRequestAvatar?.(address);
    for (const member of memberAddresses) onRequestAvatar?.(member);
  }, [address, memberKey, avatarPathsKey, onRequestAvatar]);

  return (
    <button
      type="button"
      role="listitem"
      className={`conversation-row${selected ? " selected" : ""}${blocked ? " blocked" : ""}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      {multiSelect ? (
        <span
          className={`row-checkbox${multiChecked ? " checked" : ""}`}
          aria-hidden="true"
        >
          {multiChecked ? "✓" : ""}
        </span>
      ) : showAvatars ? (
        conversation.isGroup && memberAddresses.length > 0 ? (
          <GroupAvatar
            members={memberAddresses.map((memberAddress) => ({
              label:
                resolveContactName?.(memberAddress) ??
                formatPhoneNumberForDisplay(memberAddress),
              photo: avatarFor?.(memberAddress) ?? null,
            }))}
          />
        ) : (
          <Avatar
            title={conversation.title}
            photoSrc={avatar?.src ?? null}
            photoPath={avatar?.path ?? null}
            photoVersion={avatar?.version ?? null}
          />
        )
      ) : null}
      <span className="row-text">
        <span className="row-top">
          <span className="row-title">{conversation.title}</span>
          {muted && (
            <span className="row-muted" aria-label="Muted">
              <VolumeMuteIcon size={14} />
            </span>
          )}
          <span className="row-time">{formatListTime(conversation.lastMessageAt)}</span>
        </span>
        <span className="row-bottom">
          <span className="row-preview">
            {blocked && (
              <>
                <span className="row-blocked-label">Blocked</span>
                <span> · </span>
              </>
            )}
            {conversation.lastMessage}
          </span>
          {conversation.unread > 0 && (
            <span className="unread-badge">{conversation.unread}</span>
          )}
        </span>
      </span>
    </button>
  );
}

/** Day label for a future send time: Today / Tomorrow / weekday / date. */
function groupForSend(sendAt: number, now: Date = new Date()): string {
  const date = new Date(sendAt);
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfDay = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
  const daysAhead = Math.round((startOfDay - startOfToday) / (24 * 60 * 60 * 1000));
  if (daysAhead <= 0) return "Today";
  if (daysAhead === 1) return "Tomorrow";
  if (daysAhead < 7) return date.toLocaleDateString(undefined, { weekday: "long" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * A scheduled message, rendered like a conversation row (avatar, title,
 * preview) with the send time as a blue third line and the cancel × in
 * the timestamp spot. Tapping the row opens the conversation; the ×
 * cancels without opening it.
 */
function ScheduledRowItem({
  item,
  showAvatars,
  onOpen,
  onCancel,
}: {
  item: ScheduledMessage;
  showAvatars: boolean;
  onOpen: (conversationId: string) => void;
  onCancel: (id: string) => void;
}) {
  return (
    <div
      className="scheduled-row"
      role="button"
      tabIndex={0}
      onClick={() => onOpen(item.conversationId)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen(item.conversationId);
        }
      }}
    >
      {showAvatars && <Avatar title={item.title} />}
      <span className="row-text">
        <span className="row-top">
          <span className="row-title">{item.title}</span>
          <button
            type="button"
            className="scheduled-row-cancel"
            onClick={(e) => {
              e.stopPropagation();
              onCancel(item.id);
            }}
            aria-label={`Cancel scheduled message to ${item.title}`}
            title="Cancel"
          >
            ×
          </button>
        </span>
        <span className="row-bottom">
          <span className="row-preview">{item.body}</span>
        </span>
        <span className="row-sends">Sends {formatSendTime(item.sendAt)}</span>
      </span>
    </div>
  );
}

/** "Today at 8:00 PM" / "Tomorrow at 9:00 AM" / "11/14 at 12:00 PM". */
function formatSendTime(sendAt: number): string {
  const date = new Date(sendAt);
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const time = formatTime(date);
  if (sameDay(date, now)) return `Today at ${time}`;
  if (sameDay(date, tomorrow)) return `Tomorrow at ${time}`;
  return `${date.getMonth() + 1}/${date.getDate()} at ${time}`;
}
