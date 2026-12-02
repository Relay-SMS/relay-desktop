/**
 * In-memory stub for `./db` (as imported by `sync.ts`) for the notes
 * engine tests: re-exports the frozen round-35 `sync-db.mjs` (its
 * sync-state rows, seeded conversations/messages, and sticky
 * behaviour are shared) and adds real in-memory note stores — the
 * notes engine tests drive snapshot/prune/frontier behaviour through
 * them, and assert on the stored rows via `getStoredNotes` /
 * `getStoredNoteMessages`. No SQLite in node. The note stores are
 * keyed like the real tables: notes by id, note messages by id
 * (with a noteId index), attachments folded into their message's
 * `syncAttachments` (the real `note_attachments` table is a cache of
 * the same rows).
 */
import * as base from "./sync-db.mjs";

export * from "./sync-db.mjs";

let storedNotes = new Map();
let storedNoteMessages = new Map();

function cloneNote(note) {
  return {
    ...note,
    ...(note.syncAttachments !== undefined
      ? { syncAttachments: note.syncAttachments.map((a) => ({ ...a })) }
      : {}),
  };
}

function cloneNoteMessage(message) {
  return {
    ...message,
    ...(message.syncAttachments !== undefined
      ? { syncAttachments: message.syncAttachments.map((a) => ({ ...a })) }
      : {}),
  };
}

/** Seed the `notes` rows `listNotes` returns. */
export function setStoredNotes(rows) {
  storedNotes = new Map(rows.map((row) => [row.id, cloneNote(row)]));
}

/** Seed the `note_messages` rows `listAllNoteMessages` returns. */
export function setStoredNoteMessages(rows) {
  storedNoteMessages = new Map(
    rows.map((row) => [row.id, cloneNoteMessage(row)]),
  );
}

/** The stored note rows, in id order. */
export function getStoredNotes() {
  return [...storedNotes.values()]
    .map((row) => cloneNote(row))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The stored note-message rows, in id order. */
export function getStoredNoteMessages() {
  return [...storedNoteMessages.values()]
    .map((row) => cloneNoteMessage(row))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Reset BOTH the base stub and the note stores (the notes tests call
 * this instead of `resetSyncDb`).
 */
export function resetSyncNotesDb() {
  base.resetSyncDb();
  storedNotes = new Map();
  storedNoteMessages = new Map();
}

export async function listNotes() {
  return getStoredNotes();
}

export async function getNote(noteId) {
  const row = storedNotes.get(noteId);
  return row === undefined ? null : cloneNote(row);
}

export async function listNoteMessages(noteId) {
  return getStoredNoteMessages().filter((m) => m.noteId === noteId);
}

export async function listAllNoteMessages() {
  const grouped = {};
  for (const row of getStoredNoteMessages()) {
    (grouped[row.noteId] ??= []).push(row);
  }
  return grouped;
}

export async function getNoteMessageById(messageId) {
  const row = storedNoteMessages.get(messageId);
  return row === undefined ? null : cloneNoteMessage(row);
}

export async function countNoteMessages(noteId) {
  let count = 0;
  for (const row of storedNoteMessages.values()) {
    if (row.noteId === noteId) count += 1;
  }
  return count;
}

export async function upsertNotes(notes) {
  for (const note of notes) {
    const existing = storedNotes.get(note.id);
    storedNotes.set(
      note.id,
      existing === undefined
        ? cloneNote(note)
        : {
            ...existing,
            ...cloneNote(note),
            // The real upsert preserves the frontier columns when the
            // incoming row doesn't carry them (the wire never does).
            historyComplete:
              note.historyComplete ?? existing.historyComplete ?? false,
            minSyncedId: note.minSyncedId ?? existing.minSyncedId ?? null,
          },
    );
  }
}

export async function upsertNoteMessages(messages) {
  for (const message of messages) {
    storedNoteMessages.set(message.id, cloneNoteMessage(message));
  }
}

export async function upsertNoteAttachments(attachments) {
  for (const attachment of attachments) {
    const message = storedNoteMessages.get(attachment.messageId);
    if (message === undefined) continue;
    const existing = (message.syncAttachments ?? []).filter(
      (a) => a.id !== attachment.id,
    );
    storedNoteMessages.set(message.id, {
      ...message,
      syncAttachments: [...existing, { ...attachment }],
    });
  }
}

export async function deleteNote(noteId) {
  storedNotes.delete(noteId);
  for (const [id, row] of storedNoteMessages) {
    if (row.noteId === noteId) storedNoteMessages.delete(id);
  }
}

/** Round 50 backups — the cached file paths of one note's
 * attachments (the sync-time merge deletes them with the rows). */
export async function getNoteAttachmentPaths(noteId) {
  const paths = [];
  for (const row of storedNoteMessages.values()) {
    if (row.noteId !== noteId) continue;
    for (const a of row.syncAttachments ?? []) {
      if (a.localPath !== null && a.localPath !== undefined) {
        paths.push(a.localPath);
      }
    }
  }
  return paths;
}

export async function listNoteMessageIds(noteId) {
  return [...storedNoteMessages.values()]
    .filter((row) => row.noteId === noteId)
    .map((row) => row.id);
}

export async function deleteNoteMessage(noteId, messageId) {
  const row = storedNoteMessages.get(messageId);
  if (row !== undefined && row.noteId === noteId) {
    storedNoteMessages.delete(messageId);
  }
}

export async function pruneNotes(keepIds) {
  const keep = new Set(keepIds);
  for (const [id, row] of storedNotes) {
    if (!keep.has(id)) {
      storedNotes.delete(id);
      for (const [mid, mrow] of storedNoteMessages) {
        if (mrow.noteId === id) storedNoteMessages.delete(mid);
      }
    }
  }
}

export async function setNoteFrontier(noteId, minSyncedId, historyComplete) {
  const row = storedNotes.get(noteId);
  if (row === undefined) return;
  // Like the real UPDATE, the min overwrites even when null (an
  // empty page completes the walk — the min is moot then).
  storedNotes.set(noteId, {
    ...row,
    minSyncedId,
    historyComplete,
  });
}

export async function updateNoteFields(noteId, fields) {
  const row = storedNotes.get(noteId);
  if (row === undefined) return;
  storedNotes.set(noteId, { ...row, ...fields });
}

export async function updateNoteMessageFields(id, fields) {
  const row = storedNoteMessages.get(id);
  if (row === undefined) return;
  storedNoteMessages.set(id, { ...row, ...fields });
}

export async function setNoteAttachmentLocalPath(id, localPath) {
  for (const row of storedNoteMessages.values()) {
    const attachments = row.syncAttachments ?? [];
    if (!attachments.some((a) => a.id === id)) continue;
    storedNoteMessages.set(row.id, {
      ...row,
      syncAttachments: attachments.map((a) =>
        a.id === id ? { ...a, localPath } : a,
      ),
    });
  }
}
