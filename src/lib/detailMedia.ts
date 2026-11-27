/**
 * The detail pane's media tabs (Photos / Videos / Files): the pure
 * collection of a tab's attachments from the conversation's
 * messages, newest first. Extracted from `DetailMediaContent` in
 * `src/components/DetailPane.tsx` so the tab membership rules are
 * unit-testable (the component itself needs React and is
 * device-verified) — the same split as `lightboxItems` in
 * `src/lib/lightbox.ts`.
 */
import { isStickerAttachment } from "./stickers";
import type { Message, SyncAttachment } from "./types";
import { isEmojiOnlyMessage } from "./twemoji";

export type DetailMediaTab = "photos" | "videos" | "files";

export type DetailMediaItem = {
  attachment: SyncAttachment;
  date: number;
  /** The message body is empty (or emoji-only) — the sticker check's text arm. */
  noText: boolean;
};

/**
 * Collect one tab's items from the conversation's messages, newest
 * first. Photos: image/* except GIFs and stickers. Videos:
 * video/*. Files: everything else — image and video excluded.
 *
 * Round 59 — the Files branch NO LONGER filters on `sizeBytes`:
 * it used to hide every attachment with `sizeBytes <= 0` ("a 0-byte
 * file has no bytes to open"), but a size of 0 in synced metadata
 * means "unknown", not empty — the phone's MMS import stores
 * `sizeBytes = 0` for every imported part (see
 * `ConversationMirror.bulkImportMmsFromTelephony`), so every
 * RECEIVED file, voice message included, synced with size 0 and
 * the Files tab showed its empty state while the thread played the
 * voice messages fine (the player never needs `sizeBytes`). Only a
 * download attempt that confirms 0 bytes is genuinely empty, and
 * that state (`empty` in `SyncAttachmentView`) lives in the thread
 * view, not in this tab's data — so there is no size signal here
 * that can tell "empty" from "unknown", and the tab must not hide
 * on size at all. A genuinely empty file still shows as a row; its
 * open/download attempt reports the empty state then.
 */
export function collectDetailMediaItems(
  messages: readonly Message[],
  tab: DetailMediaTab,
  stickerIds: ReadonlySet<string>,
): DetailMediaItem[] {
  const collected: DetailMediaItem[] = [];
  for (const message of messages) {
    for (const attachment of message.syncAttachments ?? []) {
      const isPhoto = attachment.mimeType.startsWith("image/");
      const isVideo = attachment.mimeType.startsWith("video/");
      if (tab === "photos") {
        if (!isPhoto) continue;
        // Photos only: GIFs and stickers live in the thread, not
        // here. GIFs are exact (image/gif); stickers are the
        // heuristic above, plus the downloaded-file dimensions
        // (stickerIds — the metadata arms can't see incoming
        // stickers at all). Note photos are never stickers — and
        // the sticker set keys on RAW ids, which collide with
        // note-attachment ids, so the check skips note photos
        // entirely (an MMS sticker id "3" must not hide a note
        // photo id "3").
        if (attachment.mimeType === "image/gif") continue;
        if (!attachment.isNote) {
          if (isStickerAttachment(attachment, message.body)) continue;
          if (stickerIds.has(attachment.id)) continue;
        }
      }
      if (tab === "videos" && !isVideo) continue;
      if (tab === "files") {
        if (isPhoto || isVideo) continue;
      }
      collected.push({
        attachment,
        date: message.timestamp,
        noText:
          message.body.trim().length === 0 ||
          isEmojiOnlyMessage(message.body),
      });
    }
  }
  collected.sort((a, b) => b.date - a.date);
  return collected;
}
