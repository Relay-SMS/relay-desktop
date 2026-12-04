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
 * Away/idle (Kristin 2026-12-03): a thread left open in a
 * minimized window — or simply untouched — must not keep telling
 * the peer "Active now" forever. The phone/tablet stop presence
 * when the thread stops being visible; the desktop equivalent is
 * two away reasons, either of which sends STOP once and silences
 * the heartbeat while remembering the open thread:
 *
 * - suspended: the window is hidden/minimized or unfocused
 *   (`setSuspended`, fed by visibilitychange + focus/blur);
 * - idle: no user input for `PRESENCE_IDLE_MS` (`noteActivity`
 *   resets the timer, fed by pointer/key/wheel events).
 *
 * Coming back — window shown/focused, or fresh input — re-sends
 * VIEWING for the still-open thread and resumes the heartbeat,
 * so the peer flips back to "Active now"; until then their
 * header ages into "Last seen …" from the STOP. Input while
 * suspended does not resume (the App only reports activity from
 * a focused, visible window, and the sender keeps the two
 * reasons separate regardless).
 *
 * No Tauri imports, no React — the App owns one instance and
 * feeds it from the thread-open / thread-leave effect plus the
 * window/activity listeners; covered by the node tests
 * (`tests/presenceSend.test.ts`).
 */

/**
 * How often VIEWING is re-sent while the thread stays open
 * (20 s — mobile's `PresencePolicy.HEARTBEAT_MS`). Under the
 * peer's 45 s expiry with room to spare — a lost heartbeat still
 * leaves the indicator up until the next one.
 */
export const PRESENCE_SEND_HEARTBEAT_MS = 20_000;

/**
 * No-input window after which an open thread stops claiming
 * "Active now" (3 minutes). Long enough that reading a thread
 * without touching anything doesn't flicker the peer's header,
 * short enough that a walked-away desktop ages into last-seen.
 */
export const PRESENCE_IDLE_MS = 180_000;

/** The transport: one `send_presence` frame per call, fire-and-forget. */
export type PresenceSendFn = (
  conversationId: string,
  viewing: boolean,
) => void;

export class PresenceSender {
  private readonly send: PresenceSendFn;
  private readonly heartbeatMs: number;
  private readonly idleMs: number;
  /** The thread the user has open, live or away. */
  private desiredConversationId: string | null = null;
  /** Whether a VIEWING is currently out for the desired thread. */
  private live = false;
  /** Window hidden/minimized/unfocused. */
  private suspended = false;
  /** No input for `idleMs`. */
  private idle = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    send: PresenceSendFn,
    opts?: { heartbeatMs?: number; idleMs?: number },
  ) {
    this.send = send;
    this.heartbeatMs = opts?.heartbeatMs ?? PRESENCE_SEND_HEARTBEAT_MS;
    this.idleMs = opts?.idleMs ?? PRESENCE_IDLE_MS;
  }

  /** The conversation with a live VIEWING out, if any (tests read this). */
  get active(): string | null {
    return this.live ? this.desiredConversationId : null;
  }

  /**
   * Start viewing one conversation — send VIEWING once, then
   * re-send it on the heartbeat while the thread stays open.
   * Re-opening the live conversation is a no-op; switching
   * conversations stops the old one first: a VIEWING is only
   * ever live for the conversation being viewed. While away
   * (suspended/idle) the thread is remembered but nothing is
   * sent until the user comes back.
   */
  open(conversationId: string): void {
    if (this.desiredConversationId === conversationId) return;
    this.stopLive();
    this.desiredConversationId = conversationId;
    this.armIdleTimer();
    this.startLive();
  }

  /**
   * Stop viewing now — send STOP once for the live conversation,
   * if any, and forget the open thread. No-op when nothing is
   * open, so conversation-switch and unmount call sites need no
   * guard.
   */
  stop(): void {
    this.stopLive();
    this.desiredConversationId = null;
    this.clearIdleTimer();
  }

  /**
   * The window went away (hidden/minimized/unfocused) or came
   * back. Going away sends STOP once and silences the heartbeat;
   * coming back counts as activity and re-sends VIEWING for the
   * still-open thread.
   */
  setSuspended(suspended: boolean): void {
    if (this.suspended === suspended) return;
    this.suspended = suspended;
    if (suspended) {
      this.stopLive();
    } else {
      this.noteActivity();
    }
  }

  /**
   * Fresh user input: clears idle, re-arms the idle timer, and
   * re-sends VIEWING if the open thread had gone idle. While
   * suspended this only re-arms the timer — input reported for a
   * hidden/unfocused window must not resurrect presence.
   */
  noteActivity(): void {
    this.idle = false;
    if (this.desiredConversationId !== null) this.armIdleTimer();
    this.startLive();
  }

  /** Tear down: STOP if live, timers cleared. Call on unmount. */
  dispose(): void {
    this.stop();
  }

  /** Send VIEWING + start the heartbeat, unless away or already live. */
  private startLive(): void {
    if (
      this.live ||
      this.suspended ||
      this.idle ||
      this.desiredConversationId === null
    ) {
      return;
    }
    this.live = true;
    this.send(this.desiredConversationId, true);
    this.heartbeatTimer = setInterval(() => {
      if (this.live && this.desiredConversationId !== null) {
        this.send(this.desiredConversationId, true);
      }
    }, this.heartbeatMs);
  }

  /** Send STOP once if live and clear the heartbeat. */
  private stopLive(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (!this.live || this.desiredConversationId === null) return;
    this.live = false;
    this.send(this.desiredConversationId, false);
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.idle = true;
      this.stopLive();
    }, this.idleMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
