/**
 * Note-entry list updates (pure — covered by
 * `tests/noteMessages.test.ts`).
 *
 * The live `note_message_new` push carries the phone's full,
 * authoritative row. It is NOT always a new row on this desktop:
 * when this desktop saved the entry with attachments, the
 * `note_message_saved` ack usually lands first and reconciles the
 * optimistic (text-only) row to the real id, and the push that
 * follows — the first frame carrying the attachments — then names
 * an id already in the list. Dropping it as a duplicate (the old
 * dedupe) left the entry text-only in React state: the image
 * showed on the phone, never on the desktop, until a full refresh
 * re-read the cache (the push had upserted the attachments into
 * `relay.db` all along). So a push for a known id updates that row
 * in place instead of being discarded.
 */
import type { NoteMessage, SyncAttachment } from "./types";

/**
 * Merge a pushed row's attachments over the row already shown:
 * the push's metadata wins, but a `localPath` the desktop already
 * downloaded is kept when the push carries none (the wire row is
 * metadata-only) — replacing it would bounce a shown image back
 * to its placeholder and re-download it. A push with no
 * attachments at all keeps the shown ones (an attachment-less
 * frame must not strip media the row already displays).
 */
function mergeAttachments(
  existing: SyncAttachment[] | undefined,
  incoming: SyncAttachment[] | undefined,
): SyncAttachment[] | undefined {
  if (incoming === undefined || incoming.length === 0) return existing;
  return incoming.map((attachment) => {
    if (attachment.localPath !== null) return attachment;
    const shown = existing?.find((a) => a.id === attachment.id);
    return shown?.localPath != null
      ? { ...attachment, localPath: shown.localPath }
      : attachment;
  });
}

/**
 * Apply a live `note_message_new` row to one note's entry list:
 * append it when its id is new (an entry saved on the phone, or
 * the push winning the ack race), update the existing row in
 * place when the id is already there (the ack won the race — see
 * the module comment). The pushed row is authoritative for the
 * fields it carries; fields it omits (the reply quote snapshot,
 * the client key) keep the shown row's values, a downloaded
 * attachment keeps its cached path, and any stale save error
 * clears — the phone has the entry.
 */
export function mergeNoteMessageNew(
  list: readonly NoteMessage[],
  message: NoteMessage,
): NoteMessage[] {
  const index = list.findIndex((m) => m.id === message.id);
  if (index === -1) return [...list, message];
  const existing = list[index];
  const merged: NoteMessage = {
    ...existing,
    ...message,
    syncAttachments: mergeAttachments(
      existing.syncAttachments,
      message.syncAttachments,
    ),
    ...(message.replyTo === undefined && existing.replyTo !== undefined
      ? { replyTo: existing.replyTo }
      : {}),
    ...(message.replyToMessageId === undefined &&
    existing.replyToMessageId !== undefined
      ? { replyToMessageId: existing.replyToMessageId }
      : {}),
    ...(message.clientMessageId === undefined &&
    existing.clientMessageId !== undefined
      ? { clientMessageId: existing.clientMessageId }
      : {}),
    saveError: undefined,
  };
  return list.map((m, i) => (i === index ? merged : m));
}
