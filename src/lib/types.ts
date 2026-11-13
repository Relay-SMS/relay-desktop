export interface Conversation {
  id: string;
  title: string;
  isGroup: boolean;
  /** Display names of the participants (other than the user). */
  participants: string[];
  lastMessage: string;
  /** Unix milliseconds of the latest message. */
  lastMessageAt: number;
  unread: number;
}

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
}
