/**
 * Round 70 — typing-indicator SEND (desktop → hub → peer).
 *
 * The display half (hub → desktop) is round 66 (`typing.ts` +
 * `SyncEngine.onTyping`): the desktop shows a peer's typing and
 * expires it on its own 10s clock. This half is the reverse
 * direction: when the user types in the composer, the desktop tells
 * the hub, and the hub forwards it to the peer as a 0x04 typing
 * packet (1:1) / 0x05 (groups) — the phone owns the gating (its
 * own typing toggle, encrypted peer), so this sender is ungated
 * here; the desktop has no typing toggle wired (no synced toggle,
 * no Settings row), and the phone drops the frame when its gates
 * fail. The frame is `send_typing`, mirroring `send_read_receipt`:
 * `{"type":"send_typing","conversation_id":"123","typing":true}`.
 *
 * Debounce, mirroring the phone's own sender: START goes out once
 * when typing starts (first keystroke after idle), a heartbeat
 * re-sends START while the user keeps typing (the peer expires a
 * sender after 10s — `TYPING_EXPIRY_MS` — so the heartbeat must
 * run well inside that window), and STOP goes out once when the
 * user stops (idle), sends, clears the composer, or switches
 * conversation. Never one frame per keystroke: `input()` is called
 * on every draft change, but it only sends on the transitions.
 *
 * No Tauri imports, no React — the App owns one instance and feeds
 * it from the composer's draft effect; covered by the node tests
 * (`tests/typingSend.test.ts`).
 */

/** How long with no input before STOP goes out (5s). */
export const TYPING_SEND_IDLE_MS = 5_000;

/**
 * How often START is re-sent while the user keeps typing (4s).
 * Under the peer's 10s expiry with room to spare — a lost
 * heartbeat still leaves the indicator up until the next one.
 */
export const TYPING_SEND_HEARTBEAT_MS = 4_000;

/** The transport: one `send_typing` frame per call, fire-and-forget. */
export type TypingSendFn = (conversationId: string, typing: boolean) => void;

export class TypingSender {
  private readonly send: TypingSendFn;
  private readonly idleMs: number;
  private readonly heartbeatMs: number;
  private activeConversationId: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    send: TypingSendFn,
    opts?: { idleMs?: number; heartbeatMs?: number },
  ) {
    this.send = send;
    this.idleMs = opts?.idleMs ?? TYPING_SEND_IDLE_MS;
    this.heartbeatMs = opts?.heartbeatMs ?? TYPING_SEND_HEARTBEAT_MS;
  }

  /** The conversation with a live START out, if any (tests read this). */
  get active(): string | null {
    return this.activeConversationId;
  }

  /**
   * Report composer activity for one conversation — call on every
   * draft change, with whether the draft holds text. An empty
   * draft stops typing (send / clear / delete-to-empty); a
   * non-empty draft starts it (once) and resets the idle timer.
   * Switching conversations stops the old one first: a START is
   * only ever live for the conversation being typed in.
   */
  input(conversationId: string, hasText: boolean): void {
    if (!hasText) {
      this.stop();
      return;
    }
    if (
      this.activeConversationId !== null &&
      this.activeConversationId !== conversationId
    ) {
      this.stop();
    }
    if (this.activeConversationId === null) {
      this.activeConversationId = conversationId;
      this.send(conversationId, true);
      this.heartbeatTimer = setInterval(() => {
        if (this.activeConversationId !== null) {
          this.send(this.activeConversationId, true);
        }
      }, this.heartbeatMs);
    }
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), this.idleMs);
  }

  /**
   * Stop typing now — send STOP once for the live conversation,
   * if any, and clear both timers. No-op when nothing is live, so
   * send / clear / conversation-switch call sites need no guard.
   */
  stop(): void {
    if (this.activeConversationId === null) return;
    const conversationId = this.activeConversationId;
    this.activeConversationId = null;
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.send(conversationId, false);
  }

  /** Tear down: STOP if live, timers cleared. Call on unmount. */
  dispose(): void {
    this.stop();
  }
}
