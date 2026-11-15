import { useEffect, useMemo, useRef, useState } from "react";
import { ConversationList, type ConversationListActions } from "./components/ConversationList";
import { ThreadView } from "./components/ThreadView";
import { DetailPane } from "./components/DetailPane";
import { SettingsView } from "./components/SettingsView";
import { Sidebar, type CategoryTabData } from "./components/Sidebar";
import { Dialog } from "./components/Dialog";
import { ScheduleDialog } from "./components/ScheduleDialog";
import { SyncDialog } from "./components/SyncDialog";
import { SyncModePrompt } from "./components/SyncModePrompt";
import { MOCK_CONVERSATIONS, MOCK_MESSAGES } from "./lib/mockData";
import { CATEGORY_ORDER, classifyConversation, type MessageCategory } from "./lib/categories";
import {
  deleteConversation as deleteConversationFromDb,
  markConversationRead,
  updateConversationFlags,
  type ConversationFlags,
} from "./lib/db";
import {
  getConnectionStatus,
  isTauri,
  onConnectionState,
  type ConnectionStatus,
} from "./lib/link";
import { SyncEngine, type SyncUiState } from "./lib/sync";
import { loadJson, loadStringArray, saveJson } from "./lib/prefs";
import type {
  Conversation,
  ListDensityOption,
  ListView,
  Message,
  PreviewModeOption,
  ScheduledMessage,
  SortOrder,
  TextScaleOption,
  ThemePreference,
} from "./lib/types";

type View = "chat" | "settings";

type DialogState =
  | { kind: "create-contact" }
  | { kind: "new-group" }
  | { kind: "export-pdf" }
  | { kind: "schedule"; conversationId: string }
  | { kind: "delete-conversation"; id: string };

const THEME_STORAGE_KEY = "relay.theme";
const SORT_STORAGE_KEY = "relay.sort";
const PINNED_STORAGE_KEY = "relay.pinned";
const MUTED_STORAGE_KEY = "relay.muted";
const ARCHIVED_STORAGE_KEY = "relay.archived";
const BLOCKED_STORAGE_KEY = "relay.blocked";
const DETAIL_STORAGE_KEY = "relay.detailOpen";
const SIDEBAR_STORAGE_KEY = "relay.sidebarCollapsed";
const AMOLED_STORAGE_KEY = "relay.amoled";
const TEXT_SCALE_STORAGE_KEY = "relay.textScale";
const DENSITY_STORAGE_KEY = "relay.density";
const SHOW_AVATARS_STORAGE_KEY = "relay.showAvatars";
const SHOW_CATEGORIES_STORAGE_KEY = "relay.showCategories";
const PREVIEW_LINES_STORAGE_KEY = "relay.previewLines";
const SIGNATURE_STORAGE_KEY = "relay.signature";
const NOTIFICATIONS_STORAGE_KEY = "relay.notifications";
const PREVIEW_MODE_STORAGE_KEY = "relay.previewMode";
const MUTED_CATEGORIES_STORAGE_KEY = "relay.mutedCategories";
const SELECTED_CATEGORY_STORAGE_KEY = "relay.selectedCategory";
const SCHEDULED_STORAGE_KEY = "relay.scheduled";

const TEXT_SCALES: TextScaleOption[] = ["xs", "s", "medium", "l", "xl", "xxl"];
const DENSITIES: ListDensityOption[] = ["comfort", "standard", "compact"];
const PREVIEW_MODES: PreviewModeOption[] = ["always", "when-unlocked", "never"];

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

/** Stored enum readers: an unknown value falls back to the default, like mobile's enumOr. */
function loadTextScale(): TextScaleOption {
  const stored = loadJson<unknown>(TEXT_SCALE_STORAGE_KEY, "medium");
  return typeof stored === "string" &&
    (TEXT_SCALES as string[]).includes(stored)
    ? (stored as TextScaleOption)
    : "medium";
}

function loadDensity(): ListDensityOption {
  const stored = loadJson<unknown>(DENSITY_STORAGE_KEY, "standard");
  return typeof stored === "string" &&
    (DENSITIES as string[]).includes(stored)
    ? (stored as ListDensityOption)
    : "standard";
}

function loadPreviewMode(): PreviewModeOption {
  const stored = loadJson<unknown>(PREVIEW_MODE_STORAGE_KEY, "always");
  return typeof stored === "string" &&
    (PREVIEW_MODES as string[]).includes(stored)
    ? (stored as PreviewModeOption)
    : "always";
}

function loadPreviewLines(): 1 | 2 {
  const stored = loadJson<unknown>(PREVIEW_LINES_STORAGE_KEY, 2);
  return stored === 1 ? 1 : 2;
}

/** The last-selected category (`null` = All), like mobile's persisted selectedCategory. */
function loadSelectedCategory(): MessageCategory | null {
  const stored = loadJson<unknown>(SELECTED_CATEGORY_STORAGE_KEY, null);
  return typeof stored === "string" &&
    (CATEGORY_ORDER as string[]).includes(stored)
    ? (stored as MessageCategory)
    : null;
}

function loadMutedCategories(): MessageCategory[] {
  return loadStringArray(MUTED_CATEGORIES_STORAGE_KEY).filter(
    (v): v is MessageCategory => (CATEGORY_ORDER as string[]).includes(v),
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
  // Real data comes from the synced cache (`relay.db`, loaded by the
  // sync engine on mount). Mock data is only the fallback when there is
  // no Tauri bridge (plain-browser preview). Until the first sync
  // completes, the list is empty and the branded empty state shows.
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [messagesById, setMessagesById] = useState<Record<string, Message[]>>({});
  // Nothing selected on load — the middle column shows the branded empty
  // state until the user picks a conversation.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<MessageCategory | null>(loadSelectedCategory);
  // Settings carried over from mobile (Settings → Appearance /
  // Conversations / Notifications). All persisted; see SettingsView.
  const [amoled, setAmoled] = useState<boolean>(() =>
    loadJson<boolean>(AMOLED_STORAGE_KEY, false),
  );
  const [textScale, setTextScale] = useState<TextScaleOption>(loadTextScale);
  const [density, setDensity] = useState<ListDensityOption>(loadDensity);
  const [showAvatars, setShowAvatars] = useState<boolean>(() =>
    loadJson<boolean>(SHOW_AVATARS_STORAGE_KEY, true),
  );
  const [showCategories, setShowCategories] = useState<boolean>(() =>
    loadJson<boolean>(SHOW_CATEGORIES_STORAGE_KEY, true),
  );
  const [previewLines, setPreviewLines] = useState<1 | 2>(loadPreviewLines);
  const [signature, setSignature] = useState<string>(() =>
    loadJson<string>(SIGNATURE_STORAGE_KEY, ""),
  );
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(() =>
    loadJson<boolean>(NOTIFICATIONS_STORAGE_KEY, true),
  );
  const [previewMode, setPreviewMode] = useState<PreviewModeOption>(loadPreviewMode);
  const [mutedCategories, setMutedCategories] = useState<MessageCategory[]>(
    loadMutedCategories,
  );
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
  const [scheduled, setScheduled] = useState<ScheduledMessage[]>(() => {
    const stored = loadJson<unknown>(SCHEDULED_STORAGE_KEY, []);
    if (!Array.isArray(stored)) return [];
    return stored.filter(
      (v): v is ScheduledMessage =>
        !!v &&
        typeof v === "object" &&
        typeof (v as ScheduledMessage).id === "string" &&
        typeof (v as ScheduledMessage).conversationId === "string" &&
        typeof (v as ScheduledMessage).title === "string" &&
        typeof (v as ScheduledMessage).body === "string" &&
        typeof (v as ScheduledMessage).sendAt === "number",
    );
  });

  // Link state: the live phone connection, owned here so every view sees
  // the same status. Initial status on mount, then the backend's
  // "connection-state" event on every change. Outside the desktop app
  // there is no bridge, so this stays "disconnected" and Settings says
  // so honestly.
  const [connection, setConnection] = useState<ConnectionStatus>({
    state: "disconnected",
  });
  // Mirror for the engine mount effect (which runs once and needs the
  // latest connection without re-subscribing).
  const connectionRef = useRef(connection);
  connectionRef.current = connection;

  // Sync state, owned by the engine (`src/lib/sync.ts`): the dialog,
  // the mode prompt, and the error variant all read from here.
  const [syncUi, setSyncUi] = useState<SyncUiState>({
    phase: "idle",
    progress: null,
    error: null,
    hubId: null,
    isDefaultSms: null,
  });
  const [syncErrorDismissed, setSyncErrorDismissed] = useState(false);
  const engineRef = useRef<SyncEngine | null>(null);

  // Mount the sync engine once. It subscribes to the backend's
  // `sync-message` event and loads the cache; the connection effect
  // below feeds it connection changes.
  useEffect(() => {
    const engine = new SyncEngine({
      onSyncUi: (state) => setSyncUi(state),
      onConversations: (list) => {
        setConversations(list);
        // Phone wins: the flag lists come from the synced rows. The
        // localStorage lists are only the pre-sync store; after the
        // first sync the phone's values are the truth (and local
        // toggles write through to the cache, so the rows already
        // reflect them).
        setPinnedIds(list.filter((c) => c.pinned).map((c) => c.id));
        setMutedIds(list.filter((c) => c.muted).map((c) => c.id));
        setArchivedIds(list.filter((c) => c.archived).map((c) => c.id));
        setBlockedIds(list.filter((c) => c.blocked).map((c) => c.id));
      },
      onMessages: (byId) => setMessagesById(byId),
      onConversationUpsert: (conv) =>
        setConversations((prev) => {
          const exists = prev.some((c) => c.id === conv.id);
          if (!exists) return [conv, ...prev];
          return prev.map((c) =>
            c.id === conv.id ? { ...c, ...conv } : c,
          );
        }),
      onConversationDeleted: (id) => {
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
      },
      onMessageNew: (message) =>
        setMessagesById((prev) => {
          const thread = prev[message.conversationId] ?? [];
          // A live message can duplicate one that arrived in a batch
          // during the initial stream — upserts dedupe in the cache,
          // so dedupe here too.
          if (thread.some((m) => m.id === message.id)) return prev;
          return {
            ...prev,
            [message.conversationId]: [...thread, message],
          };
        }),
      onMessageUpdated: (conversationId, messageId, patch) =>
        setMessagesById((prev) => ({
          ...prev,
          [conversationId]: (prev[conversationId] ?? []).map((m) =>
            m.id === messageId ? { ...m, ...patch } : m,
          ),
        })),
      onConversationRead: (conversationId) => {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === conversationId ? { ...c, unread: 0 } : c,
          ),
        );
        setMessagesById((prev) => ({
          ...prev,
          [conversationId]: (prev[conversationId] ?? []).map((m) => ({
            ...m,
            read: true,
          })),
        }));
      },
    });
    engineRef.current = engine;
    let cancelled = false;
    void engine.init().then((available) => {
      if (cancelled) return;
      if (!available) {
        // No Tauri bridge (plain browser / preview): mock data only.
        setConversations(MOCK_CONVERSATIONS);
        setMessagesById(MOCK_MESSAGES);
        return;
      }
      // Cached conversations + threads first (instant list), then the
      // current connection state — a connect that already resolved
      // before the engine mounted still starts its sync.
      void engine
        .loadCache()
        .catch(() => {
          // Empty or unreadable cache: stays empty until the first sync.
        })
        .finally(() => {
          if (!cancelled) void engine.handleConnection(connectionRef.current);
        });
    });
    return () => {
      cancelled = true;
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    getConnectionStatus()
      .then((status) => {
        if (!cancelled) setConnection(status);
      })
      .catch(() => {
        // No bridge (plain browser / preview) — stays disconnected.
      });
    onConnectionState((status) => {
      if (!cancelled) setConnection(status);
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        // No bridge — no live updates.
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Every connection change goes to the engine: connect starts (or
  // resumes) the sync, disconnect pauses it.
  useEffect(() => {
    void engineRef.current?.handleConnection(connection);
  }, [connection]);

  // A fresh sync error shows again even after an earlier one was dismissed.
  useEffect(() => {
    if (syncUi.error) setSyncErrorDismissed(false);
  }, [syncUi.error]);

  const handleSyncRetry = () => {
    setSyncErrorDismissed(false);
    void engineRef.current?.retry();
  };

  const handleResync = () => {
    setSelectedId(null);
    void engineRef.current?.resync();
  };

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
  useEffect(() => {
    saveJson(SELECTED_CATEGORY_STORAGE_KEY, category);
  }, [category]);
  useEffect(() => {
    saveJson(AMOLED_STORAGE_KEY, amoled);
  }, [amoled]);
  useEffect(() => {
    saveJson(TEXT_SCALE_STORAGE_KEY, textScale);
  }, [textScale]);
  useEffect(() => {
    saveJson(DENSITY_STORAGE_KEY, density);
  }, [density]);
  useEffect(() => {
    saveJson(SHOW_AVATARS_STORAGE_KEY, showAvatars);
  }, [showAvatars]);
  useEffect(() => {
    saveJson(SHOW_CATEGORIES_STORAGE_KEY, showCategories);
  }, [showCategories]);
  useEffect(() => {
    saveJson(PREVIEW_LINES_STORAGE_KEY, previewLines);
  }, [previewLines]);
  useEffect(() => {
    saveJson(SIGNATURE_STORAGE_KEY, signature);
  }, [signature]);
  useEffect(() => {
    saveJson(NOTIFICATIONS_STORAGE_KEY, notificationsEnabled);
  }, [notificationsEnabled]);
  useEffect(() => {
    saveJson(PREVIEW_MODE_STORAGE_KEY, previewMode);
  }, [previewMode]);
  useEffect(() => {
    saveJson(MUTED_CATEGORIES_STORAGE_KEY, mutedCategories);
  }, [mutedCategories]);
  useEffect(() => {
    saveJson(SCHEDULED_STORAGE_KEY, scheduled);
  }, [scheduled]);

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

  // Mirror mobile: with "Show categories" off, filtering is off too and
  // the list shows every conversation unfiltered. The stored category is
  // kept, so filtering resumes with it when the toggle comes back on.
  const effectiveCategory = showCategories ? category : null;

  const toggleMutedCategory = (muted: MessageCategory) =>
    setMutedCategories((prev) =>
      prev.includes(muted)
        ? prev.filter((c) => c !== muted)
        : [...prev, muted],
    );

  const selectConversation = (id: string) => {
    setSelectedId(id);
    setView("chat");
    setConversations((prev) =>
      prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)),
    );
    setMessagesById((prev) => ({
      ...prev,
      [id]: (prev[id] ?? []).map((m) => ({ ...m, read: true })),
    }));
    // Local-only until write-back lands (Slice 3): the phone is not
    // told. The cache update keeps the next launch consistent.
    if (isTauri()) void markConversationRead(id).catch(() => {});
  };

  const selectCategory = (next: MessageCategory | null) => {
    setCategory(next);
    // Picking a category returns to the conversation list.
    setListView("conversations");
  };

  const markAllRead = () => {
    setConversations((prev) => prev.map((c) => ({ ...c, unread: 0 })));
    setMessagesById((prev) => {
      const next: Record<string, Message[]> = {};
      for (const [id, list] of Object.entries(prev)) {
        next[id] = list.map((m) => ({ ...m, read: true }));
      }
      return next;
    });
    if (isTauri()) {
      for (const c of conversations) {
        void markConversationRead(c.id).catch(() => {});
      }
    }
  };

  // Mock send: appends locally and bumps the conversation to the top.
  // The sync phase replaces this with a send-request to the hub phone.
  // `replyTo` carries the reply quote for messages sent as replies.
  // `attachment` carries a staged GIF or sticker through to the message.
  const sendMessage = (
    conversationId: string,
    body: string,
    replyTo?: Message["replyTo"],
    attachment?: Message["attachment"],
  ) => {
    const now = Date.now();
    // Mirror mobile (SendSmsUseCase): a non-blank signature is appended
    // to every outgoing TEXT message after a "--" separator line. Media
    // sends (SendMediaMmsUseCase) carry no signature, so a message with
    // an attachment keeps its body as typed — a GIF-only send stays
    // caption-free.
    const sig = signature.trim();
    const finalBody =
      attachment === undefined && sig.length > 0
        ? `${body}\n--\n${sig}`
        : body;
    const message: Message = {
      id: `local-${now}`,
      conversationId,
      body: finalBody,
      isOutgoing: true,
      timestamp: now,
      status: "sent",
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(attachment !== undefined ? { attachment } : {}),
    };
    setMessagesById((prev) => ({
      ...prev,
      [conversationId]: [...(prev[conversationId] ?? []), message],
    }));
    // An attachment-only message has no text for the list preview — the
    // kind label stands in (like mobile's attachment labels).
    const preview =
      finalBody.trim().length > 0
        ? finalBody
        : attachment?.kind === "sticker"
          ? "Sticker"
          : attachment?.kind === "gif"
            ? "GIF"
            : finalBody;
    setConversations((prev) =>
      prev.map((c) =>
        c.id === conversationId
          ? { ...c, lastMessage: preview, lastMessageAt: now }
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
    // Local-only: the phone still has the conversation, so the next
    // sync brings it back. Write-back is Slice 3.
    if (isTauri()) void deleteConversationFromDb(id).catch(() => {});
  };

  /**
   * Toggle a phone-synced flag (pin / archive / mute / block).
   * Optimistic and local-only: the cache updates immediately, and the
   * phone's values overwrite it on the next sync (write-back is
   * Slice 3).
   */
  const toggleConversationFlag = (
    ids: string[],
    setIds: React.Dispatch<React.SetStateAction<string[]>>,
    id: string,
    flag: keyof ConversationFlags,
  ) => {
    const next = !ids.includes(id);
    setIds((prev) => toggleInList(prev, id));
    if (isTauri()) {
      const flags: ConversationFlags = {};
      flags[flag] = next;
      void updateConversationFlags(id, flags).catch(() => {});
    }
  };

  const listActions: ConversationListActions = {
    onTogglePin: (id) => toggleConversationFlag(pinnedIds, setPinnedIds, id, "pinned"),
    onToggleArchive: (id) => {
      // Archiving the open conversation closes its thread.
      if (id === selectedId && !archivedIds.includes(id)) setSelectedId(null);
      toggleConversationFlag(archivedIds, setArchivedIds, id, "archived");
    },
    onToggleMute: (id) => toggleConversationFlag(mutedIds, setMutedIds, id, "muted"),
    onToggleUnread: (id) =>
      setConversations((prev) =>
        prev.map((c) =>
          c.id === id ? { ...c, unread: c.unread > 0 ? 0 : 1 } : c,
        ),
      ),
    onToggleBlock: (id) => toggleConversationFlag(blockedIds, setBlockedIds, id, "blocked"),
    onDelete: deleteConversation,
    onRequestDelete: (id) => setDialog({ kind: "delete-conversation", id }),
  };

  const deleteTarget = dialog?.kind === "delete-conversation"
    ? conversations.find((c) => c.id === dialog.id)
    : undefined;

  const scheduleTarget = dialog?.kind === "schedule"
    ? conversations.find((c) => c.id === dialog.conversationId)
    : undefined;

  /** Schedule a message from the detail pane: it waits in the Scheduled
   * view (and the list switches there so it can be seen landing). The
   * actual send at the chosen time arrives with phone sync. */
  const scheduleMessage = (conversationId: string, body: string, sendAt: number) => {
    const target = conversations.find((c) => c.id === conversationId);
    if (!target) return;
    setScheduled((prev) => [
      ...prev,
      {
        id: `scheduled-${Date.now()}`,
        conversationId,
        title: target.title,
        body,
        sendAt,
      },
    ]);
    setListView("scheduled");
  };

  const cancelScheduled = (id: string) => {
    setScheduled((prev) => prev.filter((s) => s.id !== id));
  };

  return (
    <div
      className={`app${amoled ? " amoled" : ""}`}
      data-theme={dark ? "dark" : "light"}
      data-text-scale={textScale}
      data-density={density}
    >
      <div className={`sidebar-wrap${sidebarCollapsed ? " collapsed" : ""}`}>
        <Sidebar
          tabs={tabs}
          selectedCategory={category}
          onSelectCategory={selectCategory}
          showCategories={showCategories}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
          listView={listView}
          onMarkAllRead={markAllRead}
          onCreateContact={() => setDialog({ kind: "create-contact" })}
          onNewGroup={() => setDialog({ kind: "new-group" })}
          onOpenScheduled={() => setListView("scheduled")}
          onOpenArchived={() => setListView("archived")}
          scheduledCount={scheduled.length}
          archivedCount={archivedIds.length}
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
          category={effectiveCategory}
          categoryById={categoryById}
          pinnedIds={pinnedIds}
          mutedIds={mutedIds}
          blockedIds={blockedIds}
          showAvatars={showAvatars}
          previewLines={previewLines}
          onSelect={selectConversation}
          onCloseView={() => setListView("conversations")}
          actions={listActions}
          scheduled={scheduled}
          onCancelScheduled={cancelScheduled}
          showDefaultSmsWarning={
            connection.state === "connected" && syncUi.isDefaultSms === false
          }
        />
      </div>

      {view === "settings" ? (
        <SettingsView
          theme={theme}
          onThemeChange={setTheme}
          amoled={amoled}
          onAmoledChange={setAmoled}
          textScale={textScale}
          onTextScaleChange={setTextScale}
          density={density}
          onDensityChange={setDensity}
          showAvatars={showAvatars}
          onShowAvatarsChange={setShowAvatars}
          showCategories={showCategories}
          onShowCategoriesChange={setShowCategories}
          previewLines={previewLines}
          onPreviewLinesChange={setPreviewLines}
          signature={signature}
          onSignatureChange={setSignature}
          notificationsEnabled={notificationsEnabled}
          onNotificationsEnabledChange={setNotificationsEnabled}
          previewMode={previewMode}
          onPreviewModeChange={setPreviewMode}
          mutedCategories={mutedCategories}
          onToggleMutedCategory={toggleMutedCategory}
          connection={connection}
          onConnectionChange={setConnection}
          onResync={handleResync}
          onBack={() => setView("chat")}
        />
      ) : (
        <>
          <ThreadView
            conversation={selected}
            messages={selectedMessages}
            conversations={conversations.filter((c) => !archivedSet.has(c.id))}
            showAvatars={showAvatars}
            onSend={sendMessage}
            onReact={reactToMessage}
            onDeleteMessage={deleteMessage}
            onForward={sendMessage}
            onScheduleMessage={scheduleMessage}
            onOpenConversation={selectConversation}
            detailOpen={detailOpen}
            onToggleDetail={() => setDetailOpen((v) => !v)}
            onOpenSettings={() => setView("settings")}
          />
          <div className={`detail-wrap${detailOpen && selected ? "" : " closed"}`}>
            <DetailPane
              conversation={selected}
              blocked={selected ? blockedIds.includes(selected.id) : false}
              showAvatars={showAvatars}
              onSchedule={() =>
                selected &&
                setDialog({ kind: "schedule", conversationId: selected.id })
              }
              onExportPdf={() => setDialog({ kind: "export-pdf" })}
              onToggleBlock={() =>
                selected &&
                toggleConversationFlag(blockedIds, setBlockedIds, selected.id, "blocked")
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
          body="PDF export arrives in a later phase — your synced messages will be ready for it."
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "schedule" && scheduleTarget && (
        <ScheduleDialog
          conversationTitle={scheduleTarget.title}
          onSchedule={(body, sendAt) =>
            scheduleMessage(scheduleTarget.id, body, sendAt)
          }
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
      {syncUi.phase === "syncing" && syncUi.progress && (
        <SyncDialog
          imported={syncUi.progress.imported}
          total={syncUi.progress.total}
        />
      )}
      {syncUi.phase === "error" && syncUi.error && !syncErrorDismissed && (
        <SyncDialog
          imported={0}
          total={0}
          error={syncUi.error}
          onRetry={handleSyncRetry}
          onDismiss={() => setSyncErrorDismissed(true)}
        />
      )}
      {syncUi.phase === "prompting" && (
        <SyncModePrompt
          hubName={connection.hub_name}
          onChoose={(mode) => void engineRef.current?.chooseMode(mode)}
        />
      )}
    </div>
  );
}

export default App;
