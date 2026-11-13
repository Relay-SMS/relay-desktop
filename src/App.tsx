import { useEffect, useMemo, useState } from "react";
import { ConversationList, type ConversationListActions } from "./components/ConversationList";
import { ThreadView } from "./components/ThreadView";
import { DetailPane } from "./components/DetailPane";
import { SettingsView } from "./components/SettingsView";
import { Sidebar, type CategoryTabData } from "./components/Sidebar";
import { Dialog } from "./components/Dialog";
import { MOCK_CONVERSATIONS, MOCK_MESSAGES } from "./lib/mockData";
import { CATEGORY_ORDER, classifyConversation, type MessageCategory } from "./lib/categories";
import { loadJson, loadStringArray, saveJson } from "./lib/prefs";
import type {
  Conversation,
  ListView,
  Message,
  SortOrder,
  ThemePreference,
} from "./lib/types";

type View = "chat" | "settings";

type DialogState =
  | { kind: "create-contact" }
  | { kind: "new-group" }
  | { kind: "export-pdf" }
  | { kind: "delete-conversation"; id: string };

const THEME_STORAGE_KEY = "relay.theme";
const SORT_STORAGE_KEY = "relay.sort";
const PINNED_STORAGE_KEY = "relay.pinned";
const MUTED_STORAGE_KEY = "relay.muted";
const ARCHIVED_STORAGE_KEY = "relay.archived";
const BLOCKED_STORAGE_KEY = "relay.blocked";
const DETAIL_STORAGE_KEY = "relay.detailOpen";
const SIDEBAR_STORAGE_KEY = "relay.sidebarCollapsed";

function loadTheme(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    // Storage unavailable (private mode, etc.) — fall through to System.
  }
  return "system";
}

function systemPrefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches === true
  );
}

function toggleInList(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((v) => v !== id) : [...list, id];
}

function App() {
  const [theme, setTheme] = useState<ThemePreference>(loadTheme);
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  const [view, setView] = useState<View>("chat");
  const [listView, setListView] = useState<ListView>("conversations");
  const [conversations, setConversations] = useState<Conversation[]>(MOCK_CONVERSATIONS);
  const [messagesById, setMessagesById] = useState<Record<string, Message[]>>(MOCK_MESSAGES);
  // Nothing selected on load — the middle column shows the branded empty
  // state until the user picks a conversation.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<MessageCategory | null>(null);
  const [sort, setSort] = useState<SortOrder>(() =>
    loadJson<SortOrder>(SORT_STORAGE_KEY, "recent") === "unread" ? "unread" : "recent",
  );
  const [pinnedIds, setPinnedIds] = useState<string[]>(() =>
    loadStringArray(PINNED_STORAGE_KEY),
  );
  const [mutedIds, setMutedIds] = useState<string[]>(() =>
    loadStringArray(MUTED_STORAGE_KEY),
  );
  const [archivedIds, setArchivedIds] = useState<string[]>(() =>
    loadStringArray(ARCHIVED_STORAGE_KEY),
  );
  const [blockedIds, setBlockedIds] = useState<string[]>(() =>
    loadStringArray(BLOCKED_STORAGE_KEY),
  );
  const [detailOpen, setDetailOpen] = useState<boolean>(() =>
    loadJson<boolean>(DETAIL_STORAGE_KEY, true),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    loadJson<boolean>(SIDEBAR_STORAGE_KEY, false),
  );
  const [dialog, setDialog] = useState<DialogState | null>(null);

  // Follow the OS theme live while the System choice is active.
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    saveJson(THEME_STORAGE_KEY, theme);
  }, [theme]);
  useEffect(() => {
    saveJson(SORT_STORAGE_KEY, sort);
  }, [sort]);
  useEffect(() => {
    saveJson(PINNED_STORAGE_KEY, pinnedIds);
  }, [pinnedIds]);
  useEffect(() => {
    saveJson(MUTED_STORAGE_KEY, mutedIds);
  }, [mutedIds]);
  useEffect(() => {
    saveJson(ARCHIVED_STORAGE_KEY, archivedIds);
  }, [archivedIds]);
  useEffect(() => {
    saveJson(BLOCKED_STORAGE_KEY, blockedIds);
  }, [blockedIds]);
  useEffect(() => {
    saveJson(DETAIL_STORAGE_KEY, detailOpen);
  }, [detailOpen]);
  useEffect(() => {
    saveJson(SIDEBAR_STORAGE_KEY, sidebarCollapsed);
  }, [sidebarCollapsed]);

  const dark = theme === "dark" || (theme === "system" && systemDark);

  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);

  // Category per conversation, from its latest message (like the mobile app).
  const categoryById = useMemo(() => {
    const map = new Map<string, MessageCategory>();
    for (const conversation of conversations) {
      map.set(conversation.id, classifyConversation(conversation));
    }
    return map;
  }, [conversations]);

  // Sidebar rows: All plus every category with at least one visible
  // conversation, each with its unread tally (shown only when > 0).
  const tabs = useMemo<CategoryTabData[]>(() => {
    const unreadByCategory = new Map<MessageCategory, number>();
    let allUnread = 0;
    for (const conversation of conversations) {
      if (archivedSet.has(conversation.id)) continue;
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
  }, [conversations, categoryById, archivedSet]);

  const sortedConversations = useMemo(() => {
    const visible =
      listView === "archived"
        ? conversations.filter((c) => archivedSet.has(c.id))
        : conversations.filter((c) => !archivedSet.has(c.id));
    const byTime = (a: Conversation, b: Conversation) => b.lastMessageAt - a.lastMessageAt;
    if (sort === "unread") {
      return [...visible].sort((a, b) => {
        const aUnread = a.unread > 0 ? 0 : 1;
        const bUnread = b.unread > 0 ? 0 : 1;
        return aUnread - bUnread || byTime(a, b);
      });
    }
    return [...visible].sort(byTime);
  }, [conversations, listView, archivedSet, sort]);

  const selected = conversations.find((c) => c.id === selectedId) ?? null;
  const selectedMessages = selectedId ? (messagesById[selectedId] ?? []) : [];

  const selectConversation = (id: string) => {
    setSelectedId(id);
    setView("chat");
    setConversations((prev) =>
      prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)),
    );
  };

  const selectCategory = (next: MessageCategory | null) => {
    setCategory(next);
    // Picking a category returns to the conversation list.
    setListView("conversations");
  };

  const markAllRead = () => {
    setConversations((prev) => prev.map((c) => ({ ...c, unread: 0 })));
  };

  // Mock send: appends locally and bumps the conversation to the top.
  // The sync phase replaces this with a send-request to the hub phone.
  const sendMessage = (conversationId: string, body: string) => {
    const now = Date.now();
    const message: Message = {
      id: `local-${now}`,
      conversationId,
      body,
      isOutgoing: true,
      timestamp: now,
      status: "sent",
    };
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: [...(prev[conversationId] ?? []), message],
    }));
    setConversations((prev) =>
      prev.map((c) =>
        c.id === conversationId
          ? { ...c, lastMessage: body, lastMessageAt: now }
          : c,
      ),
    );
  };

  // Tapping the same emoji again removes the reaction.
  const reactToMessage = (conversationId: string, messageId: string, emoji: string) => {
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: (prev[conversationId] ?? []).map((m) =>
        m.id === messageId
          ? { ...m, reaction: m.reaction === emoji ? undefined : emoji }
          : m,
      ),
    }));
  };

  const deleteMessage = (conversationId: string, messageId: string) => {
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: (prev[conversationId] ?? []).filter((m) => m.id !== messageId),
    }));
  };

  const deleteConversation = (id: string) => {
    setConversations((prev) => prev.filter((c) => c.id !== id));
    setMessagesById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setPinnedIds((prev) => prev.filter((v) => v !== id));
    setMutedIds((prev) => prev.filter((v) => v !== id));
    setArchivedIds((prev) => prev.filter((v) => v !== id));
    setBlockedIds((prev) => prev.filter((v) => v !== id));
    setSelectedId((prev) => (prev === id ? null : prev));
  };

  const listActions: ConversationListActions = {
    onTogglePin: (id) => setPinnedIds((prev) => toggleInList(prev, id)),
    onToggleArchive: (id) => {
      // Archiving the open conversation closes its thread.
      if (id === selectedId && !archivedIds.includes(id)) setSelectedId(null);
      setArchivedIds((prev) => toggleInList(prev, id));
    },
    onToggleMute: (id) => setMutedIds((prev) => toggleInList(prev, id)),
    onToggleUnread: (id) =>
      setConversations((prev) =>
        prev.map((c) =>
          c.id === id ? { ...c, unread: c.unread > 0 ? 0 : 1 } : c,
        ),
      ),
    onToggleBlock: (id) => setBlockedIds((prev) => toggleInList(prev, id)),
    onDelete: deleteConversation,
    onRequestDelete: (id) => setDialog({ kind: "delete-conversation", id }),
  };

  const deleteTarget = dialog?.kind === "delete-conversation"
    ? conversations.find((c) => c.id === dialog.id)
    : undefined;

  return (
    <div className="app" data-theme={dark ? "dark" : "light"}>
      <div className={`sidebar-wrap${sidebarCollapsed ? " collapsed" : ""}`}>
        <Sidebar
          tabs={tabs}
          selectedCategory={category}
          onSelectCategory={selectCategory}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
          listView={listView}
          onMarkAllRead={markAllRead}
          onCreateContact={() => setDialog({ kind: "create-contact" })}
          onNewGroup={() => setDialog({ kind: "new-group" })}
          onOpenScheduled={() => setListView("scheduled")}
          onOpenArchived={() => setListView("archived")}
          onOpenSettings={() => setView("settings")}
          sort={sort}
          onSortChange={setSort}
        />
      </div>

      <div className="left-pane">
        <ConversationList
          conversations={listView === "scheduled" ? [] : sortedConversations}
          listView={listView}
          selectedId={selectedId}
          query={query}
          onQueryChange={setQuery}
          category={category}
          categoryById={categoryById}
          pinnedIds={pinnedIds}
          mutedIds={mutedIds}
          blockedIds={blockedIds}
          onSelect={selectConversation}
          actions={listActions}
        />
      </div>

      {view === "settings" ? (
        <SettingsView
          theme={theme}
          onThemeChange={setTheme}
          onBack={() => setView("chat")}
        />
      ) : (
        <>
          <ThreadView
            conversation={selected}
            messages={selectedMessages}
            onSend={sendMessage}
            onReact={reactToMessage}
            onDeleteMessage={deleteMessage}
            detailOpen={detailOpen}
            onToggleDetail={() => setDetailOpen((v) => !v)}
            onOpenSettings={() => setView("settings")}
          />
          <div className={`detail-wrap${detailOpen ? "" : " closed"}`}>
            <DetailPane
              conversation={selected}
              blocked={selected ? blockedIds.includes(selected.id) : false}
              onSchedule={() => setListView("scheduled")}
              onExportPdf={() => setDialog({ kind: "export-pdf" })}
              onToggleBlock={() =>
                selected && setBlockedIds((prev) => toggleInList(prev, selected.id))
              }
              onDelete={() =>
                selected && setDialog({ kind: "delete-conversation", id: selected.id })
              }
            />
          </div>
        </>
      )}

      {dialog?.kind === "create-contact" && (
        <Dialog
          title="Create contact"
          body="Creating a contact needs your phone linked — contacts live on the hub phone. Once it is linked, new contacts can be added from here."
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "new-group" && (
        <Dialog
          title="New group"
          body="Starting a group needs your phone linked — group messages go through the hub phone. Once it is linked, groups can be created from here."
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "export-pdf" && (
        <Dialog
          title="Export to PDF"
          body="PDF export needs your messages synced from the phone — it arrives with phone sync."
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "delete-conversation" && deleteTarget && (
        <Dialog
          title="Delete conversation?"
          body={`Delete the conversation with ${deleteTarget.title}? It will be removed from this device.`}
          confirmLabel="Delete"
          destructive
          onConfirm={() => deleteConversation(deleteTarget.id)}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

export default App;
