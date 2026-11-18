/**
 * Lightbox helpers (pure — covered by `tests/lightbox.test.ts`):
 * the conversation's images + videos in message order (the prev/next
 * list), index navigation bounds, and the 1:1-conversation lookup the
 * forward picker uses (a contact with an existing 1:1 forwards into
 * it; without one, the forward creates it).
 */
import type { Conversation, Message, SyncAttachment } from "./types";
import { isStickerAttachment } from "./stickers";
import { isEmojiOnlyMessage } from "./twemoji";

/** One lightbox entry: a synced image/video attachment + its message. */
export interface LightboxItem {
  attachment: SyncAttachment;
  messageId: string;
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
  for (const message of messages) {
    const noText =
      message.body.trim() === "" || isEmojiOnlyMessage(message.body);
    for (const attachment of message.syncAttachments ?? []) {
      if (isLightboxMimeType(attachment.mimeType)) {
        const pinned = pinId !== null && attachment.id === pinId;
        const sticker =
          !pinned &&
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
 * The CSS size for a runtime video's canvas, from the probe's video
 * dimensions. A canvas's CSS box defaults to its backing-store size
 * (a 176×144 clip renders at 176×144 px), and max-width/max-height
 * only constrain — so the box is sized UP to fill the stage like
 * the `<video>` element: as wide as the stage allows, never taller
 * than the stage minus the controls bar (40px bar + 8px gap — the
 * same 48px the spinner inset uses in theme.css), aspect ratio
 * preserved. The stage height is the `--lightbox-stage-height`
 * custom property on the card, so the canvas and the stage can
 * never disagree (a short viewport caps both together). Upscaling
 * a tiny source looks soft — inherent to the source resolution,
 * not a bug; nothing here sharpens it. Invalid dimensions return
 * no style (the CSS fallback sizes the canvas instead).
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
    width: `min(100%, calc((var(--lightbox-stage-height) - 48px) * ${ratio}))`,
    aspectRatio: `${videoWidth} / ${videoHeight}`,
  };
}

/**
 * The CSS width for a runtime video's controls bar, from the same
 * probe dimensions `runtimeCanvasStyle` sizes the canvas from — so
 * the bar tracks the canvas's rendered width instead of spanning
 * the full card (`.lightbox-runtime` centres it under the canvas).
 * The bar is the canvas width minus 12px per side: min() distributes
 * over the subtraction, so each branch of the canvas formula loses
 * 24px. The inset keeps the bar clear of the prev/next arrows at
 * the stage edges. A narrow portrait video is floored by the
 * `min-width` on `.lightbox-runtime-controls` in theme.css, not
 * here. Invalid dimensions return no style (the CSS fallback keeps
 * the bar full-width, as before).
 */
export function runtimeControlsStyle(
  videoWidth: number,
  videoHeight: number,
): { width: string } | Record<string, never> {
  if (
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return {};
  }
  const ratio = Math.round((videoWidth / videoHeight) * 10000) / 10000;
  return {
    width: `min(calc(100% - 24px), calc((var(--lightbox-stage-height) - 48px) * ${ratio} - 24px))`,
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
