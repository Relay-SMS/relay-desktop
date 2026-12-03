/**
 * Round 69, item 3(a) — read receipts, the display half. Pure logic,
 * mirroring mobile round 68 (`MessageStatusLine.BubbleTimestamp` +
 * `ReadReceiptPacket`): a read outgoing message shows "Read 2:34 PM"
 * (the peer's FIRST-read time) INSTEAD of "time • Delivered" — the
 * read time is the news, and the sent time drops off the line. It
 * rides the same gate as Delivered (last outgoing message of a burst)
 * and a failed message never shows it. No Tauri imports, no state —
 * the engine (`src/lib/sync.ts`) owns the `readAt` mapping from the
 * wire; this module formats it and computes the "read up to"
 * watermark the send side stamps.
 */
import { formatTime } from "./dateGroups.ts";
import type { Message } from "./types";

/**
 * The bubble status line for a read outgoing message: "Read 2:34 PM".
 * Null when the message carries no first-read time — the caller falls
 * back to the plain "Read" status label then (a wire `read` status
 * with no time, or an older hub).
 */
export function formatReadLabel(readAtMs: number): string {
  return `Read ${formatTime(new Date(readAtMs))}`;
}

/**
 * True when this outgoing message was read by the peer (first-read
 * time known). `readAt` is authoritative: a late carrier
 * "delivered" frame can land after the read receipt (the peer may
 * even have reacted already) and must not demote the bubble back
 * to Delivered — mobile keeps showing Read from the same stamp.
 * A failed send was never read, so it never shows the label.
 */
export function isReadOutgoing(message: Message): boolean {
  return (
    message.isOutgoing &&
    message.status !== "failed" &&
    message.readAt !== undefined &&
    message.readAt !== null
  );
}

/**
 * The "read up to" watermark for a receipt: `max(now, newest incoming
 * message date)` — mobile's `ThreadViewModel.maybeSendReadReceipt`.
 * `now` alone would miss messages dated ahead of this clock (the
 * peer's clock running fast); the newest incoming date is the
 * thread's newest. `messages` is the open thread's loaded window.
 */
export function computeReadUpTo(
  nowMs: number,
  messages: ReadonlyArray<Pick<Message, "isOutgoing" | "timestamp">>,
): number {
  let newestIncoming = 0;
  for (const message of messages) {
    if (!message.isOutgoing && message.timestamp > newestIncoming) {
      newestIncoming = message.timestamp;
    }
  }
  return Math.max(nowMs, newestIncoming);
}

/**
 * Gap 13 — the leave-time receipt gate (mobile round 70b's
 * `maybeSendLeaveReadReceipt`): true when the thread holds an
 * incoming message newer than the last receipt sent for it. A
 * leave receipt only goes out then — it covers a failed open
 * receipt (sent while offline, so the watermark never landed)
 * and messages read without a mark-read episode firing — and
 * sends nothing when the open / live-incoming receipts already
 * covered everything.
 */
export function hasNewIncomingSince(
  messages: ReadonlyArray<Pick<Message, "isOutgoing" | "timestamp">>,
  lastSentUpToMs: number,
): boolean {
  for (const message of messages) {
    if (!message.isOutgoing && message.timestamp > lastSentUpToMs) {
      return true;
    }
  }
  return false;
}
