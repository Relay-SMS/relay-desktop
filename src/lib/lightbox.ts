/**
 * Lightbox helpers (pure — covered by `tests/lightbox.test.ts`):
 * the conversation's images + videos in message order (the prev/next
 * list), index navigation bounds, and the 1:1-conversation lookup the
 * forward picker uses (a contact with an existing 1:1 forwards into
 * it; without one, the forward creates it).
 */
import type { Conversation, Message, SyncAttachment } from "./types";
import {
  chunkedMediaAttachment,
  parseChunkName,
  stickerPackTransfersByMessageId,
  type StickerPackTransfer,
} from "./stickerPackOffer";
import { isStickerAttachment } from "./stickers";
import { isEmojiOnlyMessage } from "./twemoji";

/** One lightbox entry: a synced image/video attachment + its message. */
export interface LightboxItem {
  attachment: SyncAttachment;
  messageId: string;
  /**
   * Set when the item is a whole chunked HD photo/video: the
   * attachment is synthetic (no cached file) and the lightbox
   * materializes the reassembled file from these chunks on view.
   */
  chunkedTransfer?: StickerPackTransfer;
  /** The message body is empty (or emoji-only) — the sticker check's text arm. */
  noText: boolean;
}

/**
 * A MIME type the lightbox shows: images and videos — EXCEPT GIFs.
 * GIFs play inline in the thread and never enter the lightbox
 * rotation (the same exact `image/gif` exclusion the Photos tab
 * uses). Audio and files are not lightbox media either (they keep
 * opening in the system viewer).
 *
 * This is the gate `openLightbox` in App.tsx uses too, so the tap
 * path and the list can't disagree about what opens.
 */
export function isLightboxMimeType(mimeType: string): boolean {
  if (mimeType === "image/gif") return false;
  return mimeType.startsWith("image/") || mimeType.startsWith("video/");
}

/**
 * The conversation's images + videos, in message order — every
 * lightbox MIME type (`isLightboxMimeType`), so GIFs are out: they
 * animate inline in the thread and must not appear in the
 * prev/next rotation.
 *
 * This is the SAME list the Photos/Videos tabs show — the lightbox
 * opens on the tapped item and its prev/next walks this list, so a
 * fix to the list (e.g. sticker exclusion) fixes both places.
 *
 * Stickers are excluded two ways: the metadata heuristic
 * (`isStickerAttachment` — filename or synced 512x512 dimensions)
 * and the `stickerIds` set of attachments classified after download
 * (the phone stores width/height NULL, so the dimensions arm only
 * fires once the downloaded file is measured). `pinId` keeps the
 * currently open item in the list even if it classifies as a
 * sticker mid-view — otherwise the open item would vanish from the
 * list under the lightbox and close it. The pin rescues stickers
 * only: the MIME gate runs first, so a pinned GIF still can't
 * re-enter the list.
 */
export function lightboxItems(
  messages: Message[],
  options: {
    stickerIds?: ReadonlySet<string>;
    pinId?: string | null;
  } = {},
): LightboxItem[] {
  const { stickerIds, pinId } = options;
  const items: LightboxItem[] = [];
  // Chunked HD media: one synthetic item per complete transfer at
  // its leader message; the chunk attachments themselves never
  // enter the rotation (Kristin 2026-12-04 — HD photos/videos
  // tapped in the thread opened nothing and were missing here).
  const transfers = stickerPackTransfersByMessageId(messages);
  for (const message of messages) {
    const entry = transfers.get(message.id);
    if (
      entry !== undefined &&
      entry.isLeader &&
      entry.transfer.kind === "media" &&
      entry.transfer.complete &&
      !entry.transfer.decryptFailed
    ) {
      const attachment = chunkedMediaAttachment(entry.transfer);
      if (isLightboxMimeType(attachment.mimeType)) {
        items.push({
          attachment,
          messageId: message.id,
          noText: false,
          chunkedTransfer: entry.transfer,
        });
      }
    }
    const noText =
      message.body.trim() === "" || isEmojiOnlyMessage(message.body);
    for (const attachment of message.syncAttachments ?? []) {
      if (parseChunkName(attachment.fileName) !== null) continue;
      if (isLightboxMimeType(attachment.mimeType)) {
        const pinned = pinId !== null && attachment.id === pinId;
        // Round 36: a note photo is a photo, never a sticker — and
        // the MMS `stickerIds` set keys on RAW ids, which collide
        // with note attachment ids, so the check must not run for
        // note attachments at all.
        const sticker =
          !pinned &&
          !attachment.isNote &&
          (isStickerAttachment(attachment, message.body) ||
            (stickerIds?.has(attachment.id) ?? false));
        if (!sticker)
          items.push({ attachment, messageId: message.id, noText });
      }
    }
  }
  return items;
}

/** Clamp a lightbox index into [0, count). An empty list clamps to 0. */
export function clampLightboxIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(Math.max(index, 0), count - 1);
}

/**
 * The CSS size for a runtime video's STAGE, from the probe's video
 * dimensions (the canvas fills the stage exactly). A canvas's CSS
 * box defaults to its backing-store size (a 176×144 clip renders
 * at 176×144 px), and max-width/max-height only constrain — so the
 * box is sized UP to fill the stage like the `<video>` element:
 * the full stage height times the aspect ratio, aspect preserved.
 * The stage height is the `--lightbox-stage-height` custom
 * property on the card, so the canvas and the stage can never
 * disagree (a short viewport caps both together). The controls bar
 * overlays the video's bottom edge, so no height is reserved for
 * it below the video.
 *
 * The width is a plain `calc(...)`, NOT `min(100%, ...)` — the
 * size is explicit on the stage (see `.lightbox-runtime-stage` in
 * theme.css): shrink-wrapping the stage around the canvas did NOT
 * hold in the webview (the stage came out full-width, a portrait
 * video sat off to its left, and the controls bar stretched across
 * the whole stage — proven 2026-11-19), and a percentage width on
 * the canvas would be circular against a shrink-wrapped stage (a
 * low-res clip renders tiny — proven 2026-11-18: a 3GP showed at
 * native size in the middle of the lightbox). A definite calc
 * length breaks the circle, and the stage's CSS (`max-width:
 * calc(100% - 144px)` / `max-height: var(--lightbox-stage-height)`)
 * is the clamp when the video is wider than the viewport.
 * Upscaling a tiny source looks soft — inherent to the source
 * resolution, not a bug; nothing here sharpens it. Invalid
 * dimensions return no style (the stage collapses; the runtime
 * errors out and the system-player fallback shows instead).
 */
export function runtimeCanvasStyle(
  videoWidth: number,
  videoHeight: number,
): { width: string; aspectRatio: string } | Record<string, never> {
  if (
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return {};
  }
  // Four decimals keep the calc tidy (176/144 → 1.2222); the rounding
  // error is a fraction of a pixel at any stage size.
  const ratio = Math.round((videoWidth / videoHeight) * 10000) / 10000;
  return {
    width: `calc(var(--lightbox-stage-height) * ${ratio})`,
    aspectRatio: `${videoWidth} / ${videoHeight}`,
  };
}

/** The previous index, or null at the first item (arrow disabled). */
export function prevLightboxIndex(index: number): number | null {
  return index > 0 ? index - 1 : null;
}

/** The next index, or null at the last item (arrow disabled). */
export function nextLightboxIndex(index: number, count: number): number | null {
  return index < count - 1 ? index + 1 : null;
}

/**
 * The existing 1:1 conversation with `address`, if any — the forward
 * picker sends into it instead of creating a duplicate. Matches on
 * the conversation's addresses (or its phone number) by exact
 * normalized form, with the NANP 10-digit-suffix fallback (a contact
 * saved without +1 still matches a thread filed with it, and vice
 * versa — the same fallback the directory lookup uses).
 */
export function findDirectConversation(
  conversations: Conversation[],
  address: string,
): Conversation | null {
  const needle = digitsOf(address);
  if (needle === "") return null;
  for (const conversation of conversations) {
    if (conversation.isGroup) continue;
    const addresses = [
      ...(conversation.addresses ?? []),
      ...(conversation.phoneNumber !== undefined
        ? [conversation.phoneNumber]
        : []),
    ];
    for (const candidate of addresses) {
      if (sameNumber(digitsOf(candidate), needle)) {
        return conversation;
      }
    }
  }
  return null;
}

/** Digits only (a leading + is not a digit, so it drops out too). */
function digitsOf(value: string): string {
  return value.replace(/\D/g, "");
}

/**
 * Same number: exact digit match, or the same 10-digit NANP suffix
 * (an 11-digit number starting with 1 matches its last 10 digits).
 * Short codes (under 10 digits) match exactly only — a suffix match
 * there could confuse two different short codes.
 */
function sameNumber(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 10 || b.length < 10) return false;
  return a.slice(-10) === b.slice(-10);
}
