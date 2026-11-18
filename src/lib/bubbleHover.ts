import type { Message } from "./types";

/**
 * Which hover actions a bubble shows. Pure, so the rules are testable
 * without mounting the thread (see tests/bubbleHover.test.ts).
 */
export interface HoverActions {
  /** The strip renders at all. */
  showRow: boolean;
  /** Copy — own messages with text to copy. */
  showCopy: boolean;
  /** React — other people's messages with a phone id to react to. */
  showReact: boolean;
}

/**
 * The hover strip's visibility rules (the 3-dots menu button always
 * shows while the strip does — it opens the same popup the bubble
 * click opens, so it needs no separate flag).
 *
 * - Hidden while the message is still sending: it has no phone id
 *   yet, so there is nothing to react to, reply to, or pin — the
 *   bubble click does nothing then either. The strip appears once
 *   the ack lands.
 * - Copy only when there is text to copy — the bubble menu's Copy
 *   item uses the same rule (a caption-less media message has no
 *   Copy anywhere).
 * - React only with a phone id: a `local-` row (a failed send from
 *   this session) has none yet, so the phone could not match the
 *   reaction. Incoming messages never carry `local-` ids — the
 *   guard is defence, mirroring the menu's reaction-row guard.
 */
export function hoverActionsFor(
  message: Pick<Message, "id" | "status" | "isOutgoing" | "body">,
): HoverActions {
  const sending =
    message.id.startsWith("local-") && message.status === "sending";
  if (sending) {
    return { showRow: false, showCopy: false, showReact: false };
  }
  return {
    showRow: true,
    showCopy: message.isOutgoing && message.body.trim().length > 0,
    showReact: !message.isOutgoing && !message.id.startsWith("local-"),
  };
}
