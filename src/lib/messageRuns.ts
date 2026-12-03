/**
 * Message timestamp runs (desktop — the mobile round-73 timestamp
 * rule, ported): the bubble's time shows only on the LAST message
 * of a consecutive run from the same sender. Before this, desktop
 * printed the time on EVERY bubble unconditionally, so a burst of
 * two messages at 9:30 PM showed "9:30 PM" twice while mobile
 * showed it once, on the last bubble of the run.
 *
 * A run is a maximal run of consecutive bubbles from the same
 * sender in the same direction on the same calendar day with no
 * gap over `BURST_GAP_MS` between neighbours. A run breaks on:
 * direction change, sender change, day change (via `startOfDay`),
 * or a gap over 60 s — the unified rule both platforms now share
 * (mobile's run rule gained the day + gap breaks in its round-73
 * fix; desktop's gains the rule itself here). A decrypt-failed
 * message renders as a centered notice row, not a bubble, so it
 * breaks a run too — the bubbles on either side each end / start
 * a run as if nothing followed / preceded them.
 *
 * The caller passes the message and its NEXT neighbour in the
 * RENDERED window (`windowedMessages`): the window is a slice, so
 * the "next" message for the last visible row may sit outside it
 * — a missing neighbour counts as a run boundary, which is
 * correct: there is no next visible message to compare against.
 * Day separators / E2E notice pills are prefix rows, not messages,
 * so adjacent messages in the array are truly adjacent bubbles.
 *
 * Pure function, no DOM — the component decides per row whether
 * the time shows. The Read / live-Read replacement is untouched:
 * the last outgoing message is always the last of its run (any
 * next message is incoming or absent), so "Read" still replaces
 * the time on it exactly as before.
 */

import { startOfDay } from "./dateGroups";

/** Two bubbles more than this far apart are separate runs. */
export const BURST_GAP_MS = 60_000;

/** The message fields a run depends on. */
export interface RunMessage {
  address?: string;
  isOutgoing: boolean;
  timestamp: number;
  decryptFailed?: boolean;
}

/**
 * Whether `message` is the last bubble of its run — i.e. whether
 * the next message in the rendered window (`next`, undefined at
 * the window edge) starts a new run. A missing neighbour is a run
 * boundary, so the message ends its run.
 */
export function isLastOfRun(
  message: RunMessage,
  next: RunMessage | undefined,
): boolean {
  if (next === undefined) return true;
  // A decrypt-failed notice row is not a bubble: it breaks the run.
  if (next.decryptFailed) return true;
  // Direction change ends a run.
  if (next.isOutgoing !== message.isOutgoing) return true;
  // Sender change ends a run. (Both addresses undefined — e.g. two
  // consecutive outgoing bubbles — counts as the same sender.)
  if (next.address !== message.address) return true;
  // Day change ends a run — the day separator sits between them.
  if (
    startOfDay(new Date(next.timestamp)) !==
    startOfDay(new Date(message.timestamp))
  ) {
    return true;
  }
  // A gap over the burst window ends a run.
  if (next.timestamp - message.timestamp > BURST_GAP_MS) return true;
  return false;
}

/**
 * Whether a collapsed photo stack carries the run timestamp: the
 * stack stands for its LAST photo, so the run rule is judged from
 * that photo against the first message AFTER the whole group — a
 * same-sender text/emoji right after the stack takes the time,
 * and the stack pill shows none (Kristin 2026-12-02, mobile
 * parity).
 */
export function isImageGroupLastOfRun(
  groupLast: RunMessage,
  nextAfterGroup: RunMessage | undefined,
): boolean {
  return isLastOfRun(groupLast, nextAfterGroup);
}
