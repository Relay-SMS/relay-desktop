import { useEffect, useMemo, useState } from "react";
import { ConversationList } from "./components/ConversationList";
import { ThreadView } from "./components/ThreadView";
import { DetailPane } from "./components/DetailPane";
import { SettingsView } from "./components/SettingsView";
import { MOCK_CONVERSATIONS, MOCK_MESSAGES } from "./lib/mockData";
import type { Conversation, Message, ThemePreference } from "./lib/types";

type View = "chat" | "settings";

const THEME_STORAGE_KEY = "relay.theme";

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

function App() {
  const [theme, setTheme] = useState<ThemePreference>(loadTheme);
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  const [view, setView] = useState<View>("chat");
  const [conversations, setConversations] = useState<Conversation[]>(MOCK_CONVERSATIONS);
  const [messagesById, setMessagesById] = useState<Record<string, Message[]>>(MOCK_MESSAGES);
  // Nothing selected on load — the middle column shows the branded empty
  // state until the user picks a conversation.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  // Follow the OS theme live while the System choice is active.
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Storage unavailable — the choice just doesn't persist.
    }
  }, [theme]);

  const dark = theme === "dark" || (theme === "system" && systemDark);

  const sortedConversations = useMemo(
    () => [...conversations].sort((a, b) => b.lastMessageAt - a.lastMessageAt),
    [conversations],
  );
  const selected = conversations.find((c) => c.id === selectedId) ?? null;
  const selectedMessages = selectedId ? (messagesById[selectedId] ?? []) : [];

  const selectConversation = (id: string) => {
    setSelectedId(id);
    setView("chat");
    setConversations((prev) =>
      prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)),
    );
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

  return (
    <div className="app" data-theme={dark ? "dark" : "light"}>
      <div className="left-pane">
        <ConversationList
          conversations={sortedConversations}
          selectedId={selectedId}
          query={query}
          onQueryChange={setQuery}
          onSelect={selectConversation}
          onOpenSettings={() => setView("settings")}
          onMarkAllRead={markAllRead}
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
          />
          <DetailPane conversation={selected} />
        </>
      )}
    </div>
  );
}

export default App;
