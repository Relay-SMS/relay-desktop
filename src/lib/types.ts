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

/** Message text size (Settings → Appearance), mirroring mobile's TextScale. */
export type TextScaleOption = "xs" | "s" | "medium" | "l" | "xl" | "xxl";

/**
 * Per-step scale factors, exactly mobile's MessageTextSize coefficients
 * (XS 0.85, S 0.92, Medium 1, L 1.2, XL 1.45, XXL 1.75).
 */
export const TEXT_SCALE_FACTORS: Record<TextScaleOption, number> = {
  xs: 0.85,
  s: 0.92,
  medium: 1,
  l: 1.2,
  xl: 1.45,
  xxl: 1.75,
};

/** Conversation-list row density (Settings → Appearance), mirroring mobile's ListDensity. */
export type ListDensityOption = "comfort" | "standard" | "compact";

/** Notification preview mode (Settings → Notifications), mirroring mobile's PreviewMode. */
export type PreviewModeOption = "always" | "when-unlocked" | "never";

/** Conversation-list sort order, picked in the sidebar's Sort section. */
export type SortOrder = "recent" | "unread";

/** What the middle column shows: the conversation list, or a side view. */
export type ListView = "conversations" | "scheduled" | "archived";

/** A message waiting to be sent at `sendAt` (mock phase: sending at the
 * time arrives with phone sync — for now the item waits in the Scheduled
 * view and can be cancelled). The conversation title is captured at
 * schedule time so the row renders without a conversation lookup. */
export interface ScheduledMessage {
  id: string;
  conversationId: string;
  title: string;
  body: string;
  /** Unix milliseconds of the scheduled send time. */
  sendAt: number;
}

export type MessageStatus = "sending" | "sent" | "delivered" | "read" | "failed";

/**
 * An image attached to a message: a GIF from Klipy or a Twemoji sticker.
 * Mobile sends both as MMS image attachments; on desktop the image URL is
 * the Klipy download URL (GIFs animate natively in the webview <img>) or
 * the bundled Twemoji SVG path (stickers, vector-crisp). `width`/`height`
 * are the intrinsic size: the GIF's own aspect ratio, or 1:1 for a
 * sticker. Optional — mock messages carry none.
 */
export interface MessageAttachment {
  kind: "gif" | "sticker";
  /** Image URL: Klipy download URL, or `/twemoji/<codepoint>.svg`. */
  url: string;
  width: number;
  height: number;
  /** Alt text / title (the GIF title, or the sticker emoji). */
  title?: string;
}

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
  /** Image attachment (GIF or sticker), if any. */
  attachment?: MessageAttachment;
  /**
   * Reply quote, set when this message was sent as a reply. A snapshot
   * (sender + quoted text) so the quote still renders if the original
   * message is deleted later.
   */
  replyTo?: { sender: string; body: string };
}
