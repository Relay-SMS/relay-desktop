/**
 * The sync engine: the TypeScript state machine that owns conversation +
 * message sync with the hub phone (Slice 2) and sending + write-back
 * (Slice 3). Rust is only a pipe — it forwards raw `sync-message`
 * frames here, and this module parses them, stores batches in
 * `relay.db`, tracks cursors, fills gaps, and pushes live updates into
 * React state via callbacks.
 *
 * Wire contract: ARCHITECTURE.md ("Sync — Slice 2", "Slice 3 — send
 * from the desktop + write-back"). All ids on the wire are decimal
 * strings of the phone's ids; they are compared with BigInt (phone ids
 * are 64-bit and can exceed JS number precision).
 *
 * Cursor rule (§7): the global cursor advances only AFTER a batch is
 * durably stored, and it is always the max id actually stored — never
 * the server's cursor from `sync_complete` (a live message could still
 * be in flight past it). The one exception is `new_only` mode, where
 * there are no batches: the `sync_started` cursor IS the "now" baseline.
 *
 * Send rule (Slice 3): optimistic rows live in React state only, never
 * in `relay.db` — the pending outbox is in-memory, keyed by the
 * desktop's UUID v4 client message id, and the phone is the source of
 * truth, so a restart loses the pending row and the next sync shows
 * what actually sent.
 */
import {
  deleteConversation,
  getMessageById,
  getSyncState,
  listAllMessages,
  listConversations,
  markConversationRead,
  markConversationsComplete,
  pruneConversations,
  saveSyncState,
  setConversationFrontier,
  updateMessageFields,
  upsertConversations,
  upsertMessages,
  wipeCache,
  type MessageFieldPatch,
} from "./db";
import {
  conversationAction,
  markAllRead as invokeMarkAllRead,
  markRead as invokeMarkRead,
  onSyncMessage,
  requestMessages,
  sendMessage,
  setPinnedMessage as invokeSetPinnedMessage,
  setReaction as invokeSetReaction,
  startSync,
  type ConnectionStatus,
  type ConversationFlagAction,
} from "./link";
import type {
  ActionRevertInfo,
  Conversation,
  Message,
  MessageStatus,
  SendFailureInfo,
  SyncAttachment,
  SyncMode,
  SyncState,
  WriteBackAction,
} from "./types";

export type SyncPhase = "idle" | "prompting" | "syncing" | "live" | "error";

export interface SyncProgress {
  imported: number;
  total: number;
}

export interface SyncErrorInfo {
  code: string;
  message: string;
}

export interface SyncUiState {
  phase: SyncPhase;
  progress: SyncProgress | null;
  error: SyncErrorInfo | null;
  hubId: string | null;
  /**
   * Whether the hub phone app is the phone's default SMS app.
   * `null` = unknown (not connected yet, or no sync has reported it)
   * — the warning banner only shows on a definite `false`.
   */
  isDefaultSms: boolean | null;
}

/** What the engine reports back to the app (App wires these to setState). */
export interface SyncEngineCallbacks {
  /** Phase / progress / error for the dialog + mode prompt. */
  onSyncUi: (state: SyncUiState) => void;
  /** The full conversation list, freshly read from the cache. */
  onConversations: (conversations: Conversation[]) => void;
  /** All cached threads, freshly read from the cache. */
  onMessages: (messagesById: Record<string, Message[]>) => void;
  /** One conversation row arrived (live push). */
  onConversationUpsert: (conversation: Conversation) => void;
  /** One conversation disappeared on the phone. */
  onConversationDeleted: (id: string) => void;
  /** One live message arrived. */
  onMessageNew: (message: Message) => void;
  /** One message's state changed (status / reaction / read / starred). */
  onMessageUpdated: (
    conversationId: string,
    messageId: string,
    patch: Partial<Pick<Message, "status" | "reaction" | "read" | "starred">>,
  ) => void;
  /** The phone marked a whole conversation read (`unread: 0`). */
  onConversationRead: (conversationId: string) => void;
  // ---- Slice 3: send + write-back ----
  /** A send just started: the optimistic row, to append to the thread. */
  onOptimisticMessage: (message: Message) => void;
  /**
   * The optimistic row with `localId` is now the real message (ack or
   * live push won the race): replace the row. A no-op when the row is
   * already gone (a `sync_complete` refresh dropped it first).
   */
  onSendReconciled: (localId: string, message: Message) => void;
  /** A send failed — mark the row failed (or drop it, see the code). */
  onSendFailed: (failure: SendFailureInfo) => void;
  /** The phone did not apply an action — revert the optimistic change. */
  onActionReverted: (info: ActionRevertInfo) => void;
}

// ---------------------------------------------------------------------------
// Wire parsing (defensive: a malformed row is skipped, never fatal)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asBool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/** Compare decimal-string ids numerically (BigInt: phone ids are 64-bit). */
function compareIds(a: string, b: string): number {
  try {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  } catch {
    return a < b ? -1 : a > b ? 1 : 0;
  }
}

function maxId(a: string, b: string): string {
  return compareIds(a, b) >= 0 ? a : b;
}

/**
 * UUID v4 for client message ids (§3): `crypto.randomUUID` when the
 * webview offers it, else a `getRandomValues` fallback (same version +
 * variant bits). No dependency — a UUID is 16 random bytes.
 */
function uuidV4(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}` +
    `-${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

const WRITE_BACK_ACTIONS: ReadonlySet<string> = new Set([
  "mark_read",
  "mark_all_read",
  "set_pin",
  "set_archived",
  "set_muted",
  "set_reaction",
  "set_pinned_message",
]);

function isWriteBackAction(value: string): value is WriteBackAction {
  return WRITE_BACK_ACTIONS.has(value);
}

/** Wire status → desktop status (§3.3). */
const STATUS_MAP: Record<string, MessageStatus> = {
  pending: "sending",
  sent: "sent",
  delivered: "delivered",
  received: "sent",
  failed: "failed",
  scheduled: "sent",
};

function mapStatus(wire: string, incoming: boolean, read: boolean): MessageStatus {
  const status = STATUS_MAP[wire] ?? "sent";
  // An incoming message the phone already marked read shows as read,
  // like the messages the app rendered before sync.
  return incoming && read && status === "sent" ? "read" : status;
}

function mapWireAttachment(
  value: Record<string, unknown>,
  messageId: string,
): SyncAttachment | null {
  const id = asString(value.id, "");
  if (id === "") return null;
  return {
    id,
    messageId,
    mimeType: asString(value.mime_type, "application/octet-stream"),
    fileName: asStringOrNull(value.file_name),
    sizeBytes: asNumber(value.size_bytes, 0),
    width: asNumberOrNull(value.width),
    height: asNumberOrNull(value.height),
    durationMs: asNumberOrNull(value.duration_ms),
    // Metadata only in Slice 2 — no bytes yet.
    localPath: null,
  };
}

function mapWireConversation(value: Record<string, unknown>): Conversation | null {
  const id = asString(value.id, "");
  if (id === "") return null;
  const addresses = asStringArray(value.addresses);
  const displayName = asStringOrNull(value.display_name);
  const customName = asStringOrNull(value.custom_name);
  const isGroup = addresses.length > 1;
  const title =
    asString(value.title, "") ||
    customName ||
    displayName ||
    addresses.join(", ") ||
    "Unknown";
  return {
    id,
    title,
    isGroup,
    participants: addresses,
    ...(isGroup || addresses.length !== 1
      ? {}
      : { phoneNumber: addresses[0] }),
    lastMessage: asString(value.last_message_preview, ""),
    lastMessageAt: asNumber(value.last_message_at, 0),
    unread: asNumber(value.unread, 0),
    threadId: asNumberOrNull(value.thread_id),
    addresses,
    displayName,
    customName,
    pinned: asBool(value.pinned),
    archived: asBool(value.archived),
    muted: asBool(value.muted),
    blocked: asBool(value.blocked),
    messageCount: asNumber(value.message_count, 0),
    pinnedMessageId: asStringOrNull(value.pinned_message_id),
    pinnedMessageAt: asNumberOrNull(value.pinned_message_at),
  };
}

function mapWireMessage(
  value: Record<string, unknown>,
  isGroup: boolean,
): Message | null {
  const id = asString(value.id, "");
  const conversationId = asString(value.conversation_id, "");
  if (id === "" || conversationId === "") return null;
  const incoming = asString(value.direction, "incoming") !== "outgoing";
  const address = asString(value.address, "");
  const read = asBool(value.read);
  const attachmentsRaw = Array.isArray(value.attachments)
    ? value.attachments
    : [];
  const syncAttachments = attachmentsRaw
    .filter(isRecord)
    .map((a) => mapWireAttachment(a, id))
    .filter((a): a is SyncAttachment => a !== null);
  return {
    id,
    conversationId,
    body: asString(value.body, ""),
    isOutgoing: !incoming,
    timestamp: asNumber(value.date, 0),
    status: mapStatus(asString(value.status, "received"), incoming, read),
    // Group senders show raw until contact sync lands; 1:1 senders get
    // no name line (the thread header already says who it is).
    ...(incoming && isGroup && address !== ""
      ? { senderName: address }
      : {}),
    address,
    type: asString(value.type, "sms") === "mms" ? "mms" : "sms",
    ...(asNumberOrNull(value.date_sent) !== null
      ? { dateSent: asNumber(value.date_sent, 0) }
      : {}),
    read,
    starred: asBool(value.starred),
    errorCode: asNumberOrNull(value.error_code),
    replyToMessageId: asStringOrNull(value.reply_to_message_id),
    // Slice 3 §2.3: present only on messages this desktop sent — the
    // key that reconciles a live push with its optimistic row.
    ...(asString(value.client_message_id, "") !== ""
      ? { clientMessageId: asString(value.client_message_id, "") }
      : {}),
    ...(asString(value.reaction, "") !== ""
      ? { reaction: asString(value.reaction, "") }
      : {}),
    ...(syncAttachments.length > 0 ? { syncAttachments } : {}),
  };
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

const GAP_FILL_LIMIT = 200;

export class SyncEngine {
  private readonly callbacks: SyncEngineCallbacks;
  private unlisten: (() => void) | null = null;
  private initPromise: Promise<boolean> | null = null;
  /** Serializes frame handling: frames process in arrival order. */
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  private hubId: string | null = null;
  private syncState: SyncState | null = null;
  private phase: SyncPhase = "idle";
  private progress: SyncProgress | null = null;
  private error: SyncErrorInfo | null = null;
  /** Whether the hub app is the phone's default SMS app (`null` = unknown). */
  private isDefaultSms: boolean | null = null;

  // Current sync run.
  private runMode: SyncMode = "full";
  /**
   * True when this run resumed with a stored cursor (reconnect /
   * retry): the phone streams only the delta, so a stream batch's
   * `has_more: false` does NOT mean the conversation's history is
   * complete — the gap-fill walk after `sync_complete` is what
   * completes it. A fresh full sync (cursor "0") streams whole
   * threads, so `has_more: false` does complete the walk.
   */
  private runIsDelta = false;
  private imported = 0;
  private total = 0;
  private maxStoredId = "0";
  /** Conversation ids seen in this run's snapshot (prune set). */
  private snapshotIds = new Set<string>();
  private isGroupById = new Map<string, boolean>();

  // Gap-fill (runs after sync_complete, silent background work).
  private gapFillQueue: string[] = [];
  private gapFillActive = false;

  // Slice 3 — pending outbox (in-memory only, never in relay.db).
  /**
   * Sends awaiting their ack, by client key. The value is the
   * optimistic row itself: it already carries the local id, the
   * conversation, the body as typed (a retry re-sends it verbatim),
   * the reply target, and the quote snapshot for the ack-path
   * reconcile. A failed send KEEPS its entry — the retry reuses the
   * same key, and the phone's dedup re-dispatches instead of
   * double-sending.
   */
  private pendingSends = new Map<string, Message>();
  /**
   * Sends already reconciled, by real message id: the key + the
   * original (unsigned) body, so a message that fails at the radio
   * after its ack can still be retried with the same key. The entry
   * keeps the optimistic body, not the reconciled one — the live push
   * carries the phone's signed body, and re-sending that would double
   * the signature if the key were ever unknown to the phone.
   */
  private reconciledSends = new Map<
    string,
    {
      key: string;
      conversationId: string;
      body: string;
      replyToMessageId?: string;
    }
  >();
  /** Mark-read coalescing: one in flight per conversation. */
  private markReadInFlight = new Set<string>();
  private markAllReadInFlight = false;

  constructor(callbacks: SyncEngineCallbacks) {
    this.callbacks = callbacks;
  }

  /**
   * Subscribe to the backend's `sync-message` event. Returns false
   * outside the desktop app (no Tauri bridge) — the engine then stays
   * idle and the app falls back to its preview data.
   */
  async init(): Promise<boolean> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          this.unlisten = await onSyncMessage((payload) =>
            this.enqueue(payload),
          );
          return true;
        } catch {
          return false;
        }
      })();
    }
    return this.initPromise;
  }

  dispose(): void {
    this.disposed = true;
    this.unlisten?.();
    this.unlisten = null;
  }

  /** Load the cached conversations + threads (launch load, Tauri only). */
  async loadCache(): Promise<void> {
    const conversations = await listConversations();
    this.isGroupById = new Map(
      conversations.map((c) => [c.id, c.isGroup]),
    );
    this.callbacks.onConversations(conversations);
    this.callbacks.onMessages(await listAllMessages());
  }

  /**
   * React to a connection change. On connect: no stored state for this
   * hub → prompt for the sync mode; stored state → auto-start a delta
   * sync with the stored cursor. On disconnect mid-sync → back to idle;
   * the reconnect re-runs this and resumes from the stored frontiers.
   */
  async handleConnection(status: ConnectionStatus): Promise<void> {
    if (this.disposed) return;
    if (!(await this.ready())) return;
    if (status.state !== "connected" || !status.hub_id) {
      const wasSyncing = this.phase === "syncing";
      // Disconnected: the phone's status is unknown again, so the
      // banner hides until the next sync reports it.
      const hadStatus = this.isDefaultSms !== null;
      this.isDefaultSms = null;
      // Acks die with the socket: in-flight mark-reads may be retried,
      // and pending sends fail now so the user can retry them (same
      // key — the phone's dedup makes the retry safe even if the
      // message went out before the drop).
      this.markReadInFlight.clear();
      this.markAllReadInFlight = false;
      this.failPendingSends();
      if (wasSyncing) this.setUi("idle", null, null);
      else if (hadStatus) this.setUi(this.phase, this.progress, this.error);
      return;
    }
    const hubId = status.hub_id;
    if (hubId !== this.hubId) {
      this.hubId = hubId;
      // A different hub: its default-SMS status is unknown until its
      // first sync reports it.
      this.isDefaultSms = null;
      this.resetRun();
      this.syncState = await getSyncState(hubId).catch(() => null);
      if (!this.syncState) {
        this.setUi("prompting", null, null);
        return;
      }
      await this.startSyncRequest(
        this.syncState.mode,
        this.syncState.globalLastMessageId,
      );
      return;
    }
    // Same hub, reconnected after a drop or an error: resume the delta.
    if (
      (this.phase === "idle" || this.phase === "error") &&
      this.syncState
    ) {
      await this.startSyncRequest(
        this.syncState.mode,
        this.syncState.globalLastMessageId,
      );
    }
  }

  /** The user picked a sync mode in the first-connect prompt. */
  async chooseMode(mode: SyncMode): Promise<void> {
    if (!this.hubId || this.phase !== "prompting") return;
    this.syncState = {
      hubId: this.hubId,
      mode,
      globalLastMessageId: "0",
      initialSyncDone: false,
      lastSyncAt: null,
    };
    await saveSyncState(this.syncState);
    await this.startSyncRequest(mode, "0");
  }

  /** Re-issue the sync request after an error (the dialog's Retry). */
  async retry(): Promise<void> {
    if (!this.syncState || this.phase !== "error") return;
    await this.startSyncRequest(
      this.syncState.mode,
      this.syncState.globalLastMessageId,
    );
  }

  /**
   * "Re-sync messages": wipe the cache, forget the sync state, and
   * re-prompt for the mode. The phone is the source of truth, so the
   * wipe is safe — the next sync rebuilds everything.
   */
  async resync(): Promise<void> {
    if (!this.hubId) return;
    this.resetRun();
    await wipeCache(this.hubId);
    this.syncState = null;
    this.isGroupById = new Map();
    this.isDefaultSms = null;
    // The wipe drops the optimistic rows from React state too, so
    // their pending entries (and any retry) go with them.
    this.pendingSends.clear();
    this.reconciledSends.clear();
    this.markReadInFlight.clear();
    this.markAllReadInFlight = false;
    this.callbacks.onConversations([]);
    this.callbacks.onMessages({});
    this.setUi("prompting", null, null);
  }

  // -------------------------------------------------------------------------
  // Slice 3: send + write-back
  // -------------------------------------------------------------------------

  /**
   * Send a text message: build the optimistic row (id `local-<key>`,
   * status `sending`, body as typed — the phone appends the signature,
   * never the desktop), hand it to React, record the pending entry,
   * and invoke `send_message`. A blank body (after trim) is refused
   * here and never sent. If the invoke itself fails (session dropped
   * between the check and the send), the row fails immediately — the
   * user retries explicitly, with the same key.
   */
  async send(
    conversationId: string,
    body: string,
    replyToMessageId?: string,
    replyTo?: Message["replyTo"],
  ): Promise<void> {
    const trimmed = body.trim();
    if (trimmed === "") return;
    const key = uuidV4();
    const optimistic: Message = {
      id: `local-${key}`,
      conversationId,
      body: trimmed,
      isOutgoing: true,
      timestamp: Date.now(),
      status: "sending",
      clientMessageId: key,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
    };
    this.pendingSends.set(key, optimistic);
    this.callbacks.onOptimisticMessage(optimistic);
    try {
      await sendMessage(conversationId, trimmed, key, replyToMessageId);
    } catch (err) {
      this.callbacks.onSendFailed({
        messageId: optimistic.id,
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Retry a failed send with the SAME key — the phone's dedup
   * re-dispatches the existing row instead of creating a new one (§3).
   * Works for an optimistic row (still pending) and for a reconciled
   * row (acked, then failed at the radio). Returns false when this
   * session has no key for the message (a phone-sent failure, or a
   * send from before the last restart) — there is nothing safe to
   * retry with. The caller flips the row back to `sending`
   * optimistically; a failed invoke re-marks it failed via
   * `onSendFailed`.
   */
  async retrySend(messageId: string): Promise<boolean> {
    for (const [key, optimistic] of this.pendingSends) {
      if (optimistic.id === messageId) {
        return this.reinvoke(
          key,
          messageId,
          optimistic.conversationId,
          optimistic.body,
          optimistic.replyToMessageId ?? undefined,
        );
      }
    }
    const reconciled = this.reconciledSends.get(messageId);
    if (reconciled) {
      return this.reinvoke(
        reconciled.key,
        messageId,
        reconciled.conversationId,
        reconciled.body,
        reconciled.replyToMessageId,
      );
    }
    return false;
  }

  private async reinvoke(
    key: string,
    messageId: string,
    conversationId: string,
    body: string,
    replyToMessageId?: string,
  ): Promise<boolean> {
    try {
      await sendMessage(conversationId, body, key, replyToMessageId);
      return true;
    } catch (err) {
      this.callbacks.onSendFailed({
        messageId,
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
      return false;
    }
  }

  /**
   * Mark one conversation read on the phone. Coalesced to one in
   * flight per conversation (the phone's markRead is idempotent, so
   * duplicates would be harmless anyway). An invoke failure just
   * clears the flag — the local state stays optimistic and the next
   * sync (or the app's reconnect re-mark of the open thread) corrects
   * it; there is no revert, because the user IS reading the thread.
   */
  async markRead(conversationId: string): Promise<void> {
    if (this.markReadInFlight.has(conversationId)) return;
    this.markReadInFlight.add(conversationId);
    try {
      await invokeMarkRead(conversationId);
    } catch {
      this.markReadInFlight.delete(conversationId);
    }
  }

  /** Mark every conversation read on the phone (same no-revert rule). */
  async markAllRead(): Promise<void> {
    if (this.markAllReadInFlight) return;
    this.markAllReadInFlight = true;
    try {
      await invokeMarkAllRead();
    } catch {
      this.markAllReadInFlight = false;
    }
  }

  /**
   * Set one flag (pin / archive / mute) on the phone. The caller
   * toggles optimistically first; if the frame never leaves (no
   * session), the revert fires at once — the phone never saw it, so
   * no ack is coming to revert it.
   */
  async setFlag(
    action: ConversationFlagAction,
    conversationId: string,
    value: boolean,
  ): Promise<void> {
    try {
      await conversationAction(action, conversationId, value);
    } catch (err) {
      this.callbacks.onActionReverted({
        action,
        conversationId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * React to a message on the phone (`emoji: null` removes the
   * reaction). Same immediate-revert rule as `setFlag`.
   */
  async setReaction(
    conversationId: string,
    messageId: string,
    emoji: string | null,
  ): Promise<void> {
    try {
      await invokeSetReaction(conversationId, messageId, emoji);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_reaction",
        conversationId,
        messageId,
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Pin a message in its thread on the phone (`messageId: null`
   * unpins). Same immediate-revert rule as `setFlag`.
   */
  async setPinnedMessage(
    conversationId: string,
    messageId: string | null,
  ): Promise<void> {
    try {
      await invokeSetPinnedMessage(conversationId, messageId);
    } catch (err) {
      this.callbacks.onActionReverted({
        action: "set_pinned_message",
        conversationId,
        ...(messageId !== null ? { messageId } : {}),
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone.",
      });
    }
  }

  private async ready(): Promise<boolean> {
    if (!this.initPromise) return false;
    return this.initPromise;
  }

  private resetRun(): void {
    this.imported = 0;
    this.total = 0;
    this.maxStoredId = this.syncState?.globalLastMessageId ?? "0";
    this.snapshotIds = new Set();
    this.gapFillQueue = [];
    this.gapFillActive = false;
  }

  private setUi(
    phase: SyncPhase,
    progress: SyncProgress | null,
    error: SyncErrorInfo | null,
  ): void {
    this.phase = phase;
    this.progress = progress;
    this.error = error;
    this.callbacks.onSyncUi({
      phase,
      progress,
      error,
      hubId: this.hubId,
      isDefaultSms: this.isDefaultSms,
    });
  }

  private setProgress(imported: number, total: number): void {
    this.imported = imported;
    this.total = total;
    this.progress = { imported, total };
    this.callbacks.onSyncUi({
      phase: this.phase,
      progress: this.progress,
      error: this.error,
      hubId: this.hubId,
      isDefaultSms: this.isDefaultSms,
    });
  }

  private async startSyncRequest(
    mode: SyncMode,
    sinceMessageId: string,
  ): Promise<void> {
    this.runMode = mode;
    this.runIsDelta = sinceMessageId !== "0";
    this.resetRun();
    this.setUi("syncing", { imported: 0, total: 0 }, null);
    try {
      await startSync(mode, sinceMessageId);
    } catch (err) {
      // The session dropped between the connected event and the
      // request; the reconnect re-triggers the sync, and Retry works
      // too. Stay in `error` so the dialog says so instead of hanging.
      this.setUi("error", null, {
        code: "not_connected",
        message:
          err instanceof Error
            ? err.message
            : "Couldn't reach your phone. It will retry when the connection comes back.",
      });
    }
  }

  private enqueue(payload: unknown): void {
    // Chain onto the queue so frames process strictly in arrival order
    // — a later batch must never overwrite an earlier batch's frontier.
    this.queue = this.queue.then(() => this.dispatch(payload));
  }

  private async dispatch(payload: unknown): Promise<void> {
    if (this.disposed || !isRecord(payload)) return;
    const type = asString(payload.type, "");
    try {
      switch (type) {
        case "sync_started":
          await this.onSyncStarted(payload);
          break;
        case "conversations":
          await this.onConversations(payload);
          break;
        case "messages_batch":
          await this.onMessagesBatch(payload);
          break;
        case "sync_complete":
          await this.onSyncComplete();
          break;
        case "message_new":
          await this.onMessageNew(payload);
          break;
        case "message_updated":
          await this.onMessageUpdated(payload);
          break;
        case "conversation_updated":
          await this.onConversationUpdated(payload);
          break;
        case "conversation_deleted":
          await this.onConversationDeleted(payload);
          break;
        case "sync_error":
          this.onSyncError(payload);
          break;
        case "hub_status":
          this.onHubStatus(payload);
          break;
        case "message_sent":
          await this.onMessageSent(payload);
          break;
        case "message_failed":
          this.onMessageFailed(payload);
          break;
        case "action_result":
          this.onActionResult(payload);
          break;
        default:
          // Unknown future type: ignore.
          break;
      }
    } catch (err) {
      // A failed batch must not kill the engine: report it and let the
      // user retry (or the reconnect resume from the stored frontiers).
      this.setUi("error", null, {
        code: "internal",
        message:
          err instanceof Error
            ? err.message
            : "Something went wrong while saving the synced messages.",
      });
    }
  }

  private async onSyncStarted(payload: Record<string, unknown>): Promise<void> {
    const mode = asString(payload.mode, this.runMode);
    this.runMode = mode === "new_only" ? "new_only" : "full";
    // Every sync reports whether the hub app is the phone's default
    // SMS app. A missing field (an older phone build) leaves the
    // status unknown — never a false banner.
    if (typeof payload.hub_is_default_sms === "boolean") {
      this.isDefaultSms = payload.hub_is_default_sms;
    }
    // Full mode counts messages; `new_only` streams no messages, so it
    // counts conversations instead (else the dialog would sit at
    // "0 of N messages" and then complete).
    this.total =
      this.runMode === "new_only"
        ? asNumber(payload.total_conversations, 0)
        : asNumber(payload.total_messages, 0);
    this.setProgress(0, this.total);
    if (this.runMode === "new_only" && this.syncState) {
      // The "now" cursor: everything up to the server's current max id
      // is history we chose not to pull.
      this.syncState = {
        ...this.syncState,
        globalLastMessageId: asString(payload.cursor_message_id, "0"),
      };
      this.maxStoredId = this.syncState.globalLastMessageId;
      await saveSyncState(this.syncState);
    }
  }

  private async onConversations(payload: Record<string, unknown>): Promise<void> {
    const raw = Array.isArray(payload.conversations)
      ? payload.conversations
      : [];
    const batch = raw
      .filter(isRecord)
      .map(mapWireConversation)
      .filter((c): c is Conversation => c !== null);
    if (batch.length > 0) {
      await upsertConversations(batch);
      for (const c of batch) {
        this.snapshotIds.add(c.id);
        this.isGroupById.set(c.id, c.isGroup);
      }
      if (this.runMode === "new_only") {
        this.setProgress(this.imported + batch.length, this.total);
      }
    }
    if (!asBool(payload.has_more)) {
      // Snapshot complete: drop local conversations the phone no
      // longer has, then refresh the list from the cache.
      await pruneConversations([...this.snapshotIds]);
      if (this.runMode === "new_only") {
        // No history is fetched in this mode by choice — record the
        // snapshot conversations as complete so gap-fill never walks
        // them (it is also skipped outright in this mode).
        await markConversationsComplete([...this.snapshotIds]);
      }
      this.callbacks.onConversations(await listConversations());
    }
  }

  private async onMessagesBatch(payload: Record<string, unknown>): Promise<void> {
    const conversationId = asString(payload.conversation_id, "");
    if (conversationId === "") return;
    const raw = Array.isArray(payload.messages) ? payload.messages : [];
    const isGroup = this.isGroupById.get(conversationId) ?? false;
    const batch = raw
      .filter(isRecord)
      .map((m) => mapWireMessage(m, isGroup))
      .filter((m): m is Message => m !== null);
    if (batch.length > 0) {
      await this.resolveQuotes(batch);
      await upsertMessages(batch);
      // The cursor advances only after the durable write (§7).
      for (const m of batch) {
        this.maxStoredId = maxId(this.maxStoredId, m.id);
      }
      const minId = batch.reduce(
        (min, m) => (compareIds(m.id, min) < 0 ? m.id : min),
        batch[0].id,
      );
      const hasMore = asBool(payload.has_more);
      const isGapFillReply =
        this.gapFillActive && this.gapFillQueue[0] === conversationId;
      // A stream batch only advances the walk when it is a gap-fill
      // reply or the run is a fresh full sync. In a delta run the
      // phone sends only new messages with `has_more: false` — neither
      // the frontier nor the complete flag may move, or an unfinished
      // history would be marked complete (and a finished one
      // needlessly re-walked). Gap-fill finishes unfinished walks
      // after `sync_complete`.
      if (isGapFillReply || !this.runIsDelta) {
        await setConversationFrontier(conversationId, minId, !hasMore);
      }
      if (this.runMode !== "new_only") {
        this.setProgress(this.imported + batch.length, this.total);
      }
      // Gap-fill walks one conversation at a time, oldest page first.
      if (isGapFillReply) {
        if (hasMore) {
          const nextBefore = asString(payload.next_before_id, minId);
          await this.requestPage(conversationId, nextBefore);
        } else {
          this.gapFillQueue.shift();
          await this.pumpGapFill();
        }
      }
    } else {
      // An empty page means there is nothing more to walk for this
      // conversation — treat it as complete even if `has_more` is set
      // (a page with rows would have carried them). Except in a delta
      // run, where an empty stream batch says nothing about the
      // unfinished walk — leave the frontier alone and let gap-fill
      // finish it.
      const isGapFillReply =
        this.gapFillActive && this.gapFillQueue[0] === conversationId;
      if (isGapFillReply || !this.runIsDelta) {
        await setConversationFrontier(conversationId, null, true);
      }
      if (isGapFillReply) {
        this.gapFillQueue.shift();
        await this.pumpGapFill();
      }
    }
  }

  private async onSyncComplete(): Promise<void> {
    if (this.syncState) {
      this.syncState = {
        ...this.syncState,
        globalLastMessageId: this.maxStoredId,
        initialSyncDone: true,
        lastSyncAt: Date.now(),
      };
      await saveSyncState(this.syncState);
    }
    this.setUi("live", null, null);
    // Full refresh from the cache, then fill any incomplete history.
    this.callbacks.onConversations(await listConversations());
    this.callbacks.onMessages(await listAllMessages());
    // `new_only` fetches no history by choice — there is nothing to
    // gap-fill. (The snapshot conversations are already marked
    // complete; this guard is the belt to that suspender.)
    if (this.runMode !== "new_only") {
      await this.startGapFill();
    }
  }

  private async onMessageNew(payload: Record<string, unknown>): Promise<void> {
    if (!isRecord(payload.message)) return;
    const conversationId = asString(payload.message.conversation_id, "");
    const isGroup = this.isGroupById.get(conversationId) ?? false;
    const message = mapWireMessage(payload.message, isGroup);
    if (!message) return;
    await this.resolveQuotes([message]);
    // A live push for a message this desktop sent: reconcile the
    // optimistic row instead of appending a second row. The reconcile
    // delivers the full row (signed body, server date) via
    // `onSendReconciled`, so the `onMessageNew` callback is skipped —
    // the row is already in React state.
    if (
      message.clientMessageId !== undefined &&
      this.pendingSends.has(message.clientMessageId)
    ) {
      await this.reconcileSend(message.clientMessageId, message);
      return;
    }
    await upsertMessages([message]);
    this.maxStoredId = maxId(this.maxStoredId, message.id);
    await this.persistCursor();
    this.callbacks.onMessageNew(message);
  }

  private async onMessageUpdated(payload: Record<string, unknown>): Promise<void> {
    const messageId = asString(payload.message_id, "");
    const conversationId = asString(payload.conversation_id, "");
    if (messageId === "" || conversationId === "") return;
    const patch: MessageFieldPatch & {
      reaction?: string | null;
    } = {};
    if (typeof payload.status === "string") {
      patch.status = STATUS_MAP[payload.status] ?? "sent";
    }
    // The phone omits a null `reaction` on encode, so a removal is
    // signalled by its own flag — `reaction_removed: true` clears the
    // reaction (null → the column is cleared by updateMessageFields).
    if (payload.reaction_removed === true) {
      patch.reaction = null;
    } else if ("reaction" in payload) {
      patch.reaction = asStringOrNull(payload.reaction);
    }
    if (typeof payload.read === "boolean") patch.read = payload.read;
    if (typeof payload.starred === "boolean") patch.starred = payload.starred;
    if (Object.keys(patch).length === 0) return;
    await updateMessageFields(messageId, patch);
    this.callbacks.onMessageUpdated(conversationId, messageId, {
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.reaction !== undefined
        ? { reaction: patch.reaction ?? undefined }
        : {}),
      ...(patch.read !== undefined ? { read: patch.read } : {}),
      ...(patch.starred !== undefined ? { starred: patch.starred } : {}),
    });
  }

  private async onConversationUpdated(
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!isRecord(payload.conversation)) return;
    const conversation = mapWireConversation(payload.conversation);
    if (!conversation) return;
    await upsertConversations([conversation]);
    this.isGroupById.set(conversation.id, conversation.isGroup);
    this.callbacks.onConversationUpsert(conversation);
    // `unread: 0` IS the read-state signal: the phone marked the whole
    // conversation read, so the desktop marks its cached messages read.
    if (conversation.unread === 0) {
      await markConversationRead(conversation.id);
      this.callbacks.onConversationRead(conversation.id);
    }
  }

  private async onConversationDeleted(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const id = asString(payload.conversation_id, "");
    if (id === "") return;
    await deleteConversation(id);
    this.isGroupById.delete(id);
    this.callbacks.onConversationDeleted(id);
  }

  private onSyncError(payload: Record<string, unknown>): void {
    this.setUi("error", null, {
      code: asString(payload.code, "internal"),
      message: asString(
        payload.message,
        "Your phone couldn't sync messages right now.",
      ),
    });
  }

  /**
   * The phone's default-SMS status changed (the user switched the
   * default app in Settings). Re-emit the UI state so the banner
   * clears — or appears — at once. A missing field (an older phone
   * build) leaves the status unknown: no false banner.
   */
  private onHubStatus(payload: Record<string, unknown>): void {
    if (typeof payload.is_default_sms !== "boolean") return;
    if (payload.is_default_sms === this.isDefaultSms) return;
    this.isDefaultSms = payload.is_default_sms;
    this.setUi(this.phase, this.progress, this.error);
  }

  // -------------------------------------------------------------------------
  // Slice 3: send + action acks
  // -------------------------------------------------------------------------

  /**
   * The ack to `send_message`, matched by `client_message_id`. The ack
   * carries only ids, so the reconcile swaps id/status on the
   * optimistic row — the full row (signed body, server date) follows
   * via live push, which replaces it by id. When the live push won
   * the race the key is already gone and the ack is a no-op.
   */
  private async onMessageSent(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const key = asString(payload.client_message_id, "");
    const pending = this.pendingSends.get(key);
    if (key === "" || !pending) return;
    const messageId = asString(payload.message_id, "");
    if (messageId === "") return;
    const status =
      STATUS_MAP[asString(payload.status, "pending")] ?? "sending";
    await this.reconcileSend(key, {
      ...pending,
      id: messageId,
      conversationId: asString(
        payload.conversation_id,
        pending.conversationId,
      ),
      status,
      sendError: undefined,
    });
  }

  /**
   * The phone refused or failed the send. The pending entry is KEPT —
   * the retry reuses the same key — except for `unknown_conversation`,
   * where the conversation is gone and no retry can help: the entry
   * goes and the app drops the row. A failure for a reconciled key
   * (a retried send refused again) reaches the real row the same way.
   */
  private onMessageFailed(payload: Record<string, unknown>): void {
    const key = asString(payload.client_message_id, "");
    if (key === "") return;
    const code = asString(payload.code, "internal");
    const message = asString(
      payload.message,
      "Your phone couldn't send this message.",
    );
    const pending = this.pendingSends.get(key);
    if (pending) {
      if (code === "unknown_conversation") this.pendingSends.delete(key);
      this.callbacks.onSendFailed({
        messageId: pending.id,
        conversationId: pending.conversationId,
        code,
        message,
      });
      return;
    }
    for (const [realId, reconciled] of this.reconciledSends) {
      if (reconciled.key !== key) continue;
      if (code === "unknown_conversation") {
        this.reconciledSends.delete(realId);
      }
      this.callbacks.onSendFailed({
        messageId: realId,
        conversationId: reconciled.conversationId,
        code,
        message,
      });
      return;
    }
    // Unknown key: a late failure for a send reconciled long ago, or
    // from another device — nothing to fail here.
  }

  /**
   * The ack for every action type. `ok: true` keeps the optimistic
   * change (the live `conversation_updated` / `message_updated`
   * confirms it); `ok: false` reverts it via `onActionReverted`.
   * Mark-read acks also clear the coalescing flag, success or failure.
   * One exception: a reaction whose SMS didn't go out (`send_failed`)
   * stays set on the phone — the phone's own behavior — so the
   * desktop's optimistic reaction matches and there is nothing to
   * revert.
   */
  private onActionResult(payload: Record<string, unknown>): void {
    const action = asString(payload.action, "");
    if (!isWriteBackAction(action)) return;
    const conversationId = asString(payload.conversation_id, "");
    // Every action carries its conversation except `mark_all_read`,
    // which has none.
    if (action !== "mark_all_read" && conversationId === "") return;
    if (action === "mark_read") {
      this.markReadInFlight.delete(conversationId);
    }
    if (action === "mark_all_read") this.markAllReadInFlight = false;
    if (asBool(payload.ok)) return;
    const code = asString(payload.code, "internal");
    if (action === "set_reaction" && code === "send_failed") return;
    const messageId = asString(payload.message_id, "");
    this.callbacks.onActionReverted({
      action,
      ...(conversationId !== "" ? { conversationId } : {}),
      ...(messageId !== "" ? { messageId } : {}),
      code,
      message: asString(
        payload.message,
        "Your phone couldn't apply this change.",
      ),
    });
  }

  /**
   * One reconcile, three callers: the `message_sent` ack, the live
   * push carrying a matching `client_message_id`, and — implicitly —
   * the `sync_complete` refresh, which replaces React state from the
   * cache and drops any optimistic row the ack never reconciled.
   * Whichever arrives first wins; the second is a no-op (the key is
   * gone) and an idempotent cache upsert.
   *
   * The callback fires BEFORE the cache write: if the write throws,
   * the dispatch error path reports it, but the row is already
   * reconciled in React state — never stranded as "sending".
   */
  private async reconcileSend(
    key: string,
    realMessage: Message,
  ): Promise<void> {
    const optimistic = this.pendingSends.get(key);
    if (!optimistic) return;
    this.pendingSends.delete(key);
    // Keep the ORIGINAL body for a later retry (see the field comment).
    this.reconciledSends.set(realMessage.id, {
      key,
      conversationId: optimistic.conversationId,
      body: optimistic.body,
      ...(optimistic.replyToMessageId !== undefined &&
      optimistic.replyToMessageId !== null
        ? { replyToMessageId: optimistic.replyToMessageId }
        : {}),
    });
    this.callbacks.onSendReconciled(optimistic.id, realMessage);
    await upsertMessages([realMessage]);
    this.maxStoredId = maxId(this.maxStoredId, realMessage.id);
    await this.persistCursor();
  }

  /**
   * Fail every pending send (the socket dropped, so their acks are
   * lost). The entries stay for retry; the app marks the rows failed.
   * Idempotent — the app re-marks the same rows on a repeated call.
   */
  private failPendingSends(): void {
    for (const optimistic of this.pendingSends.values()) {
      this.callbacks.onSendFailed({
        messageId: optimistic.id,
        conversationId: optimistic.conversationId,
        code: "not_connected",
        message: "Couldn't reach your phone.",
      });
    }
  }

  /**
   * Fill in reply quotes: the quoted message usually sits in the same
   * batch (checked first, free); otherwise it is looked up in the
   * cache. A missing original gets a placeholder, never a crash.
   */
  private async resolveQuotes(batch: Message[]): Promise<void> {
    const byId = new Map(batch.map((m) => [m.id, m]));
    for (const message of batch) {
      const replyToId = message.replyToMessageId;
      if (!replyToId) continue;
      const quoted =
        byId.get(replyToId) ?? (await getMessageById(replyToId));
      if (quoted) {
        message.replyTo = {
          sender: quoted.isOutgoing
            ? "You"
            : (quoted.senderName ?? quoted.address ?? ""),
          body:
            quoted.body.trim().length > 0
              ? quoted.body
              : quoted.syncAttachments?.length
                ? "Attachment"
                : "",
        };
      } else {
        message.replyTo = { sender: "", body: "Message unavailable" };
      }
    }
  }

  /** Persist the cursor after a live message lands (cheap, one row). */
  private async persistCursor(): Promise<void> {
    if (!this.syncState) return;
    this.syncState = {
      ...this.syncState,
      globalLastMessageId: this.maxStoredId,
      lastSyncAt: Date.now(),
    };
    await saveSyncState(this.syncState);
  }

  /**
   * Gap-fill: any conversation whose history is incomplete gets a
   * `messages_request` from its stored frontier, until complete. This
   * is the resume path after a dropped connection and the repair path
   * for a single conversation.
   */
  private async startGapFill(): Promise<void> {
    const conversations = await listConversations();
    this.gapFillQueue = conversations
      .filter((c) => !c.historyComplete)
      .map((c) => c.id);
    if (this.gapFillQueue.length === 0) return;
    this.gapFillActive = true;
    await this.pumpGapFill();
  }

  private async pumpGapFill(): Promise<void> {
    const id = this.gapFillQueue[0];
    if (!id) {
      this.gapFillActive = false;
      return;
    }
    const conversations = await listConversations();
    const conversation = conversations.find((c) => c.id === id);
    const beforeId = conversation?.minSyncedId ?? "0";
    await this.requestPage(id, beforeId);
  }

  private async requestPage(
    conversationId: string,
    beforeId: string,
  ): Promise<void> {
    try {
      await requestMessages(conversationId, beforeId, GAP_FILL_LIMIT);
    } catch {
      // Session dropped mid-fill: stop quietly — the reconnect resumes
      // from the stored frontiers.
      this.gapFillActive = false;
      this.gapFillQueue = [];
    }
  }
}
