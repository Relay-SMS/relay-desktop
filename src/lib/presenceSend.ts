/**
 * Gap 2 — presence-indicator SEND (desktop → hub → peer).
 *
 * The display half (hub → desktop) is round 69 (`presence.ts` +
 * `SyncEngine.onPresence`): the desktop shows a peer's presence
 * and ages it on its own 45 s clock. This half is the reverse
 * direction: when the user has a thread open, the desktop tells
 * the hub, and the hub forwards it to the peer as a 0x06 presence
 * packet (1:1) / the group variant — the phone owns the gating
 * (its own presence toggle, encrypted peer), so this sender is
 * ungated here; the desktop has no presence toggle wired (no
 * synced toggle, no Settings row), and the phone drops the frame
 * when its gates fail. The frame is `send_presence`, mirroring
 * `send_typing`: `{"type":"send_presence","conversation_id":"123",
 * "viewing":true,"t":1732800000000}`.
 *
 * The shape is group-capable by construction — the same frame for
 * a 1:1 and a group, the hub routing by conversation — so the
 * hub's group-presence fix (gap 5) serves the desktop too, with
 * nothing extra here.
 *
 * Debounce, mirroring the phone's own sender: VIEWING goes out
 * once when a thread opens, a heartbeat re-sends VIEWING while
 * the thread stays open (the peer expires a viewer after 45 s —
 * `PRESENCE_ACTIVE_WINDOW_MS` — so the heartbeat must run well
 * inside that window), and STOP goes out once when the user
 * leaves the thread (switch, deselect, Settings) or the app
 * unmounts. Never one frame per render: `open()` is a no-op when
 * the conversation is already live.
 *
 * No Tauri imports, no React — the App owns one instance and
 * feeds it from the thread-open / thread-leave effect; covered by
 * the node tests (`tests/presenceSend.test.ts`).
 */

/**
 * How often VIEWING is re-sent while the thread stays open
 * (20 s — mobile's `PresencePolicy.HEARTBEAT_MS`). Under the
 * peer's 45 s expiry with room to spare — a lost heartbeat still
 * leaves the indicator up until the next one.
 */
export const PRESENCE_SEND_HEARTBEAT_MS = 20_000;

/** The transport: one `send_presence` frame per call, fire-and-forget. */
export type PresenceSendFn = (
  conversationId: string,
  viewing: boolean,
) => void;

export class PresenceSender {
  private readonly send: PresenceSendFn;
  private readonly heartbeatMs: number;
  private activeConversationId: string | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    send: PresenceSendFn,
    opts?: { heartbeatMs?: number },
  ) {
    this.send = send;
    this.heartbeatMs = opts?.heartbeatMs ?? PRESENCE_SEND_HEARTBEAT_MS;
  }

  /** The conversation with a live VIEWING out, if any (tests read this). */
  get active(): string | null {
    return this.activeConversationId;
  }

  /**
   * Start viewing one conversation — send VIEWING once, then
   * re-send it on the heartbeat while the thread stays open.
   * Re-opening the live conversation is a no-op; switching
   * conversations stops the old one first: a VIEWING is only
   * ever live for the conversation being viewed.
   */
  open(conversationId: string): void {
    if (this.activeConversationId === conversationId) return;
    this.stop();
    this.activeConversationId = conversationId;
    this.send(conversationId, true);
    this.heartbeatTimer = setInterval(() => {
      if (this.activeConversationId !== null) {
        this.send(this.activeConversationId, true);
      }
    }, this.heartbeatMs);
  }

  /**
   * Stop viewing now — send STOP once for the live conversation,
   * if any, and clear the heartbeat. No-op when nothing is live,
   * so conversation-switch and unmount call sites need no guard.
   */
  stop(): void {
    if (this.activeConversationId === null) return;
    const conversationId = this.activeConversationId;
    this.activeConversationId = null;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.send(conversationId, false);
  }

  /** Tear down: STOP if live, heartbeat cleared. Call on unmount. */
  dispose(): void {
    this.stop();
  }
}
