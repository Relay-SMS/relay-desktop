import { useMemo, useState } from "react";
import { ConversationList } from "./components/ConversationList";
import { ThreadView } from "./components/ThreadView";
import { DetailPane } from "./components/DetailPane";
import { SettingsView } from "./components/SettingsView";
import { MOCK_CONVERSATIONS, MOCK_MESSAGES } from "./lib/mockData";
import type { Conversation, Message } from "./lib/types";

type View = "chat" | "settings";

function prefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches === true
  );
}

function App() {
  const [dark, setDark] = useState(prefersDark);
  const [view, setView] = useState<View>("chat");
  const [conversations, setConversations] = useState<Conversation[]>(MOCK_CONVERSATIONS);
  const [messagesById, setMessagesById] = useState<Record<string, Message[]>>(MOCK_MESSAGES);
  const [selectedId, setSelectedId] = useState<string | null>(MOCK_CONVERSATIONS[0]?.id ?? null);
  const [query, setQuery] = useState("");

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
        <header className="app-header">
          <span className="app-logo" aria-hidden="true">
            <svg viewBox="0 0 64 64" width="28" height="28">
              <rect width="64" height="64" rx="14" fill="#1E4FD8" />
              <path
                d="M16 20h32a6 6 0 0 1 6 6v12a6 6 0 0 1-6 6H38l-9 8v-8h-13a6 6 0 0 1-6-6V26a6 6 0 0 1 6-6z"
                fill="#fff"
              />
            </svg>
          </span>
          <span className="app-title">Relay</span>
          <span className="header-spacer" />
          <button
            type="button"
            className="icon-button"
            onClick={() => setDark((v) => !v)}
            aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
            title={dark ? "Light theme" : "Dark theme"}
          >
            {dark ? "☀" : "☾"}
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => setView(view === "settings" ? "chat" : "settings")}
            aria-label="Settings"
            title="Settings"
          >
            ⚙
          </button>
        </header>

        <ConversationList
          conversations={sortedConversations}
          selectedId={selectedId}
          query={query}
          onQueryChange={setQuery}
          onSelect={selectConversation}
        />
      </div>

      {view === "settings" ? (
        <SettingsView
          dark={dark}
          onToggleTheme={() => setDark((v) => !v)}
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
