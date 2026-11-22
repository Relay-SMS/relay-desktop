/**
 * Round 42 — the thread's merged row stream: date separators + E2E
 * notice pills + message bubbles, in one chronological flow.
 *
 * Mobile merges its notices into the message flow by date
 * (ThreadViewModel) and renders a day separator above the first
 * message of each calendar day; the desktop thread does the same
 * over the RENDERED window (like mobile computes over its loaded
 * window — the first mounted message of a day gets the separator).
 * Within one message the order is: day separator first, then E2E
 * notices, then the bubble (mobile renders the separator above the
 * first message of the day, notices above the bubble below the
 * separator). A notice sorts BEFORE a message with the same
 * timestamp, so it lands above the bubble.
 *
 * The render keeps its existing `windowedMessages.map`, so this
 * module computes PREFIX rows per message instead of a flat stream:
 * for each message, the separator and notice rows that render
 * directly above it, plus the trailing rows after the last message
 * (notices dated after it — or all of them, when the thread has no
 * messages yet). Pure functions, unit-tested
 * (`tests/threadDates.test.ts`).
 */
import { startOfDay, threadDateLabel } from "./dateGroups";
import type { E2eNotice, Message } from "./types";

/** One row rendered above a bubble (or after the last one). */
export type ThreadPrefixRow =
  | {
      kind: "separator";
      /** The shared label (`threadDateLabel`) — the inline
       * separator and the floating pill render the same string. */
      label: string;
      /** Local-midnight epoch millis of the day — the separator's
       * DOM id (`day-sep-<dayStart>`), so the floating pill can
       * tell whether this day's separator is still on screen. */
      dayStart: number;
    }
  | { kind: "notice"; notice: E2eNotice };

export interface ThreadPrefixes {
  /** Prefix rows per message id (absent = nothing above the bubble). */
  byMessageId: Map<string, ThreadPrefixRow[]>;
  /** Rows after the last message (notices dated after it). */
  trailing: ThreadPrefixRow[];
}

const EMPTY_PREFIXES: ThreadPrefixes = {
  byMessageId: new Map(),
  trailing: [],
};

/**
 * Merge `notices` into `messages` (ascending by timestamp) and work
 * out the separator + notice rows above each message. `messages` and
 * `notices` are both assumed ascending (the cache orders messages
 * that way; the parser sorts notices) — notices are re-sorted here
 * defensively, since there are few of them. `now` feeds the
 * Today/Yesterday labels.
 */
export function computeThreadPrefixes(
  messages: Message[],
  notices: E2eNotice[],
  now: Date = new Date(),
): ThreadPrefixes {
  if (messages.length === 0 && notices.length === 0) return EMPTY_PREFIXES;
  const sortedNotices = [...notices].sort((a, b) => a.date - b.date);
  const byMessageId = new Map<string, ThreadPrefixRow[]>();
  const trailing: ThreadPrefixRow[] = [];
  let noticeIndex = 0;
  // The day of the last row emitted so far (null = nothing emitted
  // yet — the first row always opens its day with a separator).
  let lastDayStart: number | null = null;
  const pushRows = (
    rows: ThreadPrefixRow[],
    uptoTimestamp: number,
  ): void => {
    // Notices at or before the timestamp, in date order; each opens
    // its day with a separator when the day turns.
    while (
      noticeIndex < sortedNotices.length &&
      sortedNotices[noticeIndex].date <= uptoTimestamp
    ) {
      const notice = sortedNotices[noticeIndex];
      noticeIndex += 1;
      const dayStart = startOfDay(new Date(notice.date));
      if (dayStart !== lastDayStart) {
        rows.push({
          kind: "separator",
          label: threadDateLabel(notice.date, now),
          dayStart,
        });
        lastDayStart = dayStart;
      }
      rows.push({ kind: "notice", notice });
    }
  };
  for (const message of messages) {
    const rows: ThreadPrefixRow[] = [];
    // Notices at or before this message — `pushRows` walks the
    // shared cursor, so each notice lands exactly once, above the
    // first message at or after it.
    pushRows(rows, message.timestamp);
    const dayStart = startOfDay(new Date(message.timestamp));
    if (dayStart !== lastDayStart) {
      rows.push({
        kind: "separator",
        label: threadDateLabel(message.timestamp, now),
        dayStart,
      });
      lastDayStart = dayStart;
    }
    if (rows.length > 0) byMessageId.set(message.id, rows);
  }
  // Notices after the last message (or all of them, when the thread
  // has no messages) render after the flow, with their own day
  // separators.
  pushRows(trailing, Number.POSITIVE_INFINITY);
  return { byMessageId, trailing };
}
