/**
 * Group sender runs (desktop — the mobile round-73 avatar rule + the
 * round-61 name rule, ported): in a group thread, the sender's name
 * shows only on the FIRST message of a consecutive run from that
 * sender, and the sender's avatar only on the LAST. A run is a
 * maximal run of consecutive INCOMING bubbles from the same address.
 * Outgoing messages are the user's own (no avatar, no name) and
 * break a run; a decrypt-failed message renders as a centered notice
 * row, not a bubble, so it breaks a run too — the bubbles on either
 * side each get their name/avatar treatment as if starting / ending
 * a run. 1:1 threads never take part; the caller gates on
 * `conversation?.isGroup`.
 *
 * The caller passes the RENDERED window (`windowedMessages`) and the
 * row's index in it: the window is a slice, so the "next" message
 * for the last visible row (or the "previous" for the first) may sit
 * outside it — a missing neighbour counts as a run boundary, which
 * is correct: there is no next visible message to compare against.
 * Day separators / E2E notice pills are prefix rows, not messages,
 * so adjacent messages in the array are truly adjacent bubbles.
 *
 * Pure function, no DOM — the component decides the run flags per row.
 */

/** The three message fields a run depends on. */
export interface GroupRunMessage {
  address?: string;
  isOutgoing: boolean;
  decryptFailed?: boolean;
}

export interface GroupRunFlags {
  firstInRun: boolean;
  lastInRun: boolean;
}

export function groupRunFlags(
  messages: readonly GroupRunMessage[],
  index: number,
): GroupRunFlags {
  const message = messages[index];
  if (message === undefined) return { firstInRun: false, lastInRun: false };
  // Only an incoming bubble from a named address takes part in a run.
  if (
    message.isOutgoing ||
    message.decryptFailed ||
    message.address === undefined ||
    message.address === ""
  ) {
    return { firstInRun: false, lastInRun: false };
  }
  const sameSender = (other: GroupRunMessage | undefined): boolean =>
    other !== undefined &&
    !other.isOutgoing &&
    !other.decryptFailed &&
    other.address !== undefined &&
    other.address !== "" &&
    other.address === message.address;
  return {
    firstInRun: !sameSender(messages[index - 1]),
    lastInRun: !sameSender(messages[index + 1]),
  };
}
