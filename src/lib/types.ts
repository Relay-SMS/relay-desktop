export interface Conversation {
  id: string;
  title: string;
  isGroup: boolean;
  /** Display names of the participants (other than the user). */
  participants: string[];
  /**
   * Sender address for 1:1 conversations: a phone number, a short code,
   * or an alphanumeric label. Omitted for groups and unknown senders.
   */
  phoneNumber?: string;
  /**
   * False for services and strangers; defaults to true — a named
   * conversation is someone the user knows.
   */
  isContact?: boolean;
  lastMessage: string;
  /** Unix milliseconds of the latest message. */
  lastMessageAt: number;
  unread: number;
}

/** Theme choice in Settings: an explicit mode, or follow the OS. */
export type ThemePreference = "light" | "dark" | "system";

/** Conversation-list sort order, picked in the sidebar's Sort section. */
export type SortOrder = "recent" | "unread";

/** What the middle column shows: the conversation list, or a side view. */
export type ListView = "conversations" | "scheduled" | "archived";

export type MessageStatus = "sending" | "sent" | "delivered" | "read" | "failed";

export interface Message {
  id: string;
  conversationId: string;
  body: string;
  isOutgoing: boolean;
  /** Unix milliseconds. */
  timestamp: number;
  status: MessageStatus;
  /** Sender name on incoming group messages; omitted otherwise. */
  senderName?: string;
  /** The user's own quick reaction on this message, if any. */
  reaction?: string;
}
