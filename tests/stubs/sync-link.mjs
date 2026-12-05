/**
 * Stub for `./link` (as imported by `sync.ts`): `startSync` records
 * its calls — the reconnect tests assert on them — and
 * `onSyncMessage` captures the engine's frame handler so tests can
 * feed sync frames with `emitSyncMessage`. `requestMessages` records
 * its calls — the repair re-walk tests assert on them. Every other
 * command resolves: the engine paths under test never call them, but
 * the constructor and `handleConnection` reference them.
 */
let syncMessageHandler = null;
const startSyncCalls = [];
let failNextStartSyncCount = 0;
const dialRequestCalls = [];
let failNextDialRequestCount = 0;
/** `requestAvatar` calls, in order — the avatar-cache tests assert on them. */
const requestAvatarCalls = [];
/** `noteHubTunnelIp` calls, in order — the tunnel-address tests assert on them. */
const noteHubTunnelIpCalls = [];
/** `setCategoryMuted` calls, in order — the category-mute tests assert on them. */
const setCategoryMutedCalls = [];
/** `setMapsProvider` calls, in order — the maps-provider tests assert on them. */
const setMapsProviderCalls = [];
/** Round 42: E2E command calls, in order — the E2E tests assert on them. */
const setE2eVerifiedCalls = [];
const retryE2eProbeCalls = [];
/** GAP 12-desktop: `setEncryptionSetting` calls, in order. */
const setEncryptionSettingCalls = [];
/** Display-settings sync: `setDisplaySetting` calls, in order. */
const setDisplaySettingCalls = [];
/** Round 74: `setProfile` calls, in order. */
const setProfileCalls = [];
let failNextE2eCommandCount = 0;
/** `requestAttachment` calls, in order — the notes tests assert the prefixed ids. */
const requestAttachmentCalls = [];
/** Round 36: note command calls, in order — the notes tests assert on them. */
const createNoteCalls = [];
const saveNoteMessageCalls = [];
const editNoteMessageCalls = [];
const renameNoteCalls = [];
const deleteNoteCalls = [];
const deleteNoteMessageCalls = [];
const noteActionCalls = [];
const requestNoteMessagesCalls = [];
/** E2E edit/delete command calls, in order. */
const editMessageCalls = [];
const deleteMessageCalls = [];
let failNextEditDeleteCount = 0;
/** `requestMessages` calls, in order — the repair re-walk tests assert on them. */
const requestMessagesCalls = [];
/**
 * Round 36: the note cursor each `startSync` call carried, in order —
 * kept SEPARATE from `startSyncCalls` so the reconnect tests' exact
 * `{ mode, sinceMessageId }` assertions keep passing.
 */
const startSyncNoteCursors = [];
let failNextNoteCommandCount = 0;

export function resetSyncLink() {
  syncMessageHandler = null;
  startSyncCalls.length = 0;
  failNextStartSyncCount = 0;
  dialRequestCalls.length = 0;
  failNextDialRequestCount = 0;
  requestAvatarCalls.length = 0;
  noteHubTunnelIpCalls.length = 0;
  setCategoryMutedCalls.length = 0;
  setMapsProviderCalls.length = 0;
  setChatColorCalls.length = 0;
  failNextSetChatColorCount = 0;
  setChatBackgroundCalls.length = 0;
  failNextSetChatBackgroundCount = 0;
  renameConversationCalls.length = 0;
  failNextRenameConversationCount = 0;
  cancelScheduledByIdCalls.length = 0;
  failNextCancelScheduledByIdCount = 0;
  markReadCalls.length = 0;
  sendReadReceiptCalls.length = 0;
  sendGroupReadReceiptCalls.length = 0;
  sendTypingCalls.length = 0;
  sendPresenceCalls.length = 0;
  conversationActionCalls.length = 0;
  setE2eVerifiedCalls.length = 0;
  retryE2eProbeCalls.length = 0;
  setEncryptionSettingCalls.length = 0;
  setDisplaySettingCalls.length = 0;
  setProfileCalls.length = 0;
  failNextE2eCommandCount = 0;
  requestAttachmentCalls.length = 0;
  uploadAttachmentStartCalls.length = 0;
  uploadAttachmentChunkCalls.length = 0;
  createNoteCalls.length = 0;
  saveNoteMessageCalls.length = 0;
  editNoteMessageCalls.length = 0;
  renameNoteCalls.length = 0;
  deleteNoteCalls.length = 0;
  deleteNoteMessageCalls.length = 0;
  noteActionCalls.length = 0;
  requestNoteMessagesCalls.length = 0;
  requestMessagesCalls.length = 0;
  startSyncNoteCursors.length = 0;
  failNextNoteCommandCount = 0;
  editMessageCalls.length = 0;
  deleteMessageCalls.length = 0;
  failNextEditDeleteCount = 0;
}

/** Numbers `requestAvatar` was called with, in order. */
export function getRequestAvatarCalls() {
  return requestAvatarCalls.map((call) => ({ ...call }));
}

/** `{ hubId, tunnelIp }` pairs `noteHubTunnelIp` was called with, in order. */
export function getNoteHubTunnelIpCalls() {
  return noteHubTunnelIpCalls.map((call) => ({ ...call }));
}

export function getStartSyncCalls() {
  return startSyncCalls.map((call) => ({ ...call }));
}

export function failNextStartSync() {
  failNextStartSyncCount += 1;
}

export function getDialRequestCalls() {
  return dialRequestCalls.map((call) => ({ ...call }));
}

export function failNextDialRequest() {
  failNextDialRequestCount += 1;
}

export async function dialRequest(number) {
  dialRequestCalls.push({ number });
  if (failNextDialRequestCount > 0) {
    failNextDialRequestCount -= 1;
    throw new Error("not connected");
  }
}

export async function startSync(mode, sinceMessageId, sinceNoteMessageId) {
  startSyncCalls.push({ mode, sinceMessageId });
  startSyncNoteCursors.push(sinceNoteMessageId ?? "0");
  if (failNextStartSyncCount > 0) {
    failNextStartSyncCount -= 1;
    throw new Error("not connected");
  }
}

/** The note cursor each `startSync` call carried, in order. */
export function getStartSyncNoteCursors() {
  return [...startSyncNoteCursors];
}

export async function onSyncMessage(handler) {
  syncMessageHandler = handler;
  return () => {
    syncMessageHandler = null;
  };
}

/** Feed one sync frame to the engine, waiting for it to be processed. */
export async function emitSyncMessage(payload) {
  if (!syncMessageHandler) {
    throw new Error("no sync-message handler registered");
  }
  syncMessageHandler(payload);
  // The engine queues frames and processes them asynchronously; a
  // short wait lets the (stubbed, immediate) dispatch finish.
  await new Promise((resolve) => setTimeout(resolve, 10));
}

export async function sendMessage() {}

/** `markRead` calls, in order — the round-62 archive tests assert on them. */
const markReadCalls = [];

export async function markRead(conversationId) {
  markReadCalls.push({ conversationId });
}

/** `{ conversationId }` objects `markRead` was called with, in order. */
export function getMarkReadCalls() {
  return markReadCalls.map((call) => ({ ...call }));
}

/** `sendReadReceipt` calls, in order — the round-69 read-receipt tests assert on them. */
const sendReadReceiptCalls = [];

/** `{ conversationId, readUpTo }` objects `sendReadReceipt` was called with, in order. */
export function getSendReadReceiptCalls() {
  return sendReadReceiptCalls.map((call) => ({ ...call }));
}

export async function sendReadReceipt(conversationId, readUpTo) {
  sendReadReceiptCalls.push({ conversationId, readUpTo });
}

/** `sendGroupReadReceipt` calls, in order — the gap-4b group read-receipt tests assert on them. */
const sendGroupReadReceiptCalls = [];

/** `{ conversationId, readUpTo }` objects `sendGroupReadReceipt` was called with, in order. */
export function getSendGroupReadReceiptCalls() {
  return sendGroupReadReceiptCalls.map((call) => ({ ...call }));
}

export async function sendGroupReadReceipt(conversationId, readUpTo) {
  sendGroupReadReceiptCalls.push({ conversationId, readUpTo });
}

/** `sendTyping` calls, in order — the round-70 typing-send tests assert on them. */
const sendTypingCalls = [];

/** `{ conversationId, typing }` objects `sendTyping` was called with, in order. */
export function getSendTypingCalls() {
  return sendTypingCalls.map((call) => ({ ...call }));
}

export async function sendTyping(conversationId, typing) {
  sendTypingCalls.push({ conversationId, typing });
}

/** `sendPresence` calls, in order — the gap-2 presence-send tests assert on them. */
const sendPresenceCalls = [];

/** `{ conversationId, viewing }` objects `sendPresence` was called with, in order. */
export function getSendPresenceCalls() {
  return sendPresenceCalls.map((call) => ({ ...call }));
}

export async function sendPresence(conversationId, viewing) {
  sendPresenceCalls.push({ conversationId, viewing });
}

export async function markAllRead() {}

/** `conversationAction` calls, in order — the round-62 archive tests assert on them. */
const conversationActionCalls = [];

export async function conversationAction(action, conversationId, value) {
  conversationActionCalls.push({ action, conversationId, value });
}

/** `{ action, conversationId, value }` triples `conversationAction` was called with, in order. */
export function getConversationActionCalls() {
  return conversationActionCalls.map((call) => ({ ...call }));
}

export async function createConversation() {
  return {};
}

export async function requestMessages(conversationId, beforeId, limit) {
  requestMessagesCalls.push({ conversationId, beforeId, limit });
}

/** `{ conversationId, beforeId, limit }` triples `requestMessages` was called with, in order. */
export function getRequestMessagesCalls() {
  return requestMessagesCalls.map((call) => ({ ...call }));
}

export async function requestAttachment(attachmentId, messageId) {
  requestAttachmentCalls.push({ attachmentId, messageId });
}

/** `{ attachmentId, messageId }` pairs `requestAttachment` was called with, in order. */
export function getRequestAttachmentCalls() {
  return requestAttachmentCalls.map((call) => ({ ...call }));
}

export async function requestAvatar(number) {
  requestAvatarCalls.push({ number });
}

export async function noteHubTunnelIp(hubId, tunnelIp) {
  noteHubTunnelIpCalls.push({ hubId, tunnelIp });
}

export async function requestContacts() {}

export async function requestStickerPackFile() {}

export async function scheduleMessage() {}

export async function cancelScheduled() {}

/**
 * Round 71, item 19: `cancelScheduledById` calls, in order — the
 * scheduled-messages tests assert on them.
 * `failNextCancelScheduledById` makes the next one throw, for the
 * offline path (the engine reports the refusal at once). The engine
 * imports this from `./link`, so the stub must export it or ESM
 * linking fails for every engine test.
 */
const cancelScheduledByIdCalls = [];
let failNextCancelScheduledByIdCount = 0;

export function failNextCancelScheduledById() {
  failNextCancelScheduledByIdCount += 1;
}

export async function cancelScheduledById(messageId) {
  if (failNextCancelScheduledByIdCount > 0) {
    failNextCancelScheduledByIdCount -= 1;
    throw new Error("not connected");
  }
  cancelScheduledByIdCalls.push({ messageId });
}

/** `{ messageId }` objects `cancelScheduledById` was called with, in order. */
export function getCancelScheduledByIdCalls() {
  return cancelScheduledByIdCalls.map((call) => ({ ...call }));
}

export async function setReaction() {}

export async function setCategoryMuted(category, muted) {
  setCategoryMutedCalls.push({ category, muted });
}

/** `{ category, muted }` pairs `setCategoryMuted` was called with, in order. */
export function getSetCategoryMutedCalls() {
  return setCategoryMutedCalls.map((call) => ({ ...call }));
}

export async function setMapsProvider(provider, updatedAt) {
  setMapsProviderCalls.push({ provider, updatedAt });
}

/** `{ provider, updatedAt }` pairs `setMapsProvider` was called with, in order. */
export function getSetMapsProviderCalls() {
  return setMapsProviderCalls.map((call) => ({ ...call }));
}

/**
 * Round 62: `setChatColor` calls, in order — the chat-color tests
 * assert on them. `failNextSetChatColor` makes the next one throw,
 * for the offline path (the engine reverts the optimistic pick at
 * once). The engine imports this from `./link`, so the stub must
 * export it or ESM linking fails for every engine test. A gradient
 * pick records `gradient` (the bare preset id) with `color` null;
 * a solid records `color` with `gradient` null; a clear records
 * both null.
 */
const setChatColorCalls = [];
let failNextSetChatColorCount = 0;

export function failNextSetChatColor() {
  failNextSetChatColorCount += 1;
}

export async function setChatColor(conversationId, color, gradient) {
  if (failNextSetChatColorCount > 0) {
    failNextSetChatColorCount -= 1;
    throw new Error("not connected");
  }
  setChatColorCalls.push({ conversationId, color, gradient });
}

/**
 * Round 71, group UI: `renameConversation` calls, in order — the
 * group-rename tests assert on them. `failNextRenameConversation`
 * makes the next one throw, for the offline path (the engine
 * reports the refusal at once). The engine imports this from
 * `./link`, so the stub must export it or ESM linking fails for
 * every engine test.
 */
const renameConversationCalls = [];
let failNextRenameConversationCount = 0;

export function failNextRenameConversation() {
  failNextRenameConversationCount += 1;
}

export async function renameConversation(conversationId, name) {
  if (failNextRenameConversationCount > 0) {
    failNextRenameConversationCount -= 1;
    throw new Error("not connected");
  }
  renameConversationCalls.push({ conversationId, name });
}

/** `{ conversationId, name }` pairs `renameConversation` was called with, in order. */
export function getRenameConversationCalls() {
  return renameConversationCalls.map((call) => ({ ...call }));
}

/** `{ conversationId, color }` pairs `setChatColor` was called with, in order. */
export function getSetChatColorCalls() {
  return setChatColorCalls.map((call) => ({ ...call }));
}

/**
 * Round 72: `setChatBackground` calls, in order — the background-sync
 * tests assert on them. `failNextSetChatBackground` makes the next
 * one throw, for the offline path (the engine keeps the local pick —
 * no revert for backgrounds). The engine imports this from `./link`,
 * so the stub must export it or ESM linking fails for every engine
 * test.
 */
const setChatBackgroundCalls = [];
let failNextSetChatBackgroundCount = 0;

export function failNextSetChatBackground() {
  failNextSetChatBackgroundCount += 1;
}

export async function setChatBackground(
  conversationId,
  kind,
  color,
  imageB64,
  brightness,
) {
  if (failNextSetChatBackgroundCount > 0) {
    failNextSetChatBackgroundCount -= 1;
    throw new Error("not connected");
  }
  setChatBackgroundCalls.push({
    conversationId,
    kind,
    color,
    imageB64,
    brightness,
  });
}

/** The `setChatBackground` calls, in order. */
export function getSetChatBackgroundCalls() {
  return setChatBackgroundCalls.map((call) => ({ ...call }));
}

export async function setPinnedMessage() {}

// ---------------------------------------------------------------------------
// Round 42: E2E commands. Each records its calls (the E2E tests assert on
// them) and resolves; `failNextE2eCommand` makes the next one throw, for the
// offline path (the engine reverts the optimistic toggle at once).
// ---------------------------------------------------------------------------

export function failNextE2eCommand() {
  failNextE2eCommandCount += 1;
}

function maybeFailE2eCommand() {
  if (failNextE2eCommandCount > 0) {
    failNextE2eCommandCount -= 1;
    throw new Error("not connected");
  }
}

export async function setE2eVerified(address, verified) {
  setE2eVerifiedCalls.push({ address, verified });
  maybeFailE2eCommand();
}

/** `{ address, verified }` pairs `setE2eVerified` was called with, in order. */
export function getSetE2eVerifiedCalls() {
  return setE2eVerifiedCalls.map((call) => ({ ...call }));
}

export async function retryE2eProbe(address, method = "standard") {
  retryE2eProbeCalls.push({ address, method });
  maybeFailE2eCommand();
}

/** `{ address, method }` pairs `retryE2eProbe` was called with, in order. */
export function getRetryE2eProbeCalls() {
  return retryE2eProbeCalls.map((call) => ({ ...call }));
}

export async function setEncryptionSetting(setting, value) {
  setEncryptionSettingCalls.push({ setting, value });
  maybeFailE2eCommand();
}

/** `{ setting, value }` pairs `setEncryptionSetting` was called with, in order. */
export function getSetEncryptionSettingCalls() {
  return setEncryptionSettingCalls.map((call) => ({ ...call }));
}

export async function setDisplaySetting(setting, value) {
  setDisplaySettingCalls.push({ setting, value });
  maybeFailE2eCommand();
}

/** `{ setting, value }` pairs `setDisplaySetting` was called with, in order. */
export function getSetDisplaySettingCalls() {
  return setDisplaySettingCalls.map((call) => ({ ...call }));
}

/** Round 74 — `setProfile(displayName, avatarBase64)` calls, in order. */
export async function setProfile(displayName, avatarBase64) {
  setProfileCalls.push({ displayName, avatarBase64 });
  maybeFailE2eCommand();
}

/** `{ displayName, avatarBase64 }` pairs `setProfile` was called with, in order. */
export function getSetProfileCalls() {
  return setProfileCalls.map((call) => ({ ...call }));
}

export async function setContactPhoto() {}

/** Round 69: attachment-upload calls, in order — the note-media
 * tests assert the upload precedes the save frame. */
const uploadAttachmentStartCalls = [];
const uploadAttachmentChunkCalls = [];

export async function uploadAttachmentStart(
  clientMessageId,
  index,
  mimeType,
  fileName,
  sizeBytes,
  sha256,
) {
  uploadAttachmentStartCalls.push({
    clientMessageId,
    index,
    mimeType,
    fileName,
    sizeBytes,
    sha256,
  });
}

export function getUploadAttachmentStartCalls() {
  return uploadAttachmentStartCalls.map((call) => ({ ...call }));
}

export async function uploadAttachmentChunk(
  clientMessageId,
  index,
  offset,
  dataBase64url,
  isFinal,
) {
  uploadAttachmentChunkCalls.push({
    clientMessageId,
    index,
    offset,
    dataBase64url,
    isFinal,
  });
}

export function getUploadAttachmentChunkCalls() {
  return uploadAttachmentChunkCalls.map((call) => ({ ...call }));
}

// ---------------------------------------------------------------------------
// Round 36: note commands. Each records its calls (the notes tests assert on
// them) and resolves; `failNextNoteCommand` makes the next one throw, for the
// offline/refusal paths.
// ---------------------------------------------------------------------------

export function failNextNoteCommand() {
  failNextNoteCommandCount += 1;
}

function maybeFailNoteCommand() {
  if (failNextNoteCommandCount > 0) {
    failNextNoteCommandCount -= 1;
    throw new Error("not connected");
  }
}

export async function createNote(clientNoteId, title) {
  createNoteCalls.push({ clientNoteId, title });
  maybeFailNoteCommand();
}

export function getCreateNoteCalls() {
  return createNoteCalls.map((call) => ({ ...call }));
}

export async function saveNoteMessage(clientMessageId, noteId, body, attachments, replyToMessageId) {
  saveNoteMessageCalls.push({
    clientMessageId,
    noteId,
    body,
    // Round 69: a media save carries the wire array; a text save
    // omits it (the real invoke omits the key entirely).
    ...(attachments !== undefined ? { attachments } : {}),
    // Round 71, item 18: a reply carries the quoted entry's id;
    // a non-reply omits it (the real invoke omits the key entirely).
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
  });
  maybeFailNoteCommand();
}

export function getSaveNoteMessageCalls() {
  return saveNoteMessageCalls.map((call) => ({ ...call }));
}

export async function editNoteMessage(noteId, messageId, body) {
  editNoteMessageCalls.push({ noteId, messageId, body });
  maybeFailNoteCommand();
}

export function getEditNoteMessageCalls() {
  return editNoteMessageCalls.map((call) => ({ ...call }));
}

export async function renameNote(noteId, title) {
  renameNoteCalls.push({ noteId, title });
  maybeFailNoteCommand();
}

export function getRenameNoteCalls() {
  return renameNoteCalls.map((call) => ({ ...call }));
}

export async function deleteNote(noteId) {
  deleteNoteCalls.push({ noteId });
  maybeFailNoteCommand();
}

export function getDeleteNoteCalls() {
  return deleteNoteCalls.map((call) => ({ ...call }));
}

export async function deleteNoteMessage(noteId, messageId) {
  deleteNoteMessageCalls.push({ noteId, messageId });
  maybeFailNoteCommand();
}

export function getDeleteNoteMessageCalls() {
  return deleteNoteMessageCalls.map((call) => ({ ...call }));
}

export async function noteAction(action, noteId, value) {
  noteActionCalls.push({ action, noteId, value });
  maybeFailNoteCommand();
}

export function getNoteActionCalls() {
  return noteActionCalls.map((call) => ({ ...call }));
}

export function failNextEditDelete() {
  failNextEditDeleteCount += 1;
}

function maybeFailEditDelete() {
  if (failNextEditDeleteCount > 0) {
    failNextEditDeleteCount -= 1;
    throw new Error("not connected");
  }
}

export async function editMessage(messageId, body) {
  editMessageCalls.push({ messageId, body });
  maybeFailEditDelete();
}

export function getEditMessageCalls() {
  return editMessageCalls.map((call) => ({ ...call }));
}

export async function deleteMessage(messageId, scope) {
  deleteMessageCalls.push({ messageId, scope });
  maybeFailEditDelete();
}

export function getDeleteMessageCalls() {
  return deleteMessageCalls.map((call) => ({ ...call }));
}

export async function requestNoteMessages(noteId, beforeId, limit) {
  requestNoteMessagesCalls.push({ noteId, beforeId, limit });
  maybeFailNoteCommand();
}

export function getRequestNoteMessagesCalls() {
  return requestNoteMessagesCalls.map((call) => ({ ...call }));
}
