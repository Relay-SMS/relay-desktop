/**
 * Round 62, item 10 — delayed messages on the desktop, two halves
 * sharing one idea (a message that waits before it goes):
 *
 * - Delayed sending (Settings → Sending → Delayed sending): an
 *   outgoing TEXT message is held for a configurable delay (off,
 *   5, 10, or 30 seconds) so it can be cancelled from the thread
 *   before it goes. The hold is a local timer in App.tsx; the
 *   pending rows live in the desktop SQLite store
 *   (`delayed_sends`, schema v13 — see `src/lib/db.ts`), so a
 *   restart mid-delay never loses the message: on launch, past-due
 *   rows fire and future rows resume their countdown. Text only —
 *   a send with staged media goes at once (its bytes can't wait
 *   in the same row).
 * - Scheduled messages keep their existing flow (the time picker
 *   in ScheduleDialog, the phone's scheduler sending at the chosen
 *   time); only their persistence moved here, from localStorage
 *   into the same SQLite store (`scheduled_messages`, schema v13).
 *
 * This module holds the pure decisions + the pending-send shape,
 * covered by `tests/delayedSend.test.ts`. A reference messaging
 * app's README lists both features ("Scheduled Messages" and
 * "Delayed Sending: Configurable delay before sending messages");
 * the behavior was studied from those descriptions only, and the
 * code here is Relay's own, written from scratch.
 */

/** The delay choices offered in Settings → Sending. Seconds; 0 = off. */
export const DELAYED_SEND_SECONDS_OPTIONS = [0, 5, 10, 30] as const;

/** One delay choice, in seconds. */
export type DelayedSendSeconds = (typeof DELAYED_SEND_SECONDS_OPTIONS)[number];

/** Parse a stored delay — anything unknown (or missing) means off. */
export function parseDelayedSendSeconds(value: unknown): DelayedSendSeconds {
  if (value === 5 || value === 10 || value === 30) return value;
  return 0;
}

/** The Settings select's label for one delay choice. */
export function delayedSendSecondsLabel(seconds: DelayedSendSeconds): string {
  return seconds === 0 ? "Off" : `${seconds} seconds`;
}

/**
 * One text message held before sending. `id` is the desktop's key
 * (`delayed-<epoch>-<random>`); `sendAt` is the Unix-millisecond
 * fire time; `replyToMessageId` is the quoted message's phone id,
 * when the held send is a reply.
 */
export interface PendingDelayedSend {
  id: string;
  conversationId: string;
  body: string;
  replyToMessageId?: string;
  sendAt: number;
}

/** Build a pending delayed send for `body`, firing after `delaySeconds`. */
export function makePendingDelayedSend(
  conversationId: string,
  body: string,
  delaySeconds: DelayedSendSeconds,
  nowMs: number,
  replyToMessageId?: string,
): PendingDelayedSend {
  return {
    id: `delayed-${nowMs}-${Math.random().toString(36).slice(2, 8)}`,
    conversationId,
    body,
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    sendAt: nowMs + delaySeconds * 1000,
  };
}

/** The pending sends whose fire time has come (firing order: earliest first). */
export function dueDelayedSends(
  sends: PendingDelayedSend[],
  nowMs: number,
): PendingDelayedSend[] {
  return sends
    .filter((send) => send.sendAt <= nowMs)
    .sort((a, b) => a.sendAt - b.sendAt);
}

/** Whole seconds left before a pending send fires (0 once due). */
export function remainingDelayedSeconds(
  sendAt: number,
  nowMs: number,
): number {
  return Math.max(0, Math.ceil((sendAt - nowMs) / 1000));
}

/** The thread bar's text for a pending send at `nowMs`. */
export function delayedSendCountdownLabel(
  send: PendingDelayedSend,
  nowMs: number,
): string {
  const remaining = remainingDelayedSeconds(send.sendAt, nowMs);
  return remaining > 0
    ? `Sending in ${remaining}s`
    : "Sending…";
}
