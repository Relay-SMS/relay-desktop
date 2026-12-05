/**
 * E2E edit / delete-for-everyone eligibility + conversation-preview
 * recomputation (desktop parity with mobile).
 *
 * Only the user's OWN encrypted TEXT messages that carry the hub's
 * `e2e_message_id` can be edited or deleted for everyone — the hub
 * validates the same rule, this is the UI gate so the menu never
 * offers an action the hub would refuse. Plain SMS/MMS, incoming
 * messages, undecryptable placeholders, and anything with an
 * attachment (a caption edit is not a text edit) are excluded.
 * Delete-for-me has no such gate: any synced message can leave the
 * user's own devices.
 */
import type { Message } from "./types";

/** Which devices a delete applies to (`delete_message` wire scope). */
export type DeleteMessageScope = "me" | "everyone";

/** True when this message can be edited / deleted for everyone. */
export function canEditOrDeleteForEveryone(message: Message): boolean {
  return (
    message.isOutgoing &&
    message.encrypted === true &&
    message.decryptFailed !== true &&
    typeof message.e2eMessageId === "string" &&
    message.e2eMessageId !== "" &&
    message.body.trim() !== "" &&
    message.attachment === undefined &&
    (message.syncAttachments === undefined ||
      message.syncAttachments.length === 0) &&
    !message.id.startsWith("local-")
  );
}

/** The one-line preview text for a message (body, else a media label). */
export function messagePreviewText(message: Message): string {
  if (message.body.trim() !== "") return message.body;
  if (message.decryptFailed) return "This message couldn't be decrypted.";
  const attachment = message.syncAttachments?.[0];
  if (attachment !== undefined) {
    if (attachment.mimeType.startsWith("image/")) return "Photo";
    if (attachment.mimeType.startsWith("video/")) return "Video";
    if (attachment.mimeType.startsWith("audio/")) return "Voice message";
    return attachment.fileName ?? "File";
  }
  if (message.attachment !== undefined) {
    return message.attachment.kind === "gif"
      ? "GIF"
      : message.attachment.kind === "sticker"
        ? "Sticker"
        : message.attachment.kind === "photo"
          ? "Photo"
          : (message.attachment.title ?? "File");
  }
  return "";
}

/**
 * The conversation preview after `changed` was edited or deleted,
 * recomputed from the messages still held locally — or null when the
 * preview cannot be affected (the changed message is not the latest
 * one held and the stored preview is not its old body). The hub's
 * `conversation_updated` echo stays authoritative and overwrites
 * this; the local recompute only stops a deleted/edited text from
 * lingering in the list (and in list search, which reads the
 * preview) until that echo lands. `messages` is the thread AFTER
 * the change (edited body in place, deleted row removed).
 */
export function previewAfterMessageChange(
  messages: Message[],
  changed: { timestamp: number; previousBody: string },
  currentPreview: string,
  currentPreviewAt: number,
): { lastMessage: string; lastMessageAt: number } | null {
  const latest = messages.reduce<Message | null>(
    (best, m) =>
      best === null ||
      m.timestamp > best.timestamp ||
      (m.timestamp === best.timestamp &&
        m.id.localeCompare(best.id, undefined, { numeric: true }) > 0)
        ? m
        : best,
    null,
  );
  const changedWasLatest =
    changed.timestamp >= currentPreviewAt ||
    (changed.previousBody !== "" && currentPreview === changed.previousBody);
  if (!changedWasLatest) return null;
  if (latest === null) {
    // Nothing held locally to preview (a `new_only` cache, or the
    // last message went): clear the text, keep the time so the row
    // does not sink before the hub's echo corrects both.
    return { lastMessage: "", lastMessageAt: currentPreviewAt };
  }
  return {
    lastMessage: messagePreviewText(latest),
    lastMessageAt: latest.timestamp,
  };
}
