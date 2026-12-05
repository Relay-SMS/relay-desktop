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
  thumbBase64?: string | null;
  isNote?: boolean;
}

/** One thread message, reduced to what transfer detection needs. */
export interface PackChunkMessage {
  id: string;
  body: string;
  isOutgoing: boolean;
  /** Epoch ms of this chunk message (expiry clock). */
  timestamp?: number;
  /** This chunk could not be decrypted by the hub. */
  decryptFailed?: boolean;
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
  /** Timestamp of the last named chunk message chronologically
   * (0 when unknown) — the receiving-card expiry clock. A late
   * chunk moves it forward and revives an expired card. */
  lastMessageTimestamp: number;
  /** Any present chunk message failed decryption. */
  decryptFailed: boolean;
  /** pack = sticker pack zip; sticker = one chunked sticker; media = HD photo/video. */
  kind: "pack" | "sticker" | "media";
  /** Sticker/media extension (webp/png/tgs/jpg/mp4/…), null for packs. */
  extension: string | null;
  /** Caption from the leader chunk (HD media), else "". */
  caption: string;
  thumbBase64: string | null;
}

/** One chunk message's place in its transfer. */
export interface StickerPackTransferEntry {
  transfer: StickerPackTransfer;
  isLeader: boolean;
}

/** Receiving card hides after this long without a new chunk (mobile). */
export const RECEIVING_CARD_EXPIRY_MS = 24 * 60 * 60 * 1000;

/**
 * Mobile's receiving-card expiry: an incoming, still-incomplete
 * transfer whose last named chunk is older than 24h renders
 * nothing (chunks stay collapsed; a late chunk revives it).
 * Outgoing and complete transfers never expire. An unknown
 * (0) timestamp never expires — no clock, no hiding.
 */
export function isReceivingCardExpired(
  transfer: Pick<
    StickerPackTransfer,
    "incoming" | "complete" | "lastMessageTimestamp"
  >,
  now: number,
): boolean {
  return (
    transfer.incoming &&
    !transfer.complete &&
    transfer.lastMessageTimestamp > 0 &&
    now - transfer.lastMessageTimestamp > RECEIVING_CARD_EXPIRY_MS
  );
}

/** Refuse absurd transfers (mobile's cap). */
export const STICKER_PACK_MAX_CHUNKS = 64;

const CHUNK_NAME =
  /^relay-sticker-pack-([0-9a-fA-F]{16,64})-(\d{1,3})-of-(\d{1,3})\.zippart$/;
const SINGLE_CHUNK_NAME =
  /^relay-sticker-([0-9a-fA-F]{16,64})-(\d{1,3})-of-(\d{1,3})\.(webp|png|tgs)\.part$/;
const MEDIA_CHUNK_NAME =
  /^relay-media-([0-9a-fA-F]{16,64})-(\d{1,3})-of-(\d{1,3})\.([a-z0-9]{3,4})\.part$/;
const PHOTO_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "gif", "heic", "heif"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "webm", "3gp", "mkv"]);

export function parseChunkName(fileName: string | null): {
  transferId: string;
  index: number;
  total: number;
  kind: "pack" | "sticker" | "media";
  extension: string | null;
} | null {
  if (fileName === null) return null;
  const name = fileName.trim();
  const pack = parseStickerPackChunk(name);
  if (pack !== null) return { ...pack, kind: "pack", extension: null };
  const single = SINGLE_CHUNK_NAME.exec(name);
  if (single !== null) {
    const index = Number(single[2]);
    const total = Number(single[3]);
    if (total < 2 || total > 16 || index < 1 || index > total) return null;
    return {
      transferId: single[1].toLowerCase(),
      index,
      total,
      kind: "sticker",
      extension: single[4],
    };
  }
  const media = MEDIA_CHUNK_NAME.exec(name);
  if (media !== null) {
    const index = Number(media[2]);
    const total = Number(media[3]);
    const ext = media[4];
    const cap = VIDEO_EXTENSIONS.has(ext)
      ? 64
      : PHOTO_EXTENSIONS.has(ext)
        ? 32
        : 0;
    if (cap === 0 || total < 2 || total > cap || index < 1 || index > total) {
      return null;
    }
    return {
      transferId: media[1].toLowerCase(),
      index,
      total,
      kind: "media",
      extension: ext,
    };
  }
  return null;
}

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
    lastMessageTimestamp: number;
    decryptFailed: boolean;
    messageIds: string[];
    kind: "pack" | "sticker" | "media";
    extension: string | null;
    caption: string;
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
      message.attachment !== undefined ||
      (message.replyToMessageId !== undefined &&
        message.replyToMessageId !== null)
    ) {
      continue;
    }
    const chunk = parseChunkName(sole.fileName);
    if (chunk === null) continue;
    // Only HD media carries a caption body; pack/sticker chunks are blank.
    if (chunk.kind !== "media" && message.body.trim() !== "") continue;
    const incoming = !message.isOutgoing;
    const key = `${chunk.transferId}:${chunk.kind}:${chunk.extension ?? ""}|${incoming ? "in" : "out"}|${message.address ?? ""}`;
    let acc = byKey.get(key);
    if (acc === undefined) {
      acc = {
        transferId: chunk.transferId,
        incoming,
        total: chunk.total,
        partsByIndex: new Map(),
        leaderMessageId: message.id,
        lastMessageId: message.id,
        lastMessageTimestamp: 0,
        decryptFailed: false,
        messageIds: [],
        kind: chunk.kind,
        extension: chunk.extension,
        caption: chunk.kind === "media" ? message.body : "",
      };
      byKey.set(key, acc);
    }
    acc.partsByIndex.set(chunk.index, {
      index: chunk.index,
      messageId: message.id,
      attachment: sole,
    });
    acc.lastMessageId = message.id;
    // Messages arrive oldest-first; max() keeps the clock at the
    // newest named chunk even if a re-send lands out of order.
    acc.lastMessageTimestamp = Math.max(
      acc.lastMessageTimestamp,
      message.timestamp ?? 0,
    );
    if (message.decryptFailed) acc.decryptFailed = true;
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
      lastMessageTimestamp: acc.lastMessageTimestamp,
      decryptFailed: acc.decryptFailed,
      kind: acc.kind,
      extension: acc.extension,
      caption: acc.caption,
      thumbBase64: parts.find((part) => part.index === 1)?.attachment.thumbBase64 ?? null,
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

/** MIME type for a chunked-media extension (HD photo/video). */
export function chunkedMediaMimeType(extension: string | null): string {
  switch ((extension ?? "").toLowerCase()) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    case "mp4":
      return "video/mp4";
    case "mov":
      return "video/quicktime";
    case "webm":
      return "video/webm";
    case "3gp":
      return "video/3gpp";
    case "mkv":
      return "video/x-matroska";
    default:
      return "application/octet-stream";
  }
}

/**
 * The synthetic attachment id a whole HD transfer carries in the
 * lightbox / detail-pane media tabs. Keyed on the leader message
 * (unique in the conversation, stable across renders) — the chunk
 * attachments themselves never appear there.
 */
export function chunkedMediaAttachmentId(
  transfer: StickerPackTransfer,
): string {
  return `chunked:${transfer.leaderMessageId}`;
}

/** True for a synthetic HD-transfer attachment id (above). */
export function isChunkedMediaAttachmentId(id: string): boolean {
  return id.startsWith("chunked:");
}

/**
 * The one synthetic attachment a complete HD photo/video transfer
 * presents as outside the thread (lightbox, Photos/Videos tabs):
 * the real MIME type from the chunk extension, the summed size,
 * and no cached file — the reassembled file is materialized on
 * demand (`ensureChunkedMediaFile`) and its path substituted in.
 * Structurally a `SyncAttachment`.
 */
export function chunkedMediaAttachment(transfer: StickerPackTransfer): {
  id: string;
  messageId: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  width: null;
  height: null;
  durationMs: null;
  localPath: null;
  thumbBase64: string | null;
} {
  const ext = (transfer.extension ?? "bin").toLowerCase();
  return {
    id: chunkedMediaAttachmentId(transfer),
    messageId: transfer.leaderMessageId,
    mimeType: chunkedMediaMimeType(ext),
    fileName: `relay-media-${transfer.transferId}.${ext}`,
    sizeBytes: transfer.parts.reduce(
      (sum, part) => sum + part.attachment.sizeBytes,
      0,
    ),
    width: null,
    height: null,
    durationMs: null,
    localPath: null,
    thumbBase64: transfer.thumbBase64,
  };
}
