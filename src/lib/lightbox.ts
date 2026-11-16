/**
 * Lightbox helpers (pure — covered by `tests/lightbox.test.ts`):
 * the conversation's images + videos in message order (the prev/next
 * list), index navigation bounds, and the 1:1-conversation lookup the
 * forward picker uses (a contact with an existing 1:1 forwards into
 * it; without one, the forward creates it).
 */
import type { Conversation, Message, SyncAttachment } from "./types";
import { isStickerAttachment } from "./stickers";

/** One lightbox entry: a synced image/video attachment + its message. */
export interface LightboxItem {
  attachment: SyncAttachment;
  messageId: string;
}

/**
 * The conversation's images + videos, in message order — every
 * `image/*` and `video/*` sync attachment (GIFs included: they
 * animate natively in the lightbox's `<img>`). Audio and files are
 * not lightbox media (they keep opening in the system viewer).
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
 * list under the lightbox and close it.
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
    for (const attachment of message.syncAttachments ?? []) {
      if (
        attachment.mimeType.startsWith("image/") ||
        attachment.mimeType.startsWith("video/")
      ) {
        const pinned = pinId !== null && attachment.id === pinId;
        const sticker =
          !pinned &&
          (isStickerAttachment(attachment, message.body) ||
            (stickerIds?.has(attachment.id) ?? false));
        if (!sticker) items.push({ attachment, messageId: message.id });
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
