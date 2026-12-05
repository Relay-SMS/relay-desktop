/**
 * In-memory stub for `./db` (as imported by `sync.ts`): the sync-state
 * rows are real — tests drive resume behavior through them, one row per
 * hub — and the contact-phone rows are seedable (`setContactPhones`).
 * `wipeCache` records its calls and deletes that hub's sync-state row,
 * like the real one. Messages are recorded by `upsertMessages` (and
 * seedable via `setStoredMessages`) so `hasOutgoingMessage` answers
 * like the real query, and `listAllMessages` groups them by
 * conversation like the real query. Conversations are seedable via
 * `setStoredConversations` (round 35: the sticky-category tests drive
 * the engine's receive-time hook through them); `setStickyCategory`
 * updates the seeded row like the real UPDATE. Round 50: the
 * conversation write path is real too — `upsertConversations` stores
 * rows (preserving the walk frontier + sticky category like the real
 * upsert), `countMessages` counts stored messages per conversation,
 * `setConversationFrontier` updates the stored row,
 * `deleteConversation` removes the row + its messages, and
 * `pruneConversations` removes non-kept rows + their messages (kept
 * rows lose their restore protection, restored rows survive) — the
 * repair re-walk tests drive the engine through them. Every other
 * table is empty. No SQLite in node.
 */
let storedSyncStates = new Map();
let storedContactPhones = [];
let storedMessages = [];
let storedConversations = [];
let wipeCacheCalls = [];

export function setStoredSyncState(state) {
  if (state === null) {
    storedSyncStates.clear();
    return;
  }
  storedSyncStates.set(state.hubId, { ...state });
}

export function getStoredSyncState() {
  const first = storedSyncStates.values().next();
  return first.done ? null : { ...first.value };
}

/** Hub ids `wipeCache` was called with, in order. */
export function getWipeCacheCalls() {
  return [...wipeCacheCalls];
}

/** Seed the `contact_phones` rows `listContactPhones` returns. */
export function setContactPhones(rows) {
  storedContactPhones = rows.map((row) => ({ ...row }));
}

/** Seed the `messages` rows `hasOutgoingMessage` scans. */
export function setStoredMessages(rows) {
  storedMessages = rows.map((row) => ({ ...row }));
}

/** Seed the `conversations` rows `listConversations` returns. */
export function setStoredConversations(rows) {
  storedConversations = rows.map((row) => ({ ...row }));
}

export function resetSyncDb() {
  storedSyncStates = new Map();
  storedContactPhones = [];
  storedMessages = [];
  storedConversations = [];
  wipeCacheCalls = [];
}

export async function getSyncState(hubId) {
  const stored = storedSyncStates.get(hubId);
  return stored === undefined ? null : { ...stored };
}

export async function saveSyncState(state) {
  storedSyncStates.set(state.hubId, { ...state });
}

export async function listConversations() {
  return storedConversations.map((row) => ({ ...row }));
}

export async function getConversation(conversationId) {
  const row = storedConversations.find((c) => c.id === conversationId);
  return row === undefined ? null : { ...row };
}

/** Round 35: the real UPDATE, against the seeded row. */
export async function setStickyCategory(id, category) {
  const row = storedConversations.find((c) => c.id === id);
  if (row !== undefined) row.stickyCategory = category;
}

export async function listAllMessages() {
  const byConversation = {};
  // Oldest first, like the real query's ORDER BY.
  const ordered = [...storedMessages].sort(
    (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
  );
  for (const message of ordered) {
    const list = byConversation[message.conversationId] ?? [];
    list.push({ ...message });
    byConversation[message.conversationId] = list;
  }
  return byConversation;
}

export async function listMessages(conversationId) {
  return storedMessages
    .filter((m) => m.conversationId === conversationId)
    .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    .map((m) => ({ ...m }));
}

/** The stored message rows, for assertions. */
export function getStoredMessages() {
  return storedMessages.map((m) => ({ ...m }));
}

/** The stored conversation rows, for assertions. */
export function getStoredConversations() {
  return storedConversations.map((c) => ({ ...c }));
}

export async function listContactPhones() {
  return storedContactPhones.map((row) => ({ ...row }));
}

/**
 * Round 50: the real upsert, against the stored rows — like the real
 * one, the wire row never touches the walk frontier or the sticky
 * category (those are owned by `setConversationFrontier` /
 * `setStickyCategory`), and a new row takes the DB defaults for the
 * frontier columns (incomplete, no min id).
 */
export async function upsertConversations(conversations) {
  for (const conversation of conversations ?? []) {
    const at = storedConversations.findIndex((c) => c.id === conversation.id);
    if (at >= 0) {
      const existing = storedConversations[at];
      storedConversations[at] = {
        ...existing,
        ...conversation,
        historyComplete: existing.historyComplete ?? false,
        minSyncedId: existing.minSyncedId ?? null,
        stickyCategory: existing.stickyCategory ?? null,
      };
    } else {
      storedConversations.push({
        ...conversation,
        historyComplete: false,
        minSyncedId: null,
      });
    }
  }
}

export async function upsertMessages(messages) {
  for (const message of messages ?? []) {
    const at = storedMessages.findIndex((m) => m.id === message.id);
    if (at >= 0) storedMessages[at] = { ...message };
    else storedMessages.push({ ...message });
  }
}

/** The real query's shape: an outgoing message with this body in this conversation within the window. */
export async function hasOutgoingMessage(conversationId, body, fromTs, toTs) {
  return storedMessages.some(
    (m) =>
      m.conversationId === conversationId &&
      m.body === body &&
      m.isOutgoing === true &&
      m.timestamp >= fromTs &&
      m.timestamp <= toTs,
  );
}

export async function upsertContactPhones() {}

/**
 * Round 50: the real prune, against the stored rows — every
 * conversation NOT in the keep set goes with its messages, except
 * restored rows (round 50 backups: the phone no longer has them by
 * definition, so pruning them would wipe the restore); a kept row
 * loses its restore protection (the phone claims it again).
 */
export async function pruneConversations(keepIds) {
  const keep = new Set(keepIds ?? []);
  storedConversations = storedConversations.filter((c) => {
    if (keep.has(c.id)) {
      if (c.restored) c.restored = false;
      return true;
    }
    return c.restored === true;
  });
  const keptIds = new Set(storedConversations.map((c) => c.id));
  // Like the real DELETEs: a message survives when its conversation
  // is kept (or restored) — including an orphan whose conversation
  // row never existed.
  storedMessages = storedMessages.filter(
    (m) =>
      keep.has(m.conversationId) ||
      (keptIds.has(m.conversationId) &&
        storedConversations.find((c) => c.id === m.conversationId)?.restored ===
          true),
  );
}

export async function pruneContactPhones() {}

/** Round 50: the real delete — the row goes with its messages. */
export async function deleteConversation(id) {
  storedConversations = storedConversations.filter((c) => c.id !== id);
  storedMessages = storedMessages.filter((m) => m.conversationId !== id);
}

export async function deleteContactPhones() {}

export async function getMessageById(id) {
  const row = storedMessages.find((m) => m.id === id);
  return row === undefined ? null : { ...row };
}

export async function markConversationRead() {}

/** Round 50: the real UPDATE, against the stored row (a missing row is a no-op, like the real UPDATE affecting 0 rows). */
export async function setConversationFrontier(id, minSyncedId, historyComplete) {
  const row = storedConversations.find((c) => c.id === id);
  if (row !== undefined) {
    row.minSyncedId = minSyncedId;
    row.historyComplete = historyComplete;
  }
}

export async function setAttachmentLocalPath() {}

export async function setContactAvatarPath() {}

export async function setLocalAvatar() {}

export async function clearLocalAvatar() {}

export async function updateMessageFields(id, patch) {
  const row = storedMessages.find((m) => m.id === id);
  if (row === undefined) return;
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null && (key === "editedAt" || key === "editRevision" || key === "e2eMessageId")) {
      delete row[key];
      if (key === "editedAt") delete row.edited;
    } else {
      row[key] = value;
    }
  }
  if (patch?.editedAt !== undefined && patch.editedAt !== null) {
    row.edited = true;
  }
}

/** E2E delete: remove the row, return its attachment ids + paths. */
export async function deleteMessageRow(id) {
  const row = storedMessages.find((m) => m.id === id);
  storedMessages = storedMessages.filter((m) => m.id !== id);
  return (row?.syncAttachments ?? []).map((a) => ({
    id: a.id,
    localPath: a.localPath ?? null,
  }));
}

export async function updateConversationPreview(id, lastMessage, lastMessageAt) {
  const row = storedConversations.find((c) => c.id === id);
  if (row !== undefined) {
    row.lastMessage = lastMessage;
    row.lastMessageAt = lastMessageAt;
  }
}

/** Round 50: the real COUNT, over the stored messages. */
export async function countMessages(conversationId) {
  return storedMessages.filter((m) => m.conversationId === conversationId)
    .length;
}

export async function wipeCache(hubId) {
  wipeCacheCalls.push(hubId);
  // The real wipe deletes the rows plus this hub's sync-state row.
  storedSyncStates.delete(hubId);
}
