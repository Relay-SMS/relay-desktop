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
 * sender's in a group. It does NOT go through the plugin: the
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
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  onAction,
  sendNotification as pluginSendNotification,
  type ActionPerformed,
} from "@tauri-apps/plugin-notification";
import type { CallParty } from "./calls";
import type { MessageCategory } from "./categories";
import type {
  Conversation,
  Message,
  PreviewModeOption,
  SyncAttachment,
} from "./types";

/** Generic body when the preview mode hides the message text. */
export const GENERIC_NOTIFICATION_BODY = "New message";

/** Body for an incoming-call popup — the title names the caller. */
export const INCOMING_CALL_BODY = "Incoming call";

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
}

/**
 * Notify only when ALL are true: the message is incoming, the master
 * switch is on, the conversation isn't muted, its category isn't
 * muted, and NOT (the window is focused AND this conversation is the
 * selected one — the user is already looking at it).
 */
export function shouldNotify(input: NotifyDecisionInput): boolean {
  return (
    input.isIncoming &&
    input.notificationsEnabled &&
    !input.conversationMuted &&
    !input.mutedCategories.includes(input.category) &&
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
  const trimmed = message.body.trim();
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
 * shows. The preview mode never applies: the name is the title, and
 * titles are never hidden.
 */
export function buildCallNotificationContent(
  party: CallParty,
): NotificationContent {
  return { title: party.displayName, body: INCOMING_CALL_BODY };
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
 * - `no-avatar` — no cached avatar for the address at notification
 *   time (`avatarFor` found no contact, no photo, or no downloaded
 *   file yet).
 * - `path-failed` — a cached avatar exists but its absolute path
 *   didn't resolve (`absolutePathFor` threw, or the path came back
 *   empty).
 */
export type NotificationIconReason =
  | "resolved"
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

/** Forget every route (tests; nothing in the app calls this). */
export function clearNotificationRoutes(): void {
  notificationRoutes.clear();
  callNotificationRoutes.clear();
}

/** How many routes are remembered (tests assert the cap with this). */
export function notificationRouteCount(): number {
  return notificationRoutes.size;
}

/** How many call routes are remembered (tests assert the cap). */
export function callNotificationRouteCount(): number {
  return callNotificationRoutes.size;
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
 */
async function showAvatarNotification(
  notificationId: number,
  title: string,
  body: string,
  avatarPath: string,
): Promise<void> {
  await invoke("show_notification_with_avatar", {
    notificationId,
    title,
    body,
    avatarPath,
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
  const id = allocateNotificationId();
  registerNotificationRoute(id, message.conversationId);
  if (icon !== undefined) {
    // Notification avatars: the Rust path. The invoke is async;
    // the route is already registered, so a fast click still
    // routes. A rejected invoke (not Linux, or the server refused
    // it) falls back to the plugin popup with the same id — the
    // message still notifies, just without the avatar.
    void showAvatarNotification(id, content.title, content.body, icon).catch(
      () => {
        if (
          !showPluginNotification(id, content.title, content.body, icon)
        ) {
          removeNotificationRoute(id);
        }
      },
    );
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
 */
export function sendCallNotification(
  party: CallParty,
  conversationId: string | null,
  icon?: string,
): number | null {
  const content = buildCallNotificationContent(party);
  const id = allocateNotificationId();
  registerCallNotificationRoute(id, conversationId);
  if (icon !== undefined) {
    // Notification avatars: the Rust path (see
    // `sendMessageNotification` — same fallback).
    void showAvatarNotification(id, content.title, content.body, icon).catch(
      () => {
        if (
          !showPluginNotification(id, content.title, content.body, icon)
        ) {
          removeCallNotificationRoute(id);
        }
      },
    );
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
