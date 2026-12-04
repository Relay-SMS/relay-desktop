/**
 * Desktop notifications + app-icon badge.
 *
 * The decision (`shouldNotify`) and the content mapping
 * (`buildNotificationContent`) are pure — they take plain values and
 * are covered by `tests/notifications.test.ts`. The Tauri calls
 * (showing a popup, listening for clicks, syncing the badge) live in
 * the small wrappers below; node tests stub the plugin out (see
 * `tests/ts-resolve-hooks.mjs` + `tests/stubs/tauri-notification.mjs`).
 *
 * Routing: the notification `id` (a 32-bit int) is the routing
 * key — the same id the plugin popup and the Rust avatar popup
 * both carry. The module keeps a JS-side map from that id to the
 * conversation id — the `extra` payload is NOT relied on, since
 * desktop notification servers don't round-trip it on click. Call
 * popups have their own map (id → the caller's 1:1 conversation id,
 * or null when there is no thread yet — the click then just brings
 * the app forward, where the incoming-call popup is already on
 * screen). Ids come from a counter that wraps at the largest signed
 * 32-bit int.
 *
 * Popups are silent: no `sound` field is ever set (sound is a later
 * setting). Only live inbound messages notify — the caller (App.tsx,
 * the `onMessageNew` engine callback) runs the decision on the live
 * path only, never on bulk/initial sync inserts. Incoming calls
 * notify the same way, via the `onIncomingCall` engine callback —
 * once per call, never on a repeat frame while it rings.
 *
 * Avatars (Notification avatars): the popup carries the sender's
 * photo when one is cached — the contact's photo in a 1:1, the
 * sender's in a group — and the RENDERED initials avatar (or the
 * person glyph for an unknown number) when there is no photo (see
 * `notificationAvatar.ts`): the same avatar the conversation list
 * shows, through the same Rust path. Only a failed render leaves
 * the popup icon-less. It does NOT go through the plugin: the
 * plugin passes `icon` as the freedesktop `app_icon`, and GNOME
 * never renders it here — a plain path is treated as a theme name
 * (proven 2026-11-19) and the spec-correct `file://` URI renders
 * nothing either (proven 2026-11-19). So a popup WITH an avatar
 * goes through the Rust `show_notification_with_avatar` command
 * (`src-tauri/src/notifications.rs`), which sends it via
 * notify-rust's `image_path` hint — the hint GNOME loads via
 * Gio.File.new_for_path (a plain absolute path, not a URI) and
 * prefers over `app_icon`. Clicks on those popups arrive as the
 * Rust `notification-clicked` event, routed through the same maps
 * (the ids come from one shared counter). A popup WITHOUT an
 * avatar still uses the plugin (it works — don't churn it), and
 * so does an avatar popup when the Rust command fails (not Linux,
 * or the server refused it): the fallback reuses the same id, so
 * the route still holds. macOS and Windows never render the
 * avatar either way — the Rust command errors there and the
 * plugin popup shows without one, as before.
 *
 * OTP copy button (Linux only): a message popup whose body
 * carries a login code gets a "Copy code" button on the popup
 * itself (the Rust path only — the plugin exposes no actions).
 * The code is the same `detectOtpCode` extraction the thread's
 * OTP pill uses, and the button appears only when the preview
 * shows the text (a hidden preview hides the code too) and the
 * message is incoming. Tapping it copies the code to the system
 * clipboard (Rust, arboard) and does NOT open the thread — only
 * the popup-body click routes. A popup without an avatar takes
 * the plugin path and gets no button.
 *
 * Call actions (Linux only): an incoming-call popup gets Answer
 * + Decline buttons — but only while Bluetooth HFP is connected
 * (answering and declining both go over HFP, like the in-app
 * popup). Without HFP the popup has no buttons and its body says
 * to answer on the phone. A button tap arrives as the Rust
 * `notification-call-action` event and routes through the SAME
 * Answer/Decline handlers as the in-app popup
 * (`listenForNotificationCallActions`) — no second answer path.
 * The tap is guarded twice: the popup's caller must still be the
 * ringing caller (the call-action route holds the number), and
 * the call store must still say `incoming` — a tap on a stale
 * popup, after the call ended, does nothing.
 *
 * Dismissal (round 62, item 2): when the phone marks a conversation
 * read, the desktop clears that conversation's shown popups
 * (`dismissNotificationsForConversation`, below) — the Linux
 * notify-rust popups close via the Rust `close_notification`
 * command; a plugin popup (no avatar, or macOS/Windows) has no
 * close API, so it stays until the user dismisses it, and only its
 * route is dropped. The app-icon badge needs no dismiss call of
 * its own: App syncs it from the unread total, and the read push
 * zeroes that total.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  onAction,
  sendNotification as pluginSendNotification,
  type ActionPerformed,
} from "@tauri-apps/plugin-notification";
import { callStore, type CallParty } from "./calls";
import { detectOtpCode, type MessageCategory } from "./categories";
import type {
  Conversation,
  Message,
  PreviewModeOption,
  SyncAttachment,
} from "./types";
import { hideSignalPackLink } from "./stickerPacks";

/** Generic body when the preview mode hides the message text. */
export const GENERIC_NOTIFICATION_BODY = "New message";

/** Body for an incoming-call popup — the title names the caller. */
export const INCOMING_CALL_BODY = "Incoming call";

/**
 * Body for an incoming-call popup when Bluetooth HFP is down: the
 * OS popup carries no Answer/Decline buttons then (the Rust side
 * adds them together — see `sendCallNotification` — so there is no
 * Decline-only notification), and the body says to answer or
 * decline on the phone. NOTE: this no longer matches the in-app
 * popup's note — the in-app popup declines over the sync link
 * without Bluetooth (round 69), so its note says decline works
 * there. The title still names the caller.
 */
export const INCOMING_CALL_NO_HFP_BODY =
  "Incoming call\nBluetooth isn't connected – answer or decline on your phone";

/** Largest signed 32-bit int — the counter wraps here. */
const MAX_NOTIFICATION_ID = 2 ** 31 - 1;

/**
 * Cap on remembered click routes: a popup the user never clicks still
 * holds its route, so the oldest route is dropped past this size
 * instead of growing the map without bound.
 */
const MAX_NOTIFICATION_ROUTES = 256;

// ---- Pure decision + content mapping ----

export interface NotifyDecisionInput {
  /** True for an incoming message; own/sent messages never notify. */
  isIncoming: boolean;
  /** The master switch (Settings → Notifications). */
  notificationsEnabled: boolean;
  /** True when the conversation is muted (the optimistic mute list). */
  conversationMuted: boolean;
  /** The conversation's category (see `classifyConversation`). */
  category: MessageCategory;
  /** Categories the user muted in Settings → Notifications. */
  mutedCategories: readonly MessageCategory[];
  /** True when the desktop window currently has focus. */
  windowFocused: boolean;
  /** True when this conversation is the selected (open) one. */
  conversationSelected: boolean;
  /**
   * True when the message could not be decrypted (a live
   * undecryptable placeholder — empty body). It renders in the
   * thread but never pops a notification, matching mobile
   * (round 67): a decrypt failure is silent.
   */
  decryptFailed: boolean;
}

/**
 * Notify only when ALL are true: the message is incoming, the master
 * switch is on, the conversation isn't muted, its category isn't
 * muted, the message decrypted (a decrypt-failed placeholder never
 * notifies), and NOT (the window is focused AND this conversation is
 * the selected one — the user is already looking at it).
 */
export function shouldNotify(input: NotifyDecisionInput): boolean {
  return (
    input.isIncoming &&
    input.notificationsEnabled &&
    !input.conversationMuted &&
    !input.mutedCategories.includes(input.category) &&
    !input.decryptFailed &&
    !(input.windowFocused && input.conversationSelected)
  );
}

export interface NotifyCallDecisionInput {
  /** The master switch (Settings → Notifications). */
  notificationsEnabled: boolean;
  /** True when the caller's 1:1 conversation is muted — false when
   * there is no 1:1 thread for the caller yet. */
  conversationMuted: boolean;
  /** The caller's 1:1 conversation's category, or null when there is
   * no 1:1 thread — no category gate then. */
  category: MessageCategory | null;
  /** Categories the user muted in Settings → Notifications. */
  mutedCategories: readonly MessageCategory[];
  /**
   * True when the desktop window currently has focus. A call has no
   * thread to be "selected", and the in-app popup spans the whole
   * window — so focus alone means the user can already see the call
   * and needs no OS popup on top of it.
   */
  windowFocused: boolean;
}

/**
 * The call twin of `shouldNotify`: notify only when the master
 * switch is on, the caller's 1:1 (when one exists) isn't muted, its
 * category isn't muted, and the window isn't focused. There is no
 * incoming check — only incoming calls reach this decision — and no
 * preview-mode input: the caller's name is the title, and titles
 * are never hidden (same as message titles).
 */
export function shouldNotifyCall(input: NotifyCallDecisionInput): boolean {
  return (
    input.notificationsEnabled &&
    !input.conversationMuted &&
    (input.category === null ||
      !input.mutedCategories.includes(input.category)) &&
    !input.windowFocused
  );
}

/**
 * Whether the preview mode shows the message text. `when-unlocked`
 * shows it only while the window is focused — there is no desktop
 * lock screen, so focus stands in for "unlocked" (the approved
 * default).
 */
export function previewShowsText(
  previewMode: PreviewModeOption,
  windowFocused: boolean,
): boolean {
  switch (previewMode) {
    case "always":
      return true;
    case "never":
      return false;
    case "when-unlocked":
      return windowFocused;
  }
}

/** Label for one synced MMS attachment in a text-less notification. */
function syncAttachmentLabel(attachment: SyncAttachment): string {
  const mime = attachment.mimeType.toLowerCase();
  if (mime.startsWith("image/")) return "Photo";
  if (mime.startsWith("video/")) return "Video";
  if (
    mime === "audio/amr" ||
    mime === "audio/x-amr" ||
    mime === "audio/amr-wb" ||
    mime === "audio/3gpp"
  ) {
    return "Voice message";
  }
  if (mime.startsWith("audio/")) return "Audio";
  return "File";
}

/**
 * Body for a message with no text (media-only): one label per kind —
 * "Photo", "Video", "Voice message", "Audio", "GIF", "Sticker", or
 * "File" — from the first synced attachment, else the legacy GIF /
 * sticker / photo / file attachment. A message with neither text nor
 * attachments falls back to the generic body.
 */
export function mediaOnlyLabel(message: Message): string {
  const synced = message.syncAttachments?.[0];
  if (synced) return syncAttachmentLabel(synced);
  const attachment = message.attachment;
  if (attachment) {
    switch (attachment.kind) {
      case "gif":
        return "GIF";
      case "sticker":
        return "Sticker";
      case "photo":
        return "Photo";
      case "file":
        return "File";
    }
  }
  return GENERIC_NOTIFICATION_BODY;
}

export interface NotificationContent {
  title: string;
  body: string;
}

/**
 * Title + body for a popup. The title is the conversation title (the
 * group name for groups). The body is the message text — prefixed
 * with "Sender: " in groups — or the media label for a text-less
 * message, unless the preview mode hides it, in which case the body
 * is the generic "New message" (no sender, no text).
 */
export function buildNotificationContent(
  message: Message,
  conversation: Conversation,
  previewMode: PreviewModeOption,
  windowFocused: boolean,
): NotificationContent {
  const title = conversation.title;
  if (!previewShowsText(previewMode, windowFocused)) {
    return { title, body: GENERIC_NOTIFICATION_BODY };
  }
  const trimmed = hideSignalPackLink(message.body).trim();
  const text = trimmed !== "" ? trimmed : mediaOnlyLabel(message);
  // Groups name the sender ("Sender: text"); 1:1s don't need to —
  // the title already says who it is. A group message without a
  // sender name (older rows) shows the bare text, never "Unknown:".
  if (conversation.isGroup && message.senderName) {
    return { title, body: `${message.senderName}: ${text}` };
  }
  return { title, body: text };
}

/**
 * Title + body for an incoming-call popup. The title is the caller's
 * name — or the formatted number when the caller isn't a contact
 * (the engine resolves that before the party is built). The body is
 * the fixed "Incoming call", the same status line the in-app popup
 * shows — unless HFP is down (`canAnswer` false), in which case
 * the popup carries no Answer/Decline buttons and the body says to
 * answer on the phone instead. The preview mode never applies: the
 * name is the title, and titles are never hidden.
 */
export function buildCallNotificationContent(
  party: CallParty,
  canAnswer: boolean,
): NotificationContent {
  return {
    title: party.displayName,
    body: canAnswer ? INCOMING_CALL_BODY : INCOMING_CALL_NO_HFP_BODY,
  };
}

/**
 * Notification avatars: whose photo the popup shows. A 1:1 shows the
 * contact's photo (the conversation's `phoneNumber`); a group shows
 * the SENDER's photo (`message.address`), not the group's. Null when
 * the address is unknown — the popup then carries no icon.
 */
export function notificationAvatarAddress(
  message: Message,
  conversation: Conversation,
): string | null {
  if (conversation.isGroup) return message.address ?? null;
  return conversation.phoneNumber ?? null;
}

/**
 * A minimal conversation built from a live message, for the
 * notification decision when the thread is in NEITHER the list NOR
 * the cache (no `conversation_updated` landed for it — a dropped
 * frame, or a phone that hasn't sent one yet). Only the fields the
 * decision and the popup read are real: the title (contact name, else
 * the raw sender address, else "Unknown"), the message itself as the
 * latest message (drives the category — an OTP code in the body still
 * classifies as OTP), and the sender address as the 1:1 phone number
 * (drives the sender rule + the avatar lookup). The participants list
 * is a placeholder — the popup never reads it — and `unread` is 1
 * (this message). The real row replaces it as soon as the phone's
 * `conversation_updated` lands; this object is never stored.
 */
export function syntheticConversationForMessage(
  message: Message,
  opts: {
    /** Contact name for the sender, when the sender is a contact. */
    displayName: string | null;
    /** True when the thread is a group (the engine's live state). */
    isGroup: boolean;
    /** True when the sender is a contact (drives the Personal rule). */
    isContact: boolean;
  },
): Conversation {
  const address = message.address ?? null;
  const title = opts.displayName ?? address ?? "Unknown";
  return {
    id: message.conversationId,
    title,
    isGroup: opts.isGroup,
    participants: [title],
    ...(opts.isGroup || address === null ? {} : { phoneNumber: address }),
    isContact: opts.isContact,
    lastMessage: message.body,
    lastMessageAt: message.timestamp,
    unread: 1,
  };
}

/**
 * Notification avatars: the plugin `icon` value for a cached avatar's
 * absolute path — the `file://` URI for it. Only used by the plugin
 * fallback (an avatar popup whose Rust command failed): the
 * freedesktop spec says `app_icon` "should be either an URI (file://
 * is the only URI schema supported right now) or a name in a
 * freedesktop.org compliant icon theme" — a plain absolute path is
 * NEITHER, and GNOME's notification daemon treats it as a theme
 * name, looks it up, finds nothing, and shows no icon (proven
 * 2026-11-19: the lookup resolved and the path was right, but the
 * popup showed no avatar). The Rust path does NOT use this — the
 * `image-path` hint takes the plain absolute path, not a URI. The
 * URI is built with the URL parser so spaces and non-ASCII in the
 * path are percent-encoded; if parsing throws, the raw
 * concatenation is used instead of dropping the icon. Null/empty
 * means no icon.
 */
export function avatarIconPath(
  absolutePath: string | null | undefined,
): string | undefined {
  if (
    absolutePath === null ||
    absolutePath === undefined ||
    absolutePath === ""
  ) {
    return undefined;
  }
  try {
    return new URL(`file://${absolutePath}`).href;
  } catch {
    return `file://${absolutePath}`;
  }
}

/**
 * Why a notification carries an icon — or doesn't (TEMP-DIAG: the
 * device test that decides whether the avatar lookup or the
 * notification server drops the icon — see App's `onIncomingCall` /
 * `onMessageNew`, which log this reason with every notification):
 * - `resolved` — a cached avatar resolved to an absolute path; the
 *   icon IS passed to the Rust command, so a missing avatar in the
 *   popup is the notification server not rendering it.
 * - `initials` — no cached photo, but the rendered initials avatar
 *   (or the person glyph for an unknown number) was generated and
 *   passed as the icon instead (see `notificationAvatar.ts`).
 * - `no-avatar` — no cached avatar for the address at notification
 *   time (`avatarFor` found no contact, no photo, or no downloaded
 *   file yet) AND the initials fallback failed (or was never
 *   attempted) — the popup carries no icon.
 * - `path-failed` — a cached avatar exists but its absolute path
 *   didn't resolve (`absolutePathFor` threw, or the path came back
 *   empty).
 */
export type NotificationIconReason =
  | "resolved"
  | "initials"
  | "no-avatar"
  | "path-failed";

/**
 * The resolved icon plus its reason (see above). The icon is the
 * avatar file's ABSOLUTE path, plain — the Rust command takes it
 * as-is for the `image-path` hint; only the plugin fallback turns
 * it into a `file://` URI (via `avatarIconPath`).
 */
export interface NotificationIconOutcome {
  icon: string | undefined;
  reason: NotificationIconReason;
}

/**
 * Classify one notification-icon resolution: the cached avatar's
 * relative path (null when `avatarFor` found nothing) and its
 * absolute path (null when the caller never resolved one —
 * `absolutePathFor` itself returns a string or throws). The icon
 * is the absolute path itself; the reason names the step that
 * dropped it, so the diagnostics log can tell the lookup apart
 * from the notification server.
 */
export function resolveNotificationIcon(
  avatarPath: string | null,
  absolutePath: string | null | undefined,
): NotificationIconOutcome {
  if (avatarPath === null) {
    return { icon: undefined, reason: "no-avatar" };
  }
  if (
    absolutePath === null ||
    absolutePath === undefined ||
    absolutePath === ""
  ) {
    return { icon: undefined, reason: "path-failed" };
  }
  return { icon: absolutePath, reason: "resolved" };
}

// ---- Click routing: notification id -> conversation id ----

const notificationRoutes = new Map<number, string>();
/**
 * Call popups route separately: the value is the caller's 1:1
 * conversation id, or null when there is no thread yet (the click
 * then just brings the app forward). Kept apart from the message
 * map so a null can never be mistaken for a conversation id.
 */
const callNotificationRoutes = new Map<number, string | null>();
/**
 * Call-action routes: notification id → the caller's phone number,
 * for call popups that carry Answer/Decline buttons (HFP connected).
 * The number — not the conversation id — is what the
 * `notification-call-action` listener matches against the ringing
 * caller, so a tap on a stale popup (an earlier caller's, still in
 * the tray while a new call rings) can never answer the wrong call.
 * Registered only when the popup actually has buttons (the Rust
 * path with HFP up); a plugin fallback removes it again.
 */
const callActionRoutes = new Map<number, string>();
let nextId = 1;

/** Next routing id: a counter, wrapping at the 32-bit bound. */
export function allocateNotificationId(): number {
  const id = nextId;
  nextId = nextId >= MAX_NOTIFICATION_ID ? 1 : nextId + 1;
  return id;
}

/**
 * Remember a route in either map, evicting the oldest past the cap
 * (Map iterates in insertion order) so unclicked popups can't grow
 * a map without bound.
 */
function registerRoute<T>(
  routes: Map<number, T>,
  notificationId: number,
  value: T,
): void {
  if (!routes.has(notificationId) && routes.size >= MAX_NOTIFICATION_ROUTES) {
    const oldest = routes.keys().next().value;
    if (oldest !== undefined) routes.delete(oldest);
  }
  routes.set(notificationId, value);
}

/** Remember which conversation a notification id opens. */
export function registerNotificationRoute(
  notificationId: number,
  conversationId: string,
): void {
  registerRoute(notificationRoutes, notificationId, conversationId);
}

/**
 * Remember which conversation a call notification id opens — null
 * when the caller has no 1:1 thread yet.
 */
export function registerCallNotificationRoute(
  notificationId: number,
  conversationId: string | null,
): void {
  registerRoute(callNotificationRoutes, notificationId, conversationId);
}

/** Peek at a route without consuming it. */
export function lookupNotificationRoute(
  notificationId: number,
): string | undefined {
  return notificationRoutes.get(notificationId);
}

/** Take a route (lookup + delete): a click routes exactly once. */
export function takeNotificationRoute(
  notificationId: number,
): string | undefined {
  const conversationId = notificationRoutes.get(notificationId);
  if (conversationId !== undefined) {
    notificationRoutes.delete(notificationId);
  }
  return conversationId;
}

/**
 * Peek at a call route without consuming it. Null means the route
 * exists but the caller has no thread; undefined means no route.
 */
export function lookupCallNotificationRoute(
  notificationId: number,
): string | null | undefined {
  return callNotificationRoutes.get(notificationId);
}

/**
 * Take a call route (lookup + delete): a click routes exactly once.
 * Null means the route existed but the caller has no thread;
 * undefined means no route.
 */
export function takeCallNotificationRoute(
  notificationId: number,
): string | null | undefined {
  const conversationId = callNotificationRoutes.get(notificationId);
  if (conversationId !== undefined) {
    callNotificationRoutes.delete(notificationId);
  }
  return conversationId;
}

/** Drop a route without routing (a popup that failed to show). */
export function removeNotificationRoute(notificationId: number): void {
  notificationRoutes.delete(notificationId);
}

/** Drop a call route without routing (a popup that failed to show). */
export function removeCallNotificationRoute(notificationId: number): void {
  callNotificationRoutes.delete(notificationId);
}

/**
 * Remember which caller a call popup's Answer/Decline buttons act
 * on — the phone number, for the stale-popup guard (see above).
 */
export function registerCallActionRoute(
  notificationId: number,
  phoneNumber: string,
): void {
  registerRoute(callActionRoutes, notificationId, phoneNumber);
}

/**
 * Take a call-action route (lookup + delete): a button tap acts
 * exactly once.
 */
export function takeCallActionRoute(
  notificationId: number,
): string | undefined {
  const phoneNumber = callActionRoutes.get(notificationId);
  if (phoneNumber !== undefined) {
    callActionRoutes.delete(notificationId);
  }
  return phoneNumber;
}

/** Drop a call-action route without acting (a popup that lost its buttons). */
export function removeCallActionRoute(notificationId: number): void {
  callActionRoutes.delete(notificationId);
}

/** Forget every route (tests; nothing in the app calls this). */
export function clearNotificationRoutes(): void {
  notificationRoutes.clear();
  callNotificationRoutes.clear();
  callActionRoutes.clear();
}

/** How many routes are remembered (tests assert the cap with this). */
export function notificationRouteCount(): number {
  return notificationRoutes.size;
}

/** How many call routes are remembered (tests assert the cap). */
export function callNotificationRouteCount(): number {
  return callNotificationRoutes.size;
}

/** How many call-action routes are remembered (tests assert the cap). */
export function callActionRouteCount(): number {
  return callActionRoutes.size;
}

// ---- Tauri wrappers ----

/**
 * Show one avatar popup through the Rust notify-rust command (see
 * `src-tauri/src/notifications.rs`): the `image-path` hint GNOME
 * actually renders. Resolves once the popup is shown (the click
 * wait runs on a Rust thread); rejects when the command is missing
 * or the server refuses the popup — the caller falls back to the
 * plugin then. The invoke arg keys are camelCase (the Tauri v2
 * rule); the Rust params are the snake_case twins.
 *
 * `opts.otpCode` adds the "Copy code" button to a message popup
 * (absent entirely when there is no code — the button shows only
 * when a code is present); `opts.callActions` adds the Answer +
 * Decline buttons to a call popup. Both keys are omitted when
 * unset, so a plain popup sends exactly the args it always did.
 */
async function showAvatarNotification(
  notificationId: number,
  title: string,
  body: string,
  avatarPath: string,
  opts?: { otpCode?: string; callActions?: boolean },
): Promise<void> {
  await invoke("show_notification_with_avatar", {
    notificationId,
    title,
    body,
    avatarPath,
    ...(opts?.otpCode !== undefined ? { otpCode: opts.otpCode } : {}),
    ...(opts?.callActions ? { callActions: true } : {}),
  });
}

/**
 * The plugin fallback for an avatar popup whose Rust command failed:
 * the same popup, same id (so the already-registered route still
 * holds), with the avatar as the plugin's `icon` — the `file://`
 * URI form (see `avatarIconPath`). The avatar won't render on
 * GNOME (that's why the Rust path exists), but the message still
 * notifies. Returns false when even the plugin popup couldn't be
 * shown, so the caller can drop the route.
 */
function showPluginNotification(
  id: number,
  title: string,
  body: string,
  icon?: string,
): boolean {
  try {
    // Notification avatars: only when a photo was resolved — the
    // key must be absent entirely otherwise (the popup then shows
    // the app icon, exactly as before).
    const pluginIcon =
      icon !== undefined ? avatarIconPath(icon) : undefined;
    pluginSendNotification({
      id,
      title,
      body,
      ...(pluginIcon !== undefined ? { icon: pluginIcon } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Show the popup for one message. Registers the click route first so
 * a fast click still routes, then shows the popup — silent (no
 * `sound` field). The optional `icon` is the sender's avatar as an
 * ABSOLUTE path (see `resolveNotificationIcon`): with one, the
 * popup goes through the Rust notify-rust command; without one, or
 * when the Rust command fails, it goes through the plugin. Returns
 * the notification id, or null when the popup couldn't be shown
 * (the route is dropped in that case).
 *
 * OTP copy button: when the message is incoming and the preview
 * shows its text, the login code (same `detectOtpCode` extraction
 * as the thread's OTP pill) rides to the Rust command, which puts
 * a "Copy code" button on the popup. A hidden preview hides the
 * code too — the button must never leak what the popup doesn't
 * show — and a code the user sent needs no copying. A plugin
 * popup (no avatar, or a failed Rust invoke) gets no button: the
 * plugin exposes no actions.
 */
export function sendMessageNotification(
  message: Message,
  conversation: Conversation,
  previewMode: PreviewModeOption,
  windowFocused: boolean,
  icon?: string,
): number | null {
  const content = buildNotificationContent(
    message,
    conversation,
    previewMode,
    windowFocused,
  );
  const otpCode =
    !message.isOutgoing && previewShowsText(previewMode, windowFocused)
      ? detectOtpCode(message.body)
      : null;
  const id = allocateNotificationId();
  registerNotificationRoute(id, message.conversationId);
  if (icon !== undefined) {
    // Notification avatars: the Rust path. The invoke is async;
    // the route is already registered, so a fast click still
    // routes. A rejected invoke (not Linux, or the server refused
    // it) falls back to the plugin popup with the same id — the
    // message still notifies, just without the avatar (and without
    // the Copy button — the plugin has no actions).
    void showAvatarNotification(
      id,
      content.title,
      content.body,
      icon,
      otpCode !== null ? { otpCode } : undefined,
    ).catch(() => {
      if (!showPluginNotification(id, content.title, content.body, icon)) {
        removeNotificationRoute(id);
      }
    });
    return id;
  }
  if (!showPluginNotification(id, content.title, content.body)) {
    removeNotificationRoute(id);
    return null;
  }
  return id;
}

/**
 * Show the popup for one incoming call. Mirrors
 * `sendMessageNotification`: the click route is registered first so
 * a fast click still routes, then the popup shows — silent (no
 * `sound` field). `conversationId` is the caller's 1:1 thread when
 * one exists, else null (the click then just brings the app
 * forward). The optional `icon` is the caller's avatar as an
 * ABSOLUTE path: with one, the popup goes through the Rust
 * notify-rust command; without one, or when the Rust command
 * fails, it goes through the plugin. Returns the notification id,
 * or null when the popup couldn't be shown (the route is dropped in
 * that case).
 *
 * Call actions: `options.canAnswer` (Bluetooth HFP connected — the
 * caller checks `getHfpStatus()`) puts Answer + Decline buttons
 * on the popup and registers the call-action route (the caller's
 * number, for the stale-popup guard). Without it the popup has no
 * buttons and its body says to answer on the phone. The buttons
 * exist only on the Rust path: a plugin popup (no avatar, or a
 * failed Rust invoke) carries no buttons and registers no route —
 * the body line is the whole no-HFP story there. Defaults to no
 * buttons: a caller that never checked HFP must never promise an
 * answer it can't deliver.
 */
export function sendCallNotification(
  party: CallParty,
  conversationId: string | null,
  icon?: string,
  options?: { canAnswer?: boolean },
): number | null {
  const canAnswer = options?.canAnswer ?? false;
  const content = buildCallNotificationContent(party, canAnswer);
  const id = allocateNotificationId();
  registerCallNotificationRoute(id, conversationId);
  if (icon !== undefined) {
    // Notification avatars: the Rust path (see
    // `sendMessageNotification` — same fallback). The call-action
    // route is registered only for a popup that actually carries
    // buttons; a fallback to the plugin (no buttons there) drops
    // it again.
    if (canAnswer) {
      registerCallActionRoute(id, party.phoneNumber);
    }
    void showAvatarNotification(
      id,
      content.title,
      content.body,
      icon,
      canAnswer ? { callActions: true } : undefined,
    ).catch(() => {
      removeCallActionRoute(id);
      if (!showPluginNotification(id, content.title, content.body, icon)) {
        removeCallNotificationRoute(id);
      }
    });
    return id;
  }
  if (!showPluginNotification(id, content.title, content.body)) {
    removeCallNotificationRoute(id);
    return null;
  }
  return id;
}

/**
 * Listen for notification clicks, once, for the app's lifetime. A
 * click looks its notification id up in the route maps and calls
 * `onOpenConversation` with the conversation id — or, for a call
 * popup, `onOpenCall` with the caller's 1:1 conversation id (null
 * when there is no thread yet). An unknown id (a popup from before
 * this launch, or an already-routed one) is ignored. Two sources
 * feed the one lookup: the plugin's `onAction` (`tap` on a plugin
 * popup) and the Rust `notification-clicked` event (a click on a
 * notify-rust avatar popup) — the routing ids come from one shared
 * counter, so one lookup covers message and call popups from
 * either path. Returns an unlisten function for cleanup.
 */
export async function listenForNotificationClicks(
  onOpenConversation: (conversationId: string) => void,
  onOpenCall?: (conversationId: string | null) => void,
): Promise<() => void> {
  // One lookup for both popup paths: the message map first, then
  // the call map. A click routes exactly once (the route is taken).
  const routeClick = (id: number): void => {
    const conversationId = takeNotificationRoute(id);
    if (conversationId !== undefined) {
      onOpenConversation(conversationId);
      return;
    }
    if (onOpenCall === undefined) return;
    const callRoute = takeCallNotificationRoute(id);
    if (callRoute === undefined) return;
    // The popup is gone after a click, so its buttons are too —
    // drop the call-action route with the click route.
    removeCallActionRoute(id);
    onOpenCall(callRoute);
  };
  const listener = await onAction((event: ActionPerformed) => {
    // Desktop reports a click on the notification itself as `tap`;
    // no action types are registered, so anything else is ignored.
    if (event.actionId !== "tap") return;
    const id = event.notification?.id;
    if (id === undefined) return;
    routeClick(id);
  });
  // The Rust notify-rust path (avatar popups) reports its clicks as
  // a `notification-clicked` event carrying the routing id — same
  // maps, same lookup. A malformed payload is ignored, never a
  // crash.
  const unlistenRust = await listen<{ notificationId: number }>(
    "notification-clicked",
    (event) => {
      const id = event.payload?.notificationId;
      if (typeof id !== "number") return;
      routeClick(id);
    },
  );
  return () => {
    void listener.unregister();
    unlistenRust();
  };
}

/**
 * Listen for incoming-call popup button taps (Linux only — the
 * Rust notify-rust path), once, for the app's lifetime. A tap
 * arrives as the Rust `notification-call-action` event carrying
 * the routing id and the button ("answer" | "decline") and routes
 * through the SAME handlers as the in-app popup's Answer/Decline
 * buttons (`answerIncomingCall` / `declineIncomingCall` in
 * `hfp.ts` — the caller passes those in, so there is no second
 * answer path).
 *
 * Two guards, both before the handler runs: the popup's
 * call-action route must exist (an unknown id — a popup from
 * before this launch, or an already-tapped one — is ignored), and
 * the call store must still say `incoming` for THAT caller (the
 * route holds the phone number). A tap on a stale popup — the
 * call ended, or a new call is ringing while an old popup still
 * sits in the tray — does nothing. The route is taken (one-shot)
 * before the guards, so a tap acts at most once. A malformed
 * payload is ignored, never a crash. Returns an unlisten function
 * for cleanup.
 */
export async function listenForNotificationCallActions(
  onAnswer: () => void,
  onDecline: () => void,
): Promise<() => void> {
  const unlisten = await listen<{
    notificationId: number;
    action: string;
  }>("notification-call-action", (event) => {
    const id = event.payload?.notificationId;
    const action = event.payload?.action;
    if (typeof id !== "number") return;
    if (action !== "answer" && action !== "decline") return;
    const phoneNumber = takeCallActionRoute(id);
    if (phoneNumber === undefined) return;
    const snapshot = callStore.getSnapshot();
    if (snapshot.state !== "incoming") return;
    if (snapshot.party?.phoneNumber !== phoneNumber) return;
    if (action === "answer") onAnswer();
    else onDecline();
  });
  return unlisten;
}

/**
 * Sync the app-icon badge with the total unread count (everything
 * except archived — the caller computes the total). A zero total
 * clears the badge via `null`. Best-effort: a missing command or a
 * dropped bridge must never break the UI. The `set_badge_count`
 * command is the Rust side's contract — its `{ count }` shape is
 * agreed, do not change it here.
 */
export async function syncBadgeCount(totalUnread: number): Promise<void> {
  try {
    await invoke("set_badge_count", {
      count: totalUnread > 0 ? totalUnread : null,
    });
  } catch {
    // Best-effort only (see above).
  }
}

/**
 * Round 62, item 2 — the notification ids whose popups belong to
 * one conversation (insertion order). Pure over the route map, so
 * tests can assert the selection without a bridge.
 */
export function notificationIdsForConversation(
  conversationId: string,
): number[] {
  const ids: number[] = [];
  for (const [id, conv] of notificationRoutes) {
    if (conv === conversationId) ids.push(id);
  }
  return ids;
}

/**
 * Round 62, item 2 — dismiss a conversation's shown popups because
 * the phone marked it read (the `conversation_updated` unread:0
 * push — see `onConversationRead` in App.tsx). The routes go first,
 * so a late click can never route to a read thread; then each id is
 * closed via the Rust `close_notification` command (Linux
 * notify-rust popups — the command looks the routing id up in the
 * Rust-side registry and closes the server notification). Best
 * effort throughout: a missing command (macOS/Windows, or a
 * plugin-path popup with no close API) just leaves the popup for
 * the user to dismiss, and never throws into the read path.
 */
export async function dismissNotificationsForConversation(
  conversationId: string,
): Promise<void> {
  const ids = notificationIdsForConversation(conversationId);
  for (const id of ids) notificationRoutes.delete(id);
  for (const id of ids) {
    try {
      await invoke("close_notification", { notificationId: id });
    } catch {
      // Best-effort only (see above).
    }
  }
}
