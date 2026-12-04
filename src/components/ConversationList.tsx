import { useMemo, useState } from "react";
import type { AvatarSource, Conversation, ListView, ScheduledMessage, SortOrder } from "../lib/types";
import { formatListTime } from "../lib/dateGroups";
import { deriveAccentVars } from "../lib/accent";
import { showComposerLock } from "../lib/e2e";
import { formatScheduledFor } from "../lib/scheduleTime";
import type { MessageCategory } from "../lib/categories";
import { sectionConversations } from "../lib/listSections";
import { hideSignalPackLink } from "../lib/stickerPacks";
import {
  bulkSelection,
  bulkDeleteConfirmCopy,
  cancelBulkSelect,
  confirmBulkDelete,
  dismissBulkDelete,
  idleBulkSelect,
  requestBulkDelete,
  startBulkSelect,
  toggleBulkSelection,
  type BulkSelectState,
} from "../lib/bulkSelect";
import { Avatar } from "./Avatar";
import { ConversationAvatar } from "./ConversationAvatar";
import { TypingDots } from "./TypingDots";
import type { TypingSendersByConversation } from "../lib/typing";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { Dialog } from "./Dialog";
import { AlertCircleOutlineIcon, ArchiveIcon, CloseCircleIcon, CloseDrawerIcon, ConnectionLostIcon, FilterIcon, LockIcon, ScheduleIcon, SearchIcon, StickerIcon, VolumeMuteIcon } from "./icons";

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
  /**
   * Round 67 item 14 — the selected custom-category tab + the
   * hub's effective membership per conversation (keys
   * `builtin:<name>` / `custom:<id>`). Optional: without them the
   * list filters by `category` + `categoryById` as before.
   */
  customCategoryId?: string | null;
  effectiveCategoryKeysById?: Map<string, Set<string>>;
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
   * show the persistent live-sync warning below the search pill. It
   * has no dismiss — it clears on its own when the phone reports it
   * is the default again.
   */
  showDefaultSmsWarning: boolean;
  /**
   * A linked phone has been unreachable for a while (App holds the
   * delay — the banner waits ~10s so a slow connect doesn't flash
   * it): show the Connection lost banner above the live-sync one.
   * Tapping it opens Settings → Linked devices (see
   * `onOpenConnectionSettings`).
   */
  showConnectionLost: boolean;
  /** Open Settings → Linked devices (the Connection lost tap). */
  onOpenConnectionSettings: () => void;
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
  /**
   * Round 66 — the engine's live typing snapshot (App-owned):
   * conversation id → sender addresses currently typing there.
   * Absent outside the desktop app (the preview has no sync). A
   * conversation with a live typist shows the dots in place of its
   * preview text.
   */
  typingByConversation?: TypingSendersByConversation;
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
  customCategoryId = null,
  effectiveCategoryKeysById,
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
  showConnectionLost,
  onOpenConnectionSettings,
  avatarFor,
  onRequestAvatar,
  resolveContactName,
  typingByConversation,
}: ConversationListProps) {
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  // The multi-select session (idle / selecting / confirming-delete);
  // the transitions live in `lib/bulkSelect` so the session logic is
  // unit-tested. `multiSelected` is the current selection, null
  // outside a session — the bar and the row checkboxes read it.
  const [bulkSelect, setBulkSelect] = useState<BulkSelectState>(idleBulkSelect);
  const multiSelected = bulkSelection(bulkSelect);
  // The sort menu's anchor (the sort button's bottom-right corner).
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const mutedSet = useMemo(() => new Set(mutedIds), [mutedIds]);
  const blockedSet = useMemo(() => new Set(blockedIds), [blockedIds]);

  const trimmed = query.trim().toLowerCase();
  // Round 67 item 14 — a selected custom tab filters by the hub's
  // effective membership (a `custom:<id>` key); a built-in tab
  // filters by the `builtin:<name>` key in the same map, so a
  // conversation the hub assigned elsewhere leaves its classifier
  // tab. Without the map the old single-category lookup applies.
  const filtered = useMemo(() => {
    let list = conversations;
    if (listView === "conversations") {
      if (customCategoryId !== null) {
        const key = `custom:${customCategoryId}`;
        list = list.filter(
          (c) => effectiveCategoryKeysById?.get(c.id)?.has(key) ?? false,
        );
      } else if (category !== null) {
        if (effectiveCategoryKeysById) {
          const key = `builtin:${category}`;
          list = list.filter(
            (c) => effectiveCategoryKeysById.get(c.id)?.has(key) ?? false,
          );
        } else {
          list = list.filter((c) => categoryById.get(c.id) === category);
        }
      }
    }
    if (trimmed) {
      list = list.filter(
        (c) =>
          c.title.toLowerCase().includes(trimmed) ||
          hideSignalPackLink(c.lastMessage).toLowerCase().includes(trimmed),
      );
    }
    return list;
  }, [
    conversations,
    listView,
    category,
    customCategoryId,
    categoryById,
    effectiveCategoryKeysById,
    trimmed,
  ]);

  // Scheduled messages, soonest first, filtered by the search pill
  // (title or message body) like the conversation list.
  const filteredScheduled = useMemo(() => {
    const sorted = [...scheduled].sort((a, b) => a.sendAt - b.sendAt);
    if (!trimmed) return sorted;
    return sorted.filter(
      (s) =>
        s.title.toLowerCase().includes(trimmed) ||
        hideSignalPackLink(s.body).toLowerCase().includes(trimmed),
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
    // Round 36: a note row's only actions are Pin, Archive, Delete —
    // no Mute (notes never ring), no Mark unread (notes have no
    // unread count), no Select Multiple (notes never bulk-select),
    // no Block (there is nobody to block).
    if (conversation.isNote) {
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
        label: "Delete",
        destructive: true,
        onSelect: () => actions.onRequestDelete(conversation.id),
      });
      return items;
    }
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
        onSelect: () => setBulkSelect(startBulkSelect(conversation.id)),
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
    setBulkSelect((prev) => toggleBulkSelection(prev, id));
  };

  const bulkAction = (fn: (id: string) => void) => {
    if (!multiSelected) return;
    // Blocked rows never participate in multi-select: they cannot be
    // checked, and this guard covers the edge where one was blocked from
    // the detail pane while already selected.
    for (const id of multiSelected) {
      if (!blockedSet.has(id)) fn(id);
    }
    setBulkSelect((prev) => cancelBulkSelect(prev));
  };

  // The bulk-delete confirm: hand the selected ids to the delete
  // action and end the session. The Dialog calls onConfirm then
  // onClose, so the close handler below (dismiss) runs after the
  // session has already ended and is a no-op.
  const confirmBulkDeleteAction = () => {
    const { state, deletedIds } = confirmBulkDelete(bulkSelect);
    for (const id of deletedIds) {
      if (!blockedSet.has(id)) actions.onDelete(id);
    }
    setBulkSelect(state);
  };

  const rowProps = (conversation: Conversation) => {
    // Mirror mobile: blocked rows use the plain row — no checkbox, no
    // selection visuals — and a tap still opens the thread. Notes
    // never multi-select either (their menu has no Select Multiple,
    // and a tap during a session opens the note, never checks it).
    const isBlocked = blockedSet.has(conversation.id);
    const inMultiSelect = multiSelected !== null && !isBlocked && !conversation.isNote;
    return {
      conversation,
      selected: conversation.id === selectedId,
      blocked: isBlocked,
      muted: mutedSet.has(conversation.id),
      // Round 66 — a live typist replaces the preview text with the
      // dots (see ConversationRow): the row never grows or shrinks
      // when typing starts or stops.
      typing: (typingByConversation?.[conversation.id]?.length ?? 0) > 0,
      showAvatars,
      multiSelect: inMultiSelect,
      multiChecked: multiSelected?.has(conversation.id) ?? false,
      avatarFor,
      onRequestAvatar,
      resolveContactName,
      onClick: () => {
        if (inMultiSelect) toggleMultiSelect(conversation.id);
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
                : listView === "vault"
                  ? "Search vault"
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

      {(showConnectionLost || showDefaultSmsWarning) && (
        <div className="list-banners">
          {showConnectionLost && (
            <button
              type="button"
              className="list-banner list-banner-error"
              onClick={onOpenConnectionSettings}
            >
              <ConnectionLostIcon size={27} />
              <span className="list-banner-text">
                <span className="list-banner-title">Connection lost</span>
                <span className="list-banner-body">
                  Unable to connect to your phone. Click to check your
                  connection settings.
                </span>
              </span>
            </button>
          )}
          {showDefaultSmsWarning && (
            <div className="list-banner list-banner-warning" role="alert">
              <AlertCircleOutlineIcon size={27} />
              <span className="list-banner-text">
                <span className="list-banner-title">
                  Live sync unavailable
                </span>
                <span className="list-banner-body">
                  Relay on your phone isn't your default messaging app,
                  so new messages won't reach this computer. Set Relay as
                  the default on your phone to turn on live sync.
                </span>
              </span>
            </div>
          )}
        </div>
      )}

      {multiSelected !== null && (
        <div className="bulk-bar" role="toolbar" aria-label="Bulk actions">
          <div className="bulk-bar-top">
            <span className="bulk-count">
              {multiSelected.size} selected
            </span>
            <button
              type="button"
              className="bulk-button"
              onClick={() => setBulkSelect((prev) => cancelBulkSelect(prev))}
            >
              Cancel
            </button>
          </div>
          <div className="bulk-bar-actions">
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
              onClick={() => setBulkSelect((prev) => requestBulkDelete(prev))}
            >
              Delete
            </button>
          </div>
        </div>
      )}

      {bulkSelect.phase === "confirming-delete" &&
        (() => {
          const copy = bulkDeleteConfirmCopy(bulkSelect.selected.size);
          return (
            <Dialog
              title={copy.title}
              body={copy.body}
              confirmLabel="Delete"
              destructive
              onConfirm={confirmBulkDeleteAction}
              onClose={() => setBulkSelect((prev) => dismissBulkDelete(prev))}
            />
          );
        })()}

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
                  conversation={
                    conversations.find((c) => c.id === item.conversationId) ??
                    null
                  }
                  showAvatars={showAvatars}
                  avatarFor={avatarFor}
                  onRequestAvatar={onRequestAvatar}
                  resolveContactName={resolveContactName}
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
                      conversation={
                        conversations.find(
                          (c) => c.id === item.conversationId,
                        ) ?? null
                      }
                      showAvatars={showAvatars}
                      avatarFor={avatarFor}
                      onRequestAvatar={onRequestAvatar}
                      resolveContactName={resolveContactName}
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

        {listView === "vault" && filtered.length === 0 && (
          <div className="empty-state">
            <span className="empty-state-icon">
              <LockIcon size={48} />
            </span>
            <p className="empty-title">Vault is empty</p>
            <p className="empty-body">
              Notes you move to the Vault will show up here.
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
  typing,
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
  /** Round 66 — a sender is typing here: the dots replace the preview. */
  typing: boolean;
  showAvatars: boolean;
  multiSelect: boolean;
  multiChecked: boolean;
  avatarFor?: (address: string) => AvatarSource | null;
  onRequestAvatar?: (address: string) => void;
  resolveContactName?: (address: string) => string | null;
  onClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  const preview = hideSignalPackLink(conversation.lastMessage);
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
        <ConversationAvatar
          conversation={conversation}
          avatarFor={avatarFor}
          onRequestAvatar={onRequestAvatar}
          resolveContactName={resolveContactName}
        />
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
            {typing ? (
              // Round 66 — the dots stand in for the preview text
              // while someone types. `.row-typing` is sized to the
              // preview's own line-height, and `.row-bottom` already
              // carries a 20px floor for the unread badge, so the row
              // keeps its exact height when typing starts or stops —
              // no layout shift, mirroring the phone's round-65 fix.
              <span className="row-typing">
                <TypingDots label="Typing" />
              </span>
            ) : (
              <>
                {blocked && (
                  <>
                    <span className="row-blocked-label">Blocked</span>
                    <span> · </span>
                  </>
                )}
                {preview.startsWith("🏷️") ||
                preview.includes("relay-sticker") ? (
                  <>
                    <StickerIcon size={16} />{" "}
                    {preview.includes("relay-sticker")
                      ? "Sticker"
                      : preview.replace(/^🏷️\s*/, "")}
                  </>
                ) : (
                  preview
                )}
              </>
            )}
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
 * cancels without opening it. The avatar is the conversation's own
 * (ConversationAvatar), looked up by id — a deleted conversation falls
 * back to the title initials.
 */
function ScheduledRowItem({
  item,
  conversation,
  showAvatars,
  avatarFor,
  onRequestAvatar,
  resolveContactName,
  onOpen,
  onCancel,
}: {
  item: ScheduledMessage;
  /** The conversation, when it is still in the list — null (a deleted
      conversation) falls back to the title initials, as before. */
  conversation: Conversation | null;
  showAvatars: boolean;
  avatarFor?: (address: string) => AvatarSource | null;
  onRequestAvatar?: (address: string) => void;
  resolveContactName?: (address: string) => string | null;
  onOpen: (conversationId: string) => void;
  onCancel: (id: string) => void;
}) {
  // Round 71, item 22 — the Scheduled view as a thread: the
  // recipient's avatar on the left, then a thread-style bubble at
  // FULL opacity (the 50% is only for the inline thread display,
  // item 21), with the Cancel pill below it. The bubble color
  // follows the thread (blue when encrypted, green when plain);
  // a per-chat color applies through the same accent vars the
  // thread uses (a gradient chat reads as its top color here —
  // the viewport slicing is a thread effect). Round 72 — no
  // recipient-name line above the bubble: the avatar identifies
  // the recipient. The whole row still opens the conversation;
  // Cancel stops propagation, as before. The bubble row is
  // left-aligned (next to the avatar), not pushed right like an
  // outgoing thread bubble — see `.scheduled-view-bubble-row`.
  const locked = conversation !== null && showComposerLock(conversation);
  const accentVars =
    conversation?.chatColor != null && conversation.chatColor !== ""
      ? (deriveAccentVars(conversation.chatColor) as React.CSSProperties)
      : undefined;
  return (
    <div
      className="scheduled-thread-row"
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
      {showAvatars &&
        (conversation !== null ? (
          <ConversationAvatar
            conversation={conversation}
            avatarFor={avatarFor}
            onRequestAvatar={onRequestAvatar}
            resolveContactName={resolveContactName}
          />
        ) : (
          <Avatar title={item.title} />
        ))}
      <div className="scheduled-thread-main">
        <div className="message-row outgoing scheduled-view-bubble-row">
          <div className="message-row-bubble-wrap">
            <div
              className={`bubble${locked ? "" : " bubble-plain"}`}
              style={accentVars}
            >
              {/* A scheduled Signal pack offer shows its label,
                  never the install URL (the stored body still
                  sends as-is). */}
              <div className="bubble-body">{hideSignalPackLink(item.body)}</div>
              <div className="scheduled-bubble-when">
                {formatScheduledFor(item.sendAt)}
              </div>
            </div>
          </div>
        </div>
        <button
          type="button"
          className="smart-action-pill scheduled-cancel"
          onClick={(e) => {
            e.stopPropagation();
            onCancel(item.id);
          }}
          aria-label={`Cancel scheduled message to ${item.title}`}
          title="Cancel"
        >
          <CloseCircleIcon size={16} /> Cancel
        </button>
      </div>
    </div>
  );
}


