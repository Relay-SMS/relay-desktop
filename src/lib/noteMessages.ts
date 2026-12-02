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
    // The optimistic preview drops once real synced attachments
    // land (rendering both would double the image); until then
    // it stays, so a pasted image never vanishes post-send.
    attachment:
      message.syncAttachments !== undefined &&
      message.syncAttachments.length > 0
        ? undefined
        : (message.attachment ?? existing.attachment),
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

/**
 * Merge a re-pulled note thread (fetch-on-open, or the
 * attachment refresh's newest-page re-pull) over the entries
 * already shown. The incoming list is the cache's full thread,
 * in order — but a wholesale replace would drop two things the
 * cache does not carry: optimistic (`local-`) rows still saving,
 * and a reconciled row's staged preview attachment (kept until
 * its synced attachments land — a refresh that still predates
 * them must not blank the image). Each incoming entry therefore
 * merges over its shown twin (`reconcileNoteMessage`: preview
 * survives until synced attachments arrive, a downloaded
 * attachment keeps its cached path), and optimistic rows ride
 * along at the end, as before.
 */
export function mergeNoteThreadMessages(
  shown: readonly NoteMessage[],
  incoming: readonly NoteMessage[],
): NoteMessage[] {
  const shownById = new Map(shown.map((m) => [m.id, m]));
  const merged = incoming.map((message) => {
    const existing = shownById.get(message.id);
    return existing === undefined
      ? message
      : reconcileNoteMessage(existing, message);
  });
  const optimistic = shown.filter((m) => m.id.startsWith("local-"));
  return [...merged, ...optimistic];
}

/**
 * Reconcile an optimistic note row with the phone's row (the
 * `note_message_saved` ack, or the live push winning the race):
 * merge attachments instead of replacing the row wholesale. The
 * ack row is text-only for a media save, so a wholesale replace
 * dropped the staged preview and the pasted image vanished until
 * the push landed (or for good, when the push was deduped). The
 * preview survives until synced attachments arrive; synced
 * attachments merge with the same localPath-keeping rule as
 * `mergeNoteMessageNew`.
 */
export function reconcileNoteMessage(
  existing: NoteMessage,
  incoming: NoteMessage,
): NoteMessage {
  const syncAttachments = mergeAttachments(
    existing.syncAttachments,
    incoming.syncAttachments,
  );
  return {
    ...existing,
    ...incoming,
    syncAttachments,
    attachment:
      syncAttachments !== undefined && syncAttachments.length > 0
        ? undefined
        : (incoming.attachment ?? existing.attachment),
    ...(incoming.replyTo === undefined && existing.replyTo !== undefined
      ? { replyTo: existing.replyTo }
      : {}),
    ...(incoming.replyToMessageId === undefined &&
    existing.replyToMessageId !== undefined
      ? { replyToMessageId: existing.replyToMessageId }
      : {}),
    ...(incoming.clientMessageId === undefined &&
    existing.clientMessageId !== undefined
      ? { clientMessageId: existing.clientMessageId }
      : {}),
    saveError: undefined,
  };
}
