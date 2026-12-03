/**
 * Sticker-pack chunk transfers in a thread (pure logic, unit
 * tested): a custom pack sent Relay-to-Relay travels as its zip
 * split into numbered chunk attachments
 * (`relay-sticker-pack-<transfer>-<i>-of-<n>.zippart`), one per
 * message — mobile's `StickerPackOffer.kt` is the twin.
 *
 * The thread collapses a transfer's chunk messages into ONE pack
 * bubble (the leader renders it, the rest render nothing) titled
 * with the pack's own name, with an "Add Stickers" install button
 * on the receiving side. Before this, every chunk rendered as a
 * hash-named file row that opened in other apps, with no way to
 * install the pack in Relay.
 *
 * The hub syncs the EFFECTIVE attachment metadata (original file
 * name, decrypted bytes on download), so chunk names are visible
 * here for encrypted packs too — no key handling on this side.
 */

/** One synced attachment, reduced to what transfer detection needs. */
export interface PackChunkAttachment {
  id: string;
  fileName: string | null;
  localPath: string | null;
  sizeBytes: number;
  isNote?: boolean;
}

/** One thread message, reduced to what transfer detection needs. */
export interface PackChunkMessage {
  id: string;
  body: string;
  isOutgoing: boolean;
  address?: string;
  /** The optimistic local attachment — a chunk message has none. */
  attachment?: unknown;
  replyToMessageId?: string | null;
  syncAttachments?: PackChunkAttachment[];
}

/** One present chunk of a pack transfer, with its carrying message. */
export interface StickerPackChunkPart {
  /** 1-based position in the zip. */
  index: number;
  messageId: string;
  attachment: PackChunkAttachment;
}

/** Every chunk of one pack-file transfer found in a thread. */
export interface StickerPackTransfer {
  transferId: string;
  incoming: boolean;
  /** Chunks the sender split the zip into. */
  total: number;
  /** The chunks present, in chunk order (a re-sent chunk's
   * latest copy wins its slot). */
  parts: StickerPackChunkPart[];
  /** The first chunk message chronologically — it renders the
   * one pack bubble. */
  leaderMessageId: string;
  /** The last chunk message chronologically — its time/status
   * rides the pack bubble. */
  lastMessageId: string;
  /** Every chunk has arrived — the zip can be reassembled. */
  complete: boolean;
}

/** One chunk message's place in its transfer. */
export interface StickerPackTransferEntry {
  transfer: StickerPackTransfer;
  isLeader: boolean;
}

/** Refuse absurd transfers (mobile's cap). */
export const STICKER_PACK_MAX_CHUNKS = 64;

const CHUNK_NAME =
  /^relay-sticker-pack-([0-9a-fA-F]{16,64})-(\d{1,3})-of-(\d{1,3})\.zippart$/;

/** Parses a chunk file name, or null when it is not a pack chunk. */
export function parseStickerPackChunk(
  fileName: string | null,
): { transferId: string; index: number; total: number } | null {
  if (fileName === null) return null;
  const match = CHUNK_NAME.exec(fileName.trim());
  if (match === null) return null;
  const index = Number(match[2]);
  const total = Number(match[3]);
  if (total < 1 || total > STICKER_PACK_MAX_CHUNKS || index < 1 || index > total) {
    return null;
  }
  return { transferId: match[1].toLowerCase(), index, total };
}

/**
 * All pack-file transfers in `messages` (oldest first), keyed by
 * chunk message id — every chunk message maps to its transfer
 * (including a re-sent duplicate, which hides like any member),
 * both directions: the sender's thread collapses into the same
 * friendly bubble the recipient sees, minus the install button.
 * Grouped per transfer + direction + sender, so a pack we sent
 * and the same pack sent back never merge, and two group members
 * sending packs at once stay apart.
 *
 * Only a message that IS a chunk collapses: blank body, no reply
 * quote, no local attachment, the chunk its sole synced
 * attachment (never a note attachment) — anything else renders
 * exactly as before.
 */
export function stickerPackTransfersByMessageId(
  messages: PackChunkMessage[],
): Map<string, StickerPackTransferEntry> {
  interface Accumulator {
    transferId: string;
    incoming: boolean;
    total: number;
    partsByIndex: Map<number, StickerPackChunkPart>;
    leaderMessageId: string;
    lastMessageId: string;
    messageIds: string[];
  }
  const byKey = new Map<string, Accumulator>();
  for (const message of messages) {
    const sole =
      message.syncAttachments !== undefined &&
      message.syncAttachments.length === 1
        ? message.syncAttachments[0]
        : null;
    if (
      sole === null ||
      sole.isNote === true ||
      message.body.trim() !== "" ||
      message.attachment !== undefined ||
      (message.replyToMessageId !== undefined &&
        message.replyToMessageId !== null)
    ) {
      continue;
    }
    const chunk = parseStickerPackChunk(sole.fileName);
    if (chunk === null) continue;
    const incoming = !message.isOutgoing;
    const key = `${chunk.transferId}|${incoming ? "in" : "out"}|${message.address ?? ""}`;
    let acc = byKey.get(key);
    if (acc === undefined) {
      acc = {
        transferId: chunk.transferId,
        incoming,
        total: chunk.total,
        partsByIndex: new Map(),
        leaderMessageId: message.id,
        lastMessageId: message.id,
        messageIds: [],
      };
      byKey.set(key, acc);
    }
    acc.partsByIndex.set(chunk.index, {
      index: chunk.index,
      messageId: message.id,
      attachment: sole,
    });
    acc.lastMessageId = message.id;
    acc.messageIds.push(message.id);
  }
  const byMessageId = new Map<string, StickerPackTransferEntry>();
  for (const acc of byKey.values()) {
    const parts = [...acc.partsByIndex.values()].sort(
      (a, b) => a.index - b.index,
    );
    const transfer: StickerPackTransfer = {
      transferId: acc.transferId,
      incoming: acc.incoming,
      total: acc.total,
      parts,
      leaderMessageId: acc.leaderMessageId,
      lastMessageId: acc.lastMessageId,
      complete:
        parts.length === acc.total &&
        parts.every((part, i) => part.index === i + 1),
    };
    for (const messageId of acc.messageIds) {
      byMessageId.set(messageId, {
        transfer,
        isLeader: messageId === acc.leaderMessageId,
      });
    }
  }
  return byMessageId;
}
