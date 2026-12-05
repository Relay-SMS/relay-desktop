/**
 * The detail pane's media tabs (Photos / Videos / Files): the pure
 * collection of a tab's attachments from the conversation's
 * messages, newest first. Extracted from `DetailMediaContent` in
 * `src/components/DetailPane.tsx` so the tab membership rules are
 * unit-testable (the component itself needs React and is
 * device-verified) — the same split as `lightboxItems` in
 * `src/lib/lightbox.ts`.
 */
import {
  chunkedMediaAttachment,
  chunkedMediaMimeType,
  parseChunkName,
  stickerPackTransfersByMessageId,
  type StickerPackTransfer,
} from "./stickerPackOffer";
import { isStickerAttachment } from "./stickers";
import type { Message, SyncAttachment } from "./types";
import { isEmojiOnlyMessage } from "./twemoji";

export type DetailMediaTab = "photos" | "videos" | "files";

export type DetailMediaItem = {
  attachment: SyncAttachment;
  date: number;
  /**
   * Set when the item is a whole chunked HD photo/video: the
   * attachment is synthetic (no cached file) and the tile
   * materializes the reassembled file from these chunks when it
   * nears the viewport.
   */
  chunkedTransfer?: StickerPackTransfer;
  /** The message body is empty (or emoji-only) — the sticker check's text arm. */
  noText: boolean;
};

/**
 * Round 60 — the undecryptable-ciphertext filename: `relay-media-<16
 * lowercase hex>.bin` is the encrypted-MMS ciphertext part, exposed
 * under its raw name only when the media key never arrived or was
 * pruned (the phone's `E2eMediaKeyMessage` — the id is the 16-hex
 * file id). With a key the phone maps the original name/mime/size
 * instead, so this name means "undecryptable here": the row hides
 * from the media tabs (Kristin's call — "no point in showing if we
 * can't access them, feels like a glitch"), the message stays in the
 * thread with its failed placeholder, and the row reappears under
 * its real name if the key later arrives (the phone re-sends the
 * message with the original metadata). Exact match only — a real
 * file that merely starts with the prefix is not hidden.
 */
export const UNDECRYPTABLE_MEDIA_NAME_REGEX =
  /^relay-media-[0-9a-f]{16}\.bin$/;

/** True when the attachment is undecryptable ciphertext (see above). */
export function isUndecryptableMedia(attachment: SyncAttachment): boolean {
  return (
    attachment.fileName !== null &&
    UNDECRYPTABLE_MEDIA_NAME_REGEX.test(attachment.fileName)
  );
}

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
  // Chunked HD media: one synthetic item per complete transfer
  // (Photos for an HD image, Videos for an HD video — Kristin
  // 2026-12-04, they were missing from both tabs); the chunk
  // attachments themselves appear in NO tab.
  const transfers = stickerPackTransfersByMessageId([...messages]);
  for (const message of messages) {
    const entry = transfers.get(message.id);
    if (
      entry !== undefined &&
      entry.isLeader &&
      entry.transfer.kind === "media" &&
      entry.transfer.complete &&
      !entry.transfer.decryptFailed
    ) {
      const mimeType = chunkedMediaMimeType(entry.transfer.extension);
      const wanted =
        (tab === "photos" &&
          mimeType.startsWith("image/") &&
          mimeType !== "image/gif") ||
        (tab === "videos" && mimeType.startsWith("video/"));
      if (wanted) {
        collected.push({
          attachment: chunkedMediaAttachment(entry.transfer),
          date: message.timestamp,
          noText: false,
          chunkedTransfer: entry.transfer,
        });
      }
    }
    for (const attachment of message.syncAttachments ?? []) {
      if (parseChunkName(attachment.fileName) !== null) continue;
      // Round 60 — undecryptable ciphertext hides from every media
      // tab (see isUndecryptableMedia): the row is a dead download
      // that only reads as a glitch. The message itself stays in
      // the thread.
      if (isUndecryptableMedia(attachment)) continue;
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
