/**
 * Which hub's messages the local cache holds.
 *
 * The conversations/messages tables are single-hub (no hub_id column),
 * so the engine needs to know whose rows are in them before syncing
 * from a hub: syncing from another hub into the same tables mixes the
 * two phones' messages (both hubs' Room ids start at 1, so ids
 * collide). The record lives in localStorage, next to the other
 * per-install state — it is fail-soft, like `prefs.ts`: storage may
 * be unavailable, and a missing value just means "unknown".
 *
 * Values:
 * - a hub id — the cache holds that hub's messages.
 * - `""` — the cache was wiped (empty); no hub owns it.
 * - `null` — never recorded (an install from before this record, or
 *   storage unavailable). The engine treats it as unknown and falls
 *   back to the hub's sync state (see `handleConnection`).
 *
 * Set when a sync request goes out (`startSyncRequest`) — from then
 * on the cache is being written by that hub — and cleared to `""` by
 * every wipe (`resync`, hub-change wipe, forget).
 */
const CACHE_HUB_ID_KEY = "relay.cacheHubId";

export function loadCacheHubId(): string | null {
  try {
    return window.localStorage.getItem(CACHE_HUB_ID_KEY);
  } catch {
    return null;
  }
}

export function saveCacheHubId(hubId: string): void {
  try {
    window.localStorage.setItem(CACHE_HUB_ID_KEY, hubId);
  } catch {
    // Storage unavailable — the record just doesn't persist, and the
    // next connect treats the owner as unknown.
  }
}
