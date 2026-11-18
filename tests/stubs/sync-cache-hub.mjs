/**
 * In-memory stub for `./cacheHub` (as imported by `sync.ts`): the
 * recorded cache owner is real — tests drive the hub-change wipe
 * through it — instead of localStorage, which doesn't exist in node.
 */
let cacheHubId = null;

/** Seed the recorded cache owner (`null` = never recorded). */
export function setCacheHubId(hubId) {
  cacheHubId = hubId;
}

export function getCacheHubId() {
  return cacheHubId;
}

export function resetCacheHub() {
  cacheHubId = null;
}

export function loadCacheHubId() {
  return cacheHubId;
}

export function saveCacheHubId(hubId) {
  cacheHubId = hubId;
}
