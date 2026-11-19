/**
 * In-memory stub for `./db` (as imported by `sync.ts`): the sync-state
 * rows are real — tests drive resume behavior through them, one row per
 * hub — and the contact-phone rows are seedable (`setContactPhones`).
 * `wipeCache` records its calls and deletes that hub's sync-state row,
 * like the real one. Messages are recorded by `upsertMessages` (and
 * seedable via `setStoredMessages`) so `hasOutgoingMessage` answers
 * like the real query. Every other table is empty. No SQLite in node.
 */
let storedSyncStates = new Map();
let storedContactPhones = [];
let storedMessages = [];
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

export function resetSyncDb() {
  storedSyncStates = new Map();
  storedContactPhones = [];
  storedMessages = [];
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
  return [];
}

export async function listAllMessages() {
  return {};
}

export async function listMessages() {
  return [];
}

export async function listContactPhones() {
  return storedContactPhones.map((row) => ({ ...row }));
}

export async function upsertConversations() {}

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

export async function pruneConversations() {}

export async function pruneContactPhones() {}

export async function deleteConversation() {}

export async function deleteContactPhones() {}

export async function getMessageById() {
  return null;
}

export async function markConversationRead() {}

export async function setConversationFrontier() {}

export async function setAttachmentLocalPath() {}

export async function setContactAvatarPath() {}

export async function setLocalAvatar() {}

export async function clearLocalAvatar() {}

export async function updateMessageFields() {}

export async function countMessages() {
  return 0;
}

export async function wipeCache(hubId) {
  wipeCacheCalls.push(hubId);
  // The real wipe deletes the rows plus this hub's sync-state row.
  storedSyncStates.delete(hubId);
}
