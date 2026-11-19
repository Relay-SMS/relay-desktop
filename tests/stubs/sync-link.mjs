/**
 * Stub for `./link` (as imported by `sync.ts`): `startSync` records
 * its calls — the reconnect tests assert on them — and
 * `onSyncMessage` captures the engine's frame handler so tests can
 * feed sync frames with `emitSyncMessage`. Every other command
 * resolves: the engine paths under test never call them, but the
 * constructor and `handleConnection` reference them.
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

export function resetSyncLink() {
  syncMessageHandler = null;
  startSyncCalls.length = 0;
  failNextStartSyncCount = 0;
  dialRequestCalls.length = 0;
  failNextDialRequestCount = 0;
  requestAvatarCalls.length = 0;
  noteHubTunnelIpCalls.length = 0;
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

export async function startSync(mode, sinceMessageId) {
  startSyncCalls.push({ mode, sinceMessageId });
  if (failNextStartSyncCount > 0) {
    failNextStartSyncCount -= 1;
    throw new Error("not connected");
  }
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

export async function markRead() {}

export async function markAllRead() {}

export async function conversationAction() {}

export async function createConversation() {
  return {};
}

export async function requestMessages() {}

export async function requestAttachment() {}

export async function requestAvatar(number) {
  requestAvatarCalls.push({ number });
}

export async function noteHubTunnelIp(hubId, tunnelIp) {
  noteHubTunnelIpCalls.push({ hubId, tunnelIp });
}

export async function requestContacts() {}

export async function scheduleMessage() {}

export async function cancelScheduled() {}

export async function setReaction() {}

export async function setPinnedMessage() {}

export async function setContactPhoto() {}

export async function uploadAttachmentStart() {}

export async function uploadAttachmentChunk() {}
