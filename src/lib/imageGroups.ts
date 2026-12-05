/**
 * Image grouping in the thread: 2+ consecutive image messages
 * (or one message carrying 2+ images) collapse into a stack with a
 * count pill; clicking expands them one-after-another. Pure logic —
 * ThreadView owns the rendering and the expanded state (reset on
 * conversation switch, so leaving a thread regroups).
 *
 * What counts as a groupable image message:
 *  - caption text does NOT break grouping: captioned images group
 *    always, and the group's captions ride along on the group
 *    (`captions`, in thread order) so ThreadView can render them as
 *    regular text bubbles below the stack — words are never hidden
 *    inside it. A reply quote or a reaction still breaks a run
 *    (grouping would hide them), as do decrypt-failed and failed
 *    sends;
 *  - every attachment is a still image: synced `image/*` that is
 *    not a sticker (metadata check + the caller's classified set),
 *    or a local optimistic photo. GIFs, stickers, video, audio and
 *    files never group — they keep their own bubbles;
 *  - consecutive members share direction and sender (a group thread
 *    interleaving two senders' photos stays separate runs), and a
 *    day change breaks the run (the date separator must stay
 *    visible between days).
 */
import { isStickerAttachment } from "./stickers";
import {
  chunkedMediaAttachment,
  chunkedMediaMimeType,
  stickerPackTransfersByMessageId,
  type StickerPackTransfer,
  type StickerPackTransferEntry,
} from "./stickerPackOffer";
import type { Message, SyncAttachment } from "./types";

/** One image inside a group: which message, and the attachment. */
export interface GroupedImage {
  messageId: string;
  /** The synced attachment, or null for a local optimistic photo. */
  attachment: SyncAttachment | null;
  /** Local photo URL (optimistic row), or null for synced. */
  localUrl: string | null;
  /**
   * Set when the image is a whole chunked HD photo: `attachment`
   * is the synthetic whole-file attachment (no localPath until
   * materialized — see chunkedMediaFile.ts).
   */
  chunkedTransfer?: StickerPackTransfer;
}

/** One member's caption text, carried on the group. */
export interface GroupedCaption {
  messageId: string;
  body: string;
}

export interface ImageGroup {
  /** Stable key: the leader (first) message id. */
  key: string;
  /** Member message ids in thread order (leader first). */
  messageIds: string[];
  /** Every image in the group, in thread order. */
  images: GroupedImage[];
  /** Total image count (the pill reads this, even past 3). */
  count: number;
  /**
   * Member captions in thread order (empty when none). Rendered as
   * regular text bubbles below the stack — a joined caption bar is
   * only for a single, ungrouped image.
   */
  captions: GroupedCaption[];
  /**
   * The last member's message id. With chunked HD members the
   * member ids are not contiguous in the thread (hidden chunk
   * messages sit between them), so the last member is named
   * outright instead of derived from `messageIds.length`.
   */
  lastMessageId: string;
}

/** The stack shows at most this many layers; the rest hide. */
export const MAX_STACK_LAYERS = 3;

/** The count pill's label: "2 Photos", "5 Photos". */
export function imageGroupLabel(count: number): string {
  return `${count} Photos`;
}

/**
 * The images of one message when it is groupable, else null.
 * `stickerIds` is App's classified-sticker set (a synced image the
 * thread already knows is a sticker never groups).
 */
export function groupableImages(
  message: Message,
  stickerIds: ReadonlySet<string>,
): GroupedImage[] | null {
  if (message.decryptFailed) return null;
  // Captions group too (see the header): the body rides on the
  // group, it does not break the run.
  if (message.replyTo) return null;
  if (message.reaction) return null;
  if (message.status === "failed" || message.sendError) return null;
  const synced = message.syncAttachments ?? [];
  if (synced.length > 0) {
    // A reconciled row carries no local attachment; if both somehow
    // ride along, the synced set is the truth.
    const images: GroupedImage[] = [];
    for (const attachment of synced) {
      if (!attachment.mimeType.startsWith("image/")) return null;
      if (attachment.mimeType === "image/gif") return null;
      if (stickerIds.has(attachment.id)) return null;
      if (isStickerAttachment(attachment, message.body)) return null;
      images.push({
        messageId: message.id,
        attachment,
        localUrl: null,
      });
    }
    return images;
  }
  if (message.attachment?.kind === "photo") {
    return [
      {
        messageId: message.id,
        attachment: null,
        localUrl: message.attachment.url,
      },
    ];
  }
  return null;
}

function sameDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

/**
 * Group consecutive groupable image messages. A run becomes a
 * group only when it holds 2+ images total (two single-image
 * messages, or one multi-image message). `breakBefore` holds
 * message ids that must start a fresh run (e.g. an E2E notice pill
 * renders above them — grouping across it would bury the notice).
 *
 * Returns a map from every member message id to its group; the
 * leader is `group.messageIds[0]`.
 */
export function computeImageGroups(
  messages: readonly Message[],
  stickerIds: ReadonlySet<string>,
  breakBefore: ReadonlySet<string> = new Set(),
  transfers?: ReadonlyMap<string, StickerPackTransferEntry>,
): Map<string, ImageGroup> {
  const byMessageId = new Map<string, ImageGroup>();
  // Chunked HD photos group like normal photos (Kristin
  // 2026-12-04: sent HD images did not group, non-HD did). The
  // caller passes transfers computed over the FULL thread (a
  // transfer sliced by the render window still knows its
  // chunks); without it they are derived from `messages`.
  const transferByMessageId =
    transfers ?? stickerPackTransfersByMessageId([...messages]);
  let run: {
    message: Message;
    images: GroupedImage[];
    chunkMessageIds: string[];
    caption: string;
  }[] = [];

  const flush = () => {
    const images = run.flatMap((entry) => entry.images);
    if (images.length >= 2 && run.length > 0) {
      const group: ImageGroup = {
        key: run[0].message.id,
        messageIds: run.map((entry) => entry.message.id),
        images,
        count: images.length,
        captions: run
          .filter((entry) => entry.caption.trim() !== "")
          .map((entry) => ({
            messageId: entry.message.id,
            body: entry.caption,
          })),
        lastMessageId: run[run.length - 1].message.id,
      };
      for (const entry of run) {
        byMessageId.set(entry.message.id, group);
        // Every chunk message maps to the group too, so the
        // tail-arrival animation sees an HD photo joining.
        for (const id of entry.chunkMessageIds) byMessageId.set(id, group);
      }
    }
    run = [];
  };

  const seenTransfers = new Set<string>();
  for (const message of messages) {
    const entry = transferByMessageId.get(message.id);
    let images: GroupedImage[] | null;
    let chunkMessageIds: string[] = [];
    let caption = message.body;
    if (entry !== undefined) {
      // Only the first chunk message in view represents the
      // transfer; the rest render nothing and must not break
      // the run (they are hidden between visible bubbles).
      if (seenTransfers.has(entry.transfer.transferId)) continue;
      seenTransfers.add(entry.transfer.transferId);
      const transfer = entry.transfer;
      chunkMessageIds = transfer.parts.map((part) => part.messageId);
      caption = transfer.caption;
      const mimeType = chunkedMediaMimeType(transfer.extension);
      images =
        transfer.kind === "media" &&
        transfer.complete &&
        !transfer.decryptFailed &&
        mimeType.startsWith("image/") &&
        mimeType !== "image/gif" &&
        !message.decryptFailed &&
        !message.replyTo &&
        !message.reaction &&
        message.status !== "failed" &&
        !message.sendError
          ? [
              {
                messageId: message.id,
                attachment: chunkedMediaAttachment(transfer),
                localUrl: null,
                chunkedTransfer: transfer,
              },
            ]
          : null;
    } else {
      images = groupableImages(message, stickerIds);
    }
    if (images === null) {
      flush();
      continue;
    }
    const prev = run[run.length - 1]?.message;
    if (
      prev !== undefined &&
      (breakBefore.has(message.id) ||
        prev.isOutgoing !== message.isOutgoing ||
        (prev.address ?? "") !== (message.address ?? "") ||
        !sameDay(prev.timestamp, message.timestamp))
    ) {
      flush();
    }
    run.push({ message, images, chunkMessageIds, caption });
  }
  flush();
  return byMessageId;
}
