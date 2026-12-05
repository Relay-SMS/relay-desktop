/**
 * Link flow: typed wrappers around the Tauri commands in ARCHITECTURE.md
 * ("Tauri command surface"). The command names and shapes are the shared
 * contract with the Rust side — do not rename or reshape them.
 *
 * Outside the desktop app (plain browser / vite preview) there is no
 * Tauri bridge: every call throws LinkUnavailableError, and the UI shows
 * an honest "Linking needs the desktop app" state instead of crashing or
 * inventing phones or connection state.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { MessageCategory } from "./categories";
import type { MapsProvider } from "./smartActions";
import type { EncryptionSettingKey, E2eProbeMethod } from "./types";
import type { DisplaySettingKey } from "./types";

export interface DeviceIdentity {
  device_id: string;
  display_name: string;
  kind: string;
  pairing_url: string;
}

export interface DiscoveredPhone {
  name: string;
  host: string;
  port: number;
  hub_id: string;
  /** The phone's tunnel IPv4 address from the mDNS TXT `tip` record,
   * when its tunnel is up — absent means no tunnel path right now. */
  tunnel_ip?: string;
}

/** The hub phone's fixed sync port (mDNS advertises it; the manual
 * address entry defaults to it). */
export const DEFAULT_HUB_PORT = 47831;

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "failed";

export interface ConnectionStatus {
  state: ConnectionState;
  hub_name?: string;
  hub_id?: string;
  error?: string;
  /** Which address won the connect ("lan" | "tunnel") — INTERNAL
   * ONLY, for logs and diagnostics. Never rendered: the status just
   * says Connected. */
  via?: "lan" | "tunnel";
}

/**
 * One hub this computer has seen before, from the Rust last-known
 * store (`known_hubs.json`): the addresses it was last reached at.
 * `last_seen` is epoch seconds. `tunnel_ip` is the address the
 * remote case dials — mDNS cannot reach a phone that is out, so the
 * stored address is the only way to reach it.
 */
export interface KnownHub {
  hub_id: string;
  name: string;
  tunnel_ip?: string | null;
  lan_host?: string | null;
  last_working?: "tunnel" | "lan" | null;
  last_seen: number;
}

/**
 * Whether a stored hub counts as a "Known phone" for the Settings →
 * Linked devices list: a hub this computer has actually connected to
 * (`last_working` is set by a successful connect), or the linked
 * phone — which may predate the store, so its first recorded connect
 * may not be in it. A hub merely seen on the LAN (another Relay phone
 * nearby, never linked) is not known, even when the store holds a
 * sighting of it.
 */
export function isKnownPhone(
  hub: KnownHub,
  linkedHubId: string | null,
): boolean {
  return (
    hub.last_working != null ||
    (linkedHubId !== null && linkedHubId !== "" && hub.hub_id === linkedHubId)
  );
}

/**
 * Short relative form of a known hub's `last_seen` (epoch seconds):
 * "Just now", "5 min ago", "3 h ago", "2 d ago", else the date. `now`
 * is epoch millis (injectable for tests).
 */
export function formatLastSeen(lastSeenSecs: number, nowMs = Date.now()): string {
  const ageMs = Math.max(0, nowMs - lastSeenSecs * 1000);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (ageMs < minute) return "Just now";
  if (ageMs < hour) return `${Math.floor(ageMs / minute)} min ago`;
  if (ageMs < day) return `${Math.floor(ageMs / hour)} h ago`;
  if (ageMs < 7 * day) return `${Math.floor(ageMs / day)} d ago`;
  return new Date(lastSeenSecs * 1000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

/** True when the page runs inside the Tauri webview (the bridge exists). */
export function isTauri(): boolean {
  return (
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
  );
}

/** Thrown by every wrapper below when there is no Tauri bridge. */
export class LinkUnavailableError extends Error {
  constructor() {
    super("Linking needs the desktop app");
    this.name = "LinkUnavailableError";
  }
}

function requireTauri(): void {
  if (!isTauri()) throw new LinkUnavailableError();
}

export async function getDeviceIdentity(): Promise<DeviceIdentity> {
  requireTauri();
  return invoke<DeviceIdentity>("get_device_identity");
}

export async function scanForPhones(
  timeoutSecs = 5,
): Promise<DiscoveredPhone[]> {
  requireTauri();
  // Tauri v2 expects invoke argument keys in camelCase: the Rust side
  // declares `timeout_secs`, but the bridge looks for `timeoutSecs`.
  // Sending the snake_case key fails instantly with "missing required
  // key timeoutSecs" and no scan ever runs (seen on device 2026-11-13).
  return invoke<DiscoveredPhone[]>("scan_for_phones", {
    timeoutSecs,
  });
}

/**
 * TLS-connect to a hub phone and authenticate. `hubId` is the
 * expected hub (from discovery — the mDNS TXT record — or the stored
 * link): the backend keys the TLS pin by it, so a mismatch fails only
 * this hub and the caller can try another. Without it, two hubs on one
 * network deadlock pairing (the first hub's handshake pins its cert
 * and the second hub then hard-fails TLS). The Rust side declares
 * `hub_id`, but the bridge wants the camelCase key `hubId` (same rule
 * as `scanForPhones`).
 *
 * `tunnelIp` is the phone's tunnel address from the TXT `tip` record
 * (or the last-known store / a manually typed address): the backend
 * dials it first, with the LAN host as fallback. An empty `host`
 * means "no LAN address known" (a remote dial): the tunnel candidate
 * stands alone. Omit `tunnelIp` when there is no tunnel address —
 * the backend dials the LAN host only then.
 */
export async function connectToPhone(
  host: string,
  port: number,
  hubId: string,
  tunnelIp?: string,
): Promise<ConnectionStatus> {
  requireTauri();
  return invoke<ConnectionStatus>("connect_to_phone", {
    host,
    port,
    hubId,
    ...(tunnelIp !== undefined ? { tunnelIp } : {}),
  });
}

/**
 * The hubs this computer has seen before, most recently seen first —
 * the "Known phones" list. An empty list means no hub has ever been
 * seen.
 */
export async function listKnownHubs(): Promise<KnownHub[]> {
  requireTauri();
  return invoke<KnownHub[]>("list_known_hubs");
}

/**
 * Forget a known hub: the backend removes its entry from the
 * last-known store and deletes its pinned TLS fingerprint, so it
 * leaves the "Known phones" list and leaves nothing behind on this
 * computer. Local only — it never touches the phone, and it never
 * disconnects. A phone reinstall mints a new hub id, so the old
 * entry can never connect again; this is how those stale rows go
 * away. The caller reloads the list after this returns. CamelCase
 * key: `hubId`.
 */
export async function forgetKnownHub(hubId: string): Promise<boolean> {
  requireTauri();
  return invoke<boolean>("forget_known_hub", { hubId });
}

/**
 * Record a tunnel address the phone reported over the wire
 * (`sync_started` / `hub_status` — the sync engine owns the frames
 * and reports the one field the backend needs). `tunnelIp: null` is
 * a no-op on the backend — it means "no tunnel right now", never
 * "forget the stored address". CamelCase keys: `hubId` / `tunnelIp`.
 */
export async function noteHubTunnelIp(
  hubId: string,
  tunnelIp: string | null,
): Promise<void> {
  requireTauri();
  return invoke<void>("note_hub_tunnel_ip", { hubId, tunnelIp });
}

export async function disconnectFromPhone(): Promise<void> {
  requireTauri();
  return invoke<void>("disconnect");
}

/**
 * Forget a linked phone: the backend closes the channel, stops
 * reconnecting, and deletes that hub's pinned TLS fingerprint, so
 * pairing again starts from scratch. Only that hub's pin is deleted.
 * The caller wipes the cached messages itself after this returns.
 * CamelCase key: `hubId`.
 */
export async function forgetPhone(hubId: string): Promise<void> {
  requireTauri();
  return invoke<void>("forget_phone", { hubId });
}

export async function getConnectionStatus(): Promise<ConnectionStatus> {
  requireTauri();
  return invoke<ConnectionStatus>("get_connection_status");
}

/**
 * Ask the hub to start (or restart) a sync. `mode` is `"full"` or
 * `"new_only"`; `sinceMessageId` is the stored global cursor (`"0"` on
 * a first sync). Round 36: `sinceNoteMessageId` is the stored NOTE
 * cursor (`"0"` on a first sync) — note messages live in their own id
 * space, so the hub needs their own cursor for the delta path. An
 * older phone ignores the unknown field (lenient JSON) and streams
 * the full notes snapshot instead, which the prune still converges.
 * Rejects with "not connected" when no session is live. The Rust
 * side declares `since_message_id` / `since_note_message_id`, but
 * the bridge wants the camelCase keys `sinceMessageId` /
 * `sinceNoteMessageId` (same rule as `scanForPhones`).
 */
export async function startSync(
  mode: "full" | "new_only",
  sinceMessageId = "0",
  sinceNoteMessageId = "0",
): Promise<void> {
  requireTauri();
  return invoke<void>("start_sync", {
    mode,
    sinceMessageId,
    sinceNoteMessageId,
  });
}

/**
 * Ask the hub for one page of one conversation: messages with id
 * strictly below `beforeId` (`"0"` = newest), newest first, at most
 * `limit` rows. The hub answers with one `messages_batch` on the
 * `sync-message` event. Rejects with "not connected" when no session is
 * live. CamelCase keys again: `conversationId` / `beforeId`.
 */
export async function requestMessages(
  conversationId: string,
  beforeId: string,
  limit = 200,
): Promise<void> {
  requireTauri();
  return invoke<void>("request_messages", {
    conversationId,
    beforeId,
    limit,
  });
}

/**
 * Ask the hub for a full contact snapshot (Slice 5 repair / retry).
 * The phone answers with `contacts` batches (or `contacts_error`)
 * on the `sync-message` event; a normal sync carries the snapshot
 * inside `sync_request`, so this is only the on-demand path. Rejects
 * with "not connected" when no session is live.
 */
export async function requestContacts(): Promise<void> {
  requireTauri();
  return invoke<void>("request_contacts");
}

/**
 * Ask the hub for one contact photo (Slice 5). `address` is the
 * normalized number, exactly as it appears in the CONTACT payload —
 * the phone resolves it with the same lookup its own UI uses. The
 * phone answers with `attachment_chunk` frames (id
 * `avatar:<number>`, the Slice 4 machinery) or one
 * `attachment_error` on the `sync-message` event. Rejects with "not
 * connected" when no session is live.
 */
export async function requestAvatar(address: string): Promise<void> {
  requireTauri();
  return invoke<void>("request_avatar", { address });
}

/**
 * Ask the hub for one sticker-pack file's bytes (Round B pack
 * sync). The phone answers with `sticker_pack_file_chunk` frames
 * or one `sticker_pack_file_error` on the `sync-message` event.
 * Rejects with "not connected" when no session is live. CamelCase
 * keys: `packId` / `file`.
 */
export async function requestStickerPackFile(
  packId: string,
  file: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("request_sticker_pack_file", { packId, file });
}

/**
 * One entry of a media send's `attachments` array (Slice 4 wire shape,
 * snake_case — Rust passes the value through verbatim). Each entry is
 * exactly one of: an upload reference (`upload_index` + `mime_type` +
 * optional `file_name` / `width` / `height` / `duration_ms`) or a
 * sticker (`sticker_emoji`).
 */
export interface SendAttachmentWire {
  upload_index?: number;
  sticker_emoji?: string;
  /**
   * Round B — a custom-pack sticker upload: the pack + file the
   * uploaded bytes came from, alongside `sticker_emoji` (the
   * sticker's mapped emoji). Additive: an older phone ignores the
   * unknown keys and sends the upload as a plain MMS image; a
   * current phone applies its sticker send plan (plain MMS gets a
   * first-frame PNG, E2E keeps the original animated file).
   */
  sticker_pack_id?: string;
  sticker_file?: string;
  mime_type?: string;
  file_name?: string;
  width?: number;
  height?: number;
  duration_ms?: number;
}

/**
 * Ask the hub to send a text message in an existing conversation
 * (Slice 3). `clientMessageId` is this desktop's UUID v4 key for the
 * send — a retry reuses the same key, and the phone's dedup makes the
 * retry safe instead of double-sending. `replyToMessageId` is the
 * quoted message's phone id, when this is a reply; it is omitted (not
 * null) for a plain send. The body goes as typed — the phone appends
 * the user's signature itself. Slice 4 adds an optional `attachments`
 * array (a media send — the uploads must already be on the phone);
 * a text send omits it entirely. Rejects with "not connected" when no
 * session is live. CamelCase keys: `conversationId` /
 * `clientMessageId` / `replyToMessageId` / `attachments`.
 */
export async function sendMessage(
  conversationId: string,
  body: string,
  clientMessageId: string,
  replyToMessageId?: string,
  attachments?: SendAttachmentWire[],
): Promise<void> {
  requireTauri();
  return invoke<void>("send_message", {
    conversationId,
    body,
    clientMessageId,
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  });
}

/**
 * Ask the hub to schedule a text message in an existing conversation
 * (Phase 2). `clientMessageId` is this desktop's UUID v4 key for the
 * schedule — a retry after a lost ack reuses the same key, and the
 * phone's dedup makes the retry safe instead of double-scheduling.
 * `sendAt` is the send time in epoch millis. The phone acks with
 * `message_scheduled`, refuses via `message_failed`, and the fired
 * message arrives as `message_new` carrying the key. Text only —
 * scheduled media is out of this phase. Rejects with "not connected"
 * when no session is live. CamelCase keys: `conversationId` /
 * `clientMessageId` / `sendAt`.
 */
export async function scheduleMessage(
  conversationId: string,
  body: string,
  clientMessageId: string,
  sendAt: number,
): Promise<void> {
  requireTauri();
  return invoke<void>("schedule_message", {
    conversationId,
    body,
    clientMessageId,
    sendAt,
  });
}

/**
 * Ask the hub to cancel a scheduled message (Phase 2 follow-up).
 * `clientMessageId` is this desktop's UUID v4 key for the schedule —
 * the same key the `schedule_message` frame carried. The phone acks
 * with `schedule_cancelled` (idempotently — an unknown or already-fired
 * key still acks); only a genuine internal failure answers
 * `message_failed`. Rejects with "not connected" when no session is
 * live — the caller refuses the cancel then, instead of queueing it.
 * CamelCase key: `clientMessageId`.
 */
export async function cancelScheduled(clientMessageId: string): Promise<void> {
  requireTauri();
  return invoke<void>("cancel_scheduled", { clientMessageId });
}

/**
 * Ask the hub to cancel a phone-originated scheduled message
 * (round 71, item 19 — the phone → desktop scheduled listing).
 * `messageId` is the phone's scheduled-message row id for the
 * schedule — the phone created it, so there is no desktop client key
 * to cancel by. The phone acks with `schedule_cancelled` carrying
 * `message_id` (idempotently — an unknown or already-fired row id
 * still acks); only a genuine internal failure answers
 * `message_failed`. Rejects with "not connected" when no session is
 * live — the caller refuses the cancel then, instead of queueing it.
 * CamelCase key: `messageId`.
 */
export async function cancelScheduledById(messageId: string): Promise<void> {
  requireTauri();
  return invoke<void>("cancel_scheduled_by_id", { messageId });
}

/**
 * Ask the hub for one attachment's bytes (Slice 4 download). The phone
 * answers with `attachment_chunk` frames or one `attachment_error` on
 * the `sync-message` event. Rejects with "not connected" when no
 * session is live. CamelCase keys: `attachmentId` / `messageId`.
 */
export async function requestAttachment(
  attachmentId: string,
  messageId: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("request_attachment", { attachmentId, messageId });
}

/**
 * Begin an attachment upload (Slice 4 send path): one file of one
 * media send. The phone answers `attachment_upload_ready` (no chunks
 * before it) or `attachment_upload_error` on the `sync-message` event.
 * Rejects with "not connected" when no session is live. CamelCase
 * keys: `clientMessageId` / `mimeType` / `fileName` / `sizeBytes`.
 */
export async function uploadAttachmentStart(
  clientMessageId: string,
  index: number,
  mimeType: string,
  fileName: string | null,
  sizeBytes: number,
  sha256: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("upload_attachment_start", {
    clientMessageId,
    index,
    mimeType,
    ...(fileName !== null ? { fileName } : {}),
    sizeBytes,
    sha256,
  });
}

/**
 * Send one chunk of an attachment upload (Slice 4 send path): 64 KiB
 * of raw bytes as base64url, at raw byte `offset`. Chunks stream with
 * no per-chunk ack; the phone answers `attachment_upload_done` after
 * the final chunk. Rejects with "not connected" when no session is
 * live. CamelCase keys: `clientMessageId` / `dataBase64url` /
 * `isFinal` (the Rust parameter is `is_final` — `final` is a reserved
 * Rust keyword — but the wire field is still `"final"`).
 */
export async function uploadAttachmentChunk(
  clientMessageId: string,
  index: number,
  offset: number,
  dataBase64url: string,
  final: boolean,
): Promise<void> {
  requireTauri();
  return invoke<void>("upload_attachment_chunk", {
    clientMessageId,
    index,
    offset,
    dataBase64url,
    isFinal: final,
  });
}

/**
 * Ask the hub to mark one conversation read (Slice 3). Rejects with
 * "not connected" when no session is live.
 */
export async function markRead(conversationId: string): Promise<void> {
  requireTauri();
  return invoke<void>("mark_read", { conversationId });
}

/**
 * Round 69, item 3(a) — ask the hub to send one read receipt to a
 * conversation's peer: "everything dated at or before [readUpToMs]
 * has been read" (the phone sends the 0x07 data SMS; it owns the
 * gating — its own toggle, 1:1 only, live E2E session). Fire-and-
 * forget like `markRead`: rejects with "not connected" when no
 * session is live, and the caller retries on the next mark-read.
 */
export async function sendReadReceipt(
  conversationId: string,
  readUpToMs: number,
): Promise<void> {
  requireTauri();
  return invoke<void>("send_read_receipt", {
    conversationId,
    readUpTo: readUpToMs,
  });
}

/**
 * Gap 4b — the group half of `sendReadReceipt`: ask the hub to send
 * one group read receipt to a conversation's members: "everything
 * dated at or before [readUpToMs] has been read" (the phone sends
 * the 0x08 group frame, wave 1; it owns the gating — group
 * Encrypted, its own toggle, ≥2 addresses). Fire-and-forget like
 * `sendReadReceipt`: rejects with "not connected" when no session
 * is live, and the caller retries on the next mark-read.
 */
export async function sendGroupReadReceipt(
  conversationId: string,
  readUpToMs: number,
): Promise<void> {
  requireTauri();
  return invoke<void>("send_group_read_receipt", {
    conversationId,
    readUpTo: readUpToMs,
  });
}

/**
 * Round 70 — ask the hub to send a typing indication to a
 * conversation's peer (`typing: true` starts it, `false` stops
 * it; the phone sends the 0x04/0x05 data SMS and owns the gating
 * — its own toggle, encrypted peer). Fire-and-forget like
 * `sendReadReceipt`: rejects with "not connected" when no session
 * is live, and the caller (the engine's `sendTyping`) swallows
 * that — a lost START/STOP is repaired by the next heartbeat or
 * the idle STOP.
 */
export async function sendTyping(
  conversationId: string,
  typing: boolean,
): Promise<void> {
  requireTauri();
  return invoke<void>("send_typing", {
    conversationId,
    typing,
  });
}

/**
 * Gap 2 — ask the hub to send a presence indication to a
 * conversation's peer (`viewing: true` while this desktop has the
 * thread open, `false` when it leaves; the phone forwards it as
 * the 0x06 presence packet / group variant and owns the gating —
 * its own toggle, encrypted peer). Fire-and-forget like
 * `sendTyping`: rejects with "not connected" when no session is
 * live, and the caller (the engine's `sendPresence`) swallows
 * that — a lost VIEWING is repaired by the next heartbeat, a lost
 * STOP by the next leave, and the peer expires a viewer on its
 * own 45 s clock anyway. `t` is this desktop's send time
 * (informational — the hub re-stamps receipt time).
 */
export async function sendPresence(
  conversationId: string,
  viewing: boolean,
): Promise<void> {
  requireTauri();
  return invoke<void>("send_presence", {
    conversationId,
    viewing,
    t: Date.now(),
  });
}

/**
 * Ask the hub to mark every conversation read (Slice 3). Rejects with
 * "not connected" when no session is live.
 */
export async function markAllRead(): Promise<void> {
  requireTauri();
  return invoke<void>("mark_all_read");
}

/** The pin/archive/mute/block family, sent as the wire type itself. */
export type ConversationFlagAction =
  | "set_pin"
  | "set_archived"
  | "set_muted"
  | "set_blocked";

/**
 * Ask the hub to set one flag on one conversation (Slice 3). Rejects
 * with "not connected" when no session is live.
 */
export async function conversationAction(
  action: ConversationFlagAction,
  conversationId: string,
  value: boolean,
): Promise<void> {
  requireTauri();
  return invoke<void>("conversation_action", {
    action,
    conversationId,
    value,
  });
}

/**
 * Ask the hub to mute or unmute a whole category (the phone is the
 * source of truth for category mutes; the desktop mirrors them). The
 * phone answers with `action_result` and re-sends the full
 * `category_mutes` set on change. Rejects with "not connected" when
 * no session is live.
 */
export async function setCategoryMuted(
  category: MessageCategory,
  muted: boolean,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_category_muted", {
    category,
    muted,
  });
}

/**
 * Ask the hub to set the maps provider (the phone is the source
 * of truth on first sync; after that the newer write wins). The
 * phone answers with `action_result` and re-sends the full
 * `maps_provider` state on change. `updatedAt` is the write
 * marker (epoch millis) — the phone applies the write only when
 * it is strictly newer than its stored marker. Rejects with "not
 * connected" when no session is live.
 */
export async function setMapsProvider(
  provider: MapsProvider,
  updatedAt: number,
): Promise<void> {
  requireTauri();
  // Round 60 — the key is `updatedAt`, NOT `updated_at`: the bridge
  // wants camelCase keys (see `scanForPhones` — the Rust side
  // declares `updated_at`, but a snake_case key fails instantly with
  // "missing required key updatedAt" and the command never runs).
  // This wrapper sent `updated_at`, so every desktop maps-provider
  // pick died in the bridge — the phone never saw it, and the
  // desktop showed the new provider while the phone kept the old
  // one (one-way sync, mobile→desktop only). The engine test
  // couldn't see it: it stubs this module, never the real invoke.
  return invoke<void>("set_maps_provider", {
    provider,
    updatedAt,
  });
}

/**
 * Round 62 — ask the hub to set one conversation's per-chat accent
 * (`color` null clears it back to the default accent). The phone
 * answers with `action_result` and the applied color rides back to
 * every session on the next `conversation_updated`. A gradient pick
 * sends `gradient` (the bare preset id) with `color` null — the
 * two are mutually exclusive on the frame, like the phone's
 * snapshot. Rejects with "not connected" when no session is live.
 * The arg keys are camelCase, like `setChatColor` (`conversationId`,
 * `color`, `gradient` — the bridge wants camelCase keys).
 */
export async function setChatColor(
  conversationId: string,
  color: string | null,
  gradient: string | null,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_chat_color", {
    conversationId,
    color,
    gradient,
  });
}

/**
 * Round 72 — background sync: ask the hub to set one
 * conversation's background (`set_chat_background` frame). `kind`
 * is the frame kind — `image` (with `imageB64`, the downscaled
 * JPEG as standard base64, and the effective `brightness` 0–100),
 * `color` (with `color`, a `#RRGGBB`), or `clear`. The hub
 * applies it and forwards it to the other linked devices; it
 * answers nothing, and the applied background rides back to every
 * session on the hub's `set_chat_background` echo (and to this
 * desktop on the next (re)connect). Fire-and-forget, like
 * `rename_conversation`: no ack to wait for. Rejects with "not
 * connected" when no session is live — the caller keeps the local
 * pick (it stays local-only until re-picked; there is no reconnect
 * re-send, which could clobber a newer phone-side pick). Absent
 * fields are null (the Rust side reads them as `Option`). The arg
 * keys are camelCase, like `setChatColor`.
 */
export async function setChatBackground(
  conversationId: string,
  kind: "image" | "color" | "clear",
  color: string | null,
  imageB64: string | null,
  brightness: number | null,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_chat_background", {
    conversationId,
    kind,
    color,
    imageB64,
    brightness,
  });
}

/**
 * Round 71, group UI — ask the hub to rename a group (any member
 * can rename it; the new name syncs to every Relay user in the
 * group). The wire field is `custom_name` (see SYNC_PROTOCOL.md).
 * Fire-and-forget: the hub answers NOTHING either way — the new
 * name rides back to every session on the next
 * `conversation_updated` (the hub normalizes it to 40 chars and
 * broadcasts the 0x0B packet to the group's Relay members itself).
 * Rejects with "not connected" when no session is live. The arg
 * key is `conversationId` (camelCase, like `setChatColor`).
 */
export async function renameConversation(
  conversationId: string,
  name: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("rename_conversation", {
    conversationId,
    name,
  });
}

/**
 * Round 42 — ask the hub to mark a 1:1 peer's safety number verified
 * or clear the verification (the phone owns the keys; the desktop
 * only records the user's manual check). The phone answers with
 * `action_result` (the address echoed) and re-sends the full
 * `e2e_safety_numbers` set on change. Rejects with "not connected"
 * when no session is live.
 */
export async function setE2eVerified(
  address: string,
  verified: boolean,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_e2e_verified", {
    address,
    verified,
  });
}

/**
 * GAP 12-desktop — ask the hub to flip one Encryption-settings
 * toggle. The phone answers with `action_result` (the setting
 * echoed) and re-sends the full `encryption_settings` set on
 * change. `setting` is one of the four snapshot field names
 * (`auto_discover_relay_contacts`, `typing_indicators`,
 * `presence_indicators`, `read_receipts`). Rejects with "not
 * connected" when no session is live.
 */
export async function setEncryptionSetting(
  setting: EncryptionSettingKey,
  value: boolean,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_encryption_setting", {
    setting,
    value,
  });
}

/**
 * Round 73 follow-up — ask the hub to change one Display-settings
 * value. The phone answers with `action_result` (the setting
 * echoed) and re-sends the full `display_settings` set on change.
 * `setting` is one of the three snapshot field names
 * (`show_avatars`, `show_categories`, `preview_lines`); `value` is
 * the new state — a boolean for the two toggles, `1 | 2` for
 * `preview_lines`. Rejects with "not connected" when no session is
 * live.
 */
export async function setDisplaySetting(
  setting: DisplaySettingKey,
  value: boolean | 1 | 2,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_display_setting", {
    setting,
    value,
  });
}

/**
 * Round 74 — ask the hub to change the phone's OWN profile.
 * The phone answers with `action_result` and re-sends the full
 * `own_profile` frame on change. `displayName` is the new name
 * (≤ 50 chars, null clears it); `avatarBase64` is the 96 px
 * thumbnail as standard base64 (JPEG, ≤ 8 KB), or null to leave
 * the avatar unchanged — there is no "clear avatar" in this
 * frame (the phone's Settings clears it today). Rejects with
 * "not connected" when no session is live.
 */
export async function setProfile(
  displayName: string | null,
  avatarBase64: string | null,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_profile", {
    display_name: displayName,
    avatar_base64: avatarBase64,
  });
}

/**
 * Round 42 — ask the hub to re-probe a 1:1 peer for Relay E2E
 * (the desktop can't send SMS — the probe is the phone's job). The
 * phone answers with `action_result` (the address echoed); a
 * successful probe re-sends the full `e2e_safety_numbers` set and
 * may add an `e2e_notices` entry. Rejects with "not connected" when
 * no session is live.
 *
 * The `method` (the box's popup choice) rides the frame as-is: an
 * older phone build ignores the field and runs a standard probe.
 */
export async function retryE2eProbe(
  address: string,
  method: E2eProbeMethod = "standard",
): Promise<void> {
  requireTauri();
  return invoke<void>("retry_e2e_probe", {
    address,
    method,
  });
}

/**
 * Ask the hub to react to a message (Slice 3, second tier). `emoji:
 * null` removes the reaction — null is sent explicitly, so the phone
 * can tell "remove" from "no emoji given". Rejects with "not
 * connected" when no session is live.
 */
export async function setReaction(
  conversationId: string,
  messageId: string,
  emoji: string | null,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_reaction", {
    conversationId,
    messageId,
    emoji,
  });
}

/**
 * Ask the hub to edit one of the user's own encrypted text
 * messages. The hub validates (own + encrypted + an
 * `e2e_message_id`) and answers with `message_updated` (the new
 * body / `edited_at` / `edit_revision`) or an `action_result`
 * refusal (`action: "edit_message"`). Rejects with "not connected"
 * when no session is live.
 */
export async function editMessage(
  messageId: string,
  body: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("edit_message", { messageId, body });
}

/**
 * Ask the hub to delete one message: `scope: "me"` removes it from
 * the user's own devices, `scope: "everyone"` also deletes it for
 * the peer (own encrypted text only — the hub validates). The hub
 * answers with `message_deleted` or an `action_result` refusal
 * (`action: "delete_message"`). Rejects with "not connected" when
 * no session is live.
 */
export async function deleteMessage(
  messageId: string,
  scope: "me" | "everyone",
): Promise<void> {
  requireTauri();
  return invoke<void>("delete_message", { messageId, scope });
}

/**
 * Ask the hub to create a conversation with the given addresses (the
 * New Group flow). `addresses` is a non-empty array of normalized
 * numbers, exactly as stored in the contact directory; `customName`
 * is the optional group name — omitted (not blank) when the group is
 * unnamed, so the phone shows member names. There is no client
 * message id: the phone answers with `conversation_created` carrying
 * the full CONVERSATION payload (the existing conversation, when a
 * group with the same members already exists), or refuses with an
 * `action_result` for `create_conversation`. Rejects with "not
 * connected" when no session is live — the caller refuses then,
 * instead of queueing. CamelCase key: `customName`.
 */
export async function createConversation(
  addresses: string[],
  customName?: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("create_conversation", {
    addresses,
    ...(customName !== undefined ? { customName } : {}),
  });
}

// ---------------------------------------------------------------------------
// Round 36: notes (phase 2) — the client→server note frames. Same
// offline rule as sends (refuse, don't queue) and the same camelCase
// JS keys → snake_case wire keys as `send_message`.
// ---------------------------------------------------------------------------

/**
 * Ask the hub to create a note. `clientNoteId` is this desktop's
 * UUID v4 dedup key — a retry reuses the same key, and the hub
 * dedups on it (idempotent retry, like `send_message`). The phone
 * answers with `note_created` (the full note) or an `action_result`
 * refusal (`action: "create_note"`). Rejects with "not connected"
 * when no session is live. CamelCase key: `clientNoteId`.
 */
export async function createNote(
  clientNoteId: string,
  title: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("create_note", { clientNoteId, title });
}

/**
 * Ask the hub to save an entry in a note. `clientMessageId` is this
 * desktop's UUID v4 key for the save — a retry reuses the same key,
 * and the phone's dedup makes the retry safe instead of
 * double-saving. `attachments` reuses the media-send wire shape (an
 * upload must already be on the phone); a text save omits it
 * entirely. Round 71, item 18 — a reply carries the quoted entry's
 * id (`replyToMessageId`, omitted when this is not a reply); the
 * phone stores it and sends it back on `note_messages_batch` /
 * `note_message_new`. The phone answers with `note_message_saved`
 * (`client_message_id` + `message_id` + `note_id`) or
 * `note_message_failed` (`code` + `message`, `unknown_note` when the
 * note is gone). Rejects with "not connected" when no session is
 * live. CamelCase keys: `clientMessageId` / `noteId` / `attachments`
 * / `replyToMessageId`.
 */
export async function saveNoteMessage(
  clientMessageId: string,
  noteId: string,
  body: string,
  attachments?: SendAttachmentWire[],
  replyToMessageId?: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("save_note_message", {
    clientMessageId,
    noteId,
    body,
    ...(attachments !== undefined ? { attachments } : {}),
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
  });
}

/**
 * Ask the hub to edit a note entry's text (phase 2 — note messages
 * are editable). Mirrors `save_note_message`: the phone answers
 * with `note_message_updated` (the full updated message) or an
 * `action_result` refusal (`action: "edit_note_message"`). Rejects
 * with "not connected" when no session is live. CamelCase keys:
 * `noteId` / `messageId`.
 */
export async function editNoteMessage(
  noteId: string,
  messageId: string,
  body: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("edit_note_message", { noteId, messageId, body });
}

/**
 * Ask the hub to rename a note. The phone answers with
 * `action_result` (`action: "rename_note"`) and the live
 * `note_updated` push confirms it. Rejects with "not connected"
 * when no session is live. CamelCase key: `noteId`.
 */
export async function renameNote(noteId: string, title: string): Promise<void> {
  requireTauri();
  return invoke<void>("rename_note", { noteId, title });
}

/**
 * Ask the hub to delete a note (with all its entries). The phone
 * answers with `action_result` (`action: "delete_note"`) and the
 * live `note_deleted` push confirms it. Rejects with "not
 * connected" when no session is live. CamelCase key: `noteId`.
 */
export async function deleteNote(noteId: string): Promise<void> {
  requireTauri();
  return invoke<void>("delete_note", { noteId });
}

/**
 * Ask the hub to delete one entry from a note. The phone answers
 * with `action_result` (`action: "delete_note_message"`) and the
 * live `note_message_deleted` push confirms it. Rejects with "not
 * connected" when no session is live. CamelCase keys: `noteId` /
 * `messageId`.
 */
export async function deleteNoteMessage(
  noteId: string,
  messageId: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("delete_note_message", { noteId, messageId });
}

/** The note pin/archive family, sent as the wire type itself. */
export type NoteFlagAction = "set_note_pin" | "set_note_archived";

/**
 * Ask the hub to set one flag on one note. The phone answers with
 * `action_result` and the live `note_updated` push confirms it.
 * Rejects with "not connected" when no session is live.
 */
export async function noteAction(
  action: NoteFlagAction,
  noteId: string,
  value: boolean,
): Promise<void> {
  requireTauri();
  return invoke<void>("note_action", { action, noteId, value });
}

/**
 * Ask the hub for one page of one note: entries with id strictly
 * below `beforeId` (`"0"` = newest), newest first, at most `limit`
 * rows. The hub answers with one `note_messages_batch` on the
 * `sync-message` event. Rejects with "not connected" when no
 * session is live. CamelCase keys: `noteId` / `beforeId`.
 */
export async function requestNoteMessages(
  noteId: string,
  beforeId: string,
  limit = 200,
): Promise<void> {
  requireTauri();
  return invoke<void>("note_messages_request", {
    noteId,
    beforeId,
    limit,
  });
}

/**
 * Ask the hub to set one contact's photo (round 3, item 9): the
 * desktop picked a photo for a contact (the detail pane's camera
 * badge) and sends the prepared 512 px JPEG to the phone, which
 * writes it to the contact's PHOTO row. `address` is the normalized
 * number, exactly as it appears in the CONTACT payload; `photoBase64url`
 * is the JPEG bytes as base64url (the protocol's byte alphabet, like
 * the chunk frames). The phone answers with `action_result`
 * (`action: "set_contact_photo"`, `address` echoed, `ok` + `code` /
 * `message` on refusal — no contact for the number, or the phone
 * lacks the contacts-write permission). The desktop applies the photo
 * locally first, so a refusal keeps the local choice and only shows
 * the reason. Rejects with "not connected" when no session is live.
 * CamelCase key: `photoBase64url`.
 */
export async function setContactPhoto(
  address: string,
  photoBase64url: string,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_contact_photo", { address, photoBase64url });
}

/**
 * Ask the hub to pin a message in its thread, or unpin it (Slice 3,
 * second tier). `messageId: null` unpins — null is sent explicitly, so
 * the phone can tell "unpin" from "no message given". Rejects with
 * "not connected" when no session is live.
 */
export async function setPinnedMessage(
  conversationId: string,
  messageId: string | null,
): Promise<void> {
  requireTauri();
  return invoke<void>("set_pinned_message", {
    conversationId,
    messageId,
  });
}

// ---------------------------------------------------------------------------
// Live audio calling: the sync-channel dial request + the Bluetooth HFP
// commands (the Rust side owns the HFP session; these wrappers are the
// typed JS surface over it — same contract as the rest of this file).
// ---------------------------------------------------------------------------

/**
 * Ask the hub to dial a number (the live-calling dial path): the
 * phone places the call itself and answers with `dial_result`
 * (ok / refused) plus `call_state` frames as the call connects or
 * ends. Rejects with "not connected" when no session is live — the
 * caller falls back to the HFP dial then (see `SyncEngine.dialCall`).
 */
export async function dialRequest(number: string): Promise<void> {
  requireTauri();
  return invoke<void>("dial_request", { number });
}

/**
 * Ask the hub to end the current call (the live-calling hangup
 * path): the phone ends it itself (`TelecomManager.endCall`) and
 * answers with `end_call_result` (ok / refused — see
 * `onEndCallResult` in `src/lib/sync.ts`). The caller awaits the
 * answer (see `requestEndCallViaSync` in `src/lib/calls.ts`), so
 * a refusal keeps the popup up for a retry. Rejects with "not
 * connected" when no session is live.
 */
export async function endCallRequest(): Promise<void> {
  requireTauri();
  return invoke<void>("end_call_request");
}

/** The HFP session state, as `hfp_status` reports it. `available` is
 * whether this machine has Bluetooth HFP at all; `connected` is
 * whether the HFP session to the phone is up right now; `aec` is
 * whether echo cancellation is engaged for the current call
 * (PipeWire echo-cancel, loaded per call — false between calls
 * and when the setup failed). */
export interface HfpStatus {
  available: boolean;
  connected: boolean;
  aec: boolean;
}

/**
 * Read the HFP session state. Rejects when the HFP backend is absent
 * or broken — the caller treats that as disconnected, never a crash.
 */
export async function hfpStatus(): Promise<HfpStatus> {
  requireTauri();
  return invoke<HfpStatus>("hfp_status");
}

/** Answer the ringing call over HFP (AT+ATA). Rejects when there is
 * no HFP session or the phone refuses. */
export async function hfpAnswer(): Promise<void> {
  requireTauri();
  return invoke<void>("hfp_answer");
}

/** End the current call over HFP (AT+CHUP) — hangup and decline
 * alike. Rejects when there is no HFP session. */
export async function hfpHangup(): Promise<void> {
  requireTauri();
  return invoke<void>("hfp_hangup");
}

/**
 * Dial a number over HFP (ATD) — the FALLBACK dial path, used only
 * when the Wi-Fi `dial_request` failed (not connected to the hub)
 * and HFP is up. Rejects when there is no HFP session.
 */
export async function hfpDial(number: string): Promise<void> {
  requireTauri();
  return invoke<void>("hfp_dial", { number });
}

/** Mute / unmute the call microphone over HFP. */
export async function hfpSetMuted(muted: boolean): Promise<void> {
  requireTauri();
  return invoke<void>("hfp_set_muted", { muted });
}

/** Mute / unmute the call speaker over HFP. */
export async function hfpSetSpeakerMuted(muted: boolean): Promise<void> {
  requireTauri();
  return invoke<void>("hfp_set_speaker_muted", { muted });
}

/**
 * Route call audio to the chosen devices: the mic/speaker ids from
 * the call-device selection (`null` = the system default on that
 * side — the selection stores "" for it, and the Rust side takes
 * null). Called whenever the selection changes and when a call
 * becomes active.
 */
export async function hfpSetAudioDevices(
  micId: string | null,
  speakerId: string | null,
): Promise<void> {
  requireTauri();
  return invoke<void>("hfp_set_audio_devices", { micId, speakerId });
}

/** The HFP-side call state, as the `hfp-call-state` event reports
 * it. `ringing` has no number attached — the Wi-Fi `incoming_call`
 * frame is what shows the popup. */
export interface HfpCallStateEvent {
  state: "ringing" | "active" | "ended";
}

/**
 * Subscribe to the `hfp-call-state` event the backend emits when the
 * HFP-side call state changes. Active = the call connected; ended =
 * the call ended (from either side). Returns the unlisten function.
 */
export async function onHfpCallState(
  handler: (event: HfpCallStateEvent) => void,
): Promise<UnlistenFn> {
  requireTauri();
  return listen<HfpCallStateEvent>("hfp-call-state", (event) =>
    handler(event.payload),
  );
}

/**
 * Subscribe to the `hfp-status-changed` event the backend emits when
 * the HFP session comes up or goes down. Returns the unlisten
 * function.
 */
export async function onHfpStatusChanged(
  handler: (status: HfpStatus) => void,
): Promise<UnlistenFn> {
  requireTauri();
  return listen<HfpStatus>("hfp-status-changed", (event) =>
    handler(event.payload),
  );
}

/**
 * Subscribe to the "sync-message" event the backend emits for every
 * inbound sync frame (`sync_started`, `conversations`, `messages_batch`,
 * `message_new`, ...). The payload is the raw wire JSON, verbatim —
 * the sync engine in `sync.ts` parses it. Returns the unlisten function.
 */
export async function onSyncMessage(
  handler: (payload: unknown) => void,
): Promise<UnlistenFn> {
  requireTauri();
  return listen<unknown>("sync-message", (event) => handler(event.payload));
}

/**
 * Subscribe to the "connection-state" event the backend emits on every
 * state change. Returns the unlisten function.
 */
export async function onConnectionState(
  handler: (status: ConnectionStatus) => void,
): Promise<UnlistenFn> {
  requireTauri();
  return listen<ConnectionStatus>("connection-state", (event) =>
    handler(event.payload),
  );
}

/** True when a failed status means the phone has never paired this device. */
export function isUnknownDevice(status: ConnectionStatus): boolean {
  return /unknown[_\s-]?device/i.test(status.error ?? "");
}

/** Short, readable form of a device id for display ("a1b2c3d4…"). */
export function shortDeviceId(deviceId: string): string {
  return deviceId.length > 8 ? `${deviceId.slice(0, 8)}…` : deviceId;
}
