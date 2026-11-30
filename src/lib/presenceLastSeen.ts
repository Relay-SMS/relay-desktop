/**
 * Round 71 — desktop last-seen persistence (the "store locally
 * too" half of the presence backfill).
 *
 * The phone is the source of truth for last-seen (it persists in
 * DataStore and sends the snapshot on (re)connect — round 71, item
 * 7), but the desktop's presence map was in-memory only: a desktop
 * update or restart emptied it, and until the phone's snapshot
 * arrived the display fell back to the bare phone number. So the
 * desktop keeps its own durable copy of the same map here, in
 * localStorage — the established store for small per-conversation
 * UI state (chat colors, prefs), fail-soft like `prefs.ts`.
 *
 * The rule mirrors the phone's `PresenceLastSeenStore`: NO history
 * — just the latest timestamp per conversation, overwritten on
 * each update — capped at 200 conversations (newest first) so
 * nothing piles up. One key holds the whole map as a JSON object
 * (`{[conversationId]: lastSeenMs}`), like the phone's single
 * comma-joined string.
 *
 * The engine (`SyncEngine` in `src/lib/sync.ts`) owns the
 * write-through: it loads this store into `presenceByConversation`
 * at construction (so the display shows the last-known "Last seen
 * …" immediately after an update/restart), saves the map on every
 * live presence frame and every snapshot, and clears the store on
 * a cache wipe (a new hub's conversation ids are a different
 * namespace — the same reason the in-memory map clears there).
 * The display path (`resolvePresenceStatus` / ThreadView header)
 * does not change: it already reads the map.
 */

/** The localStorage key for the whole last-seen map. */
export const PRESENCE_LAST_SEEN_KEY = "relay.presenceLastSeen";

/** Cap on stored conversations, matching the phone's cap. */
export const PRESENCE_LAST_SEEN_MAX = 200;

/** Fail-soft read of the raw stored value (null when absent). */
function readStored(): string | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage.getItem(PRESENCE_LAST_SEEN_KEY);
  } catch {
    return null;
  }
}

/**
 * Load the persisted last-seen map: conversation id → epoch-millis
 * of the peer's last VIEWING signal. Fail-soft — a missing store, a
 * corrupt value, or a non-object all read as an empty map, so a bad
 * stored value can never break startup. Entries are validated
 * (non-empty string id, finite positive number timestamp) and the
 * map is capped at the newest 200.
 */
export function loadPresenceLastSeen(): Map<string, number> {
  const out = new Map<string, number>();
  const raw = readStored();
  if (raw === null) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return out;
  }
  const entries: [string, number][] = [];
  for (const [id, value] of Object.entries(parsed)) {
    if (id === "") continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      continue;
    }
    entries.push([id, value]);
  }
  // Newest first, capped — the same shape the phone stores.
  entries.sort((a, b) => b[1] - a[1]);
  for (const [id, value] of entries.slice(0, PRESENCE_LAST_SEEN_MAX)) {
    out.set(id, value);
  }
  return out;
}

/**
 * Persist the whole last-seen map (newest 200, by timestamp).
 * Fail-soft: an unavailable store just doesn't persist.
 */
export function savePresenceLastSeen(entries: Map<string, number>): void {
  const sorted = [...entries.entries()]
    .filter(
      ([id, value]) =>
        id !== "" &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        value > 0,
    )
    .sort((a, b) => b[1] - a[1])
    .slice(0, PRESENCE_LAST_SEEN_MAX);
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      PRESENCE_LAST_SEEN_KEY,
      JSON.stringify(Object.fromEntries(sorted)),
    );
  } catch {
    // Storage unavailable — the values just don't persist.
  }
}

/** Clear the persisted last-seen map (cache wipe / new hub). */
export function clearPresenceLastSeen(): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.removeItem(PRESENCE_LAST_SEEN_KEY);
  } catch {
    // Storage unavailable — nothing to clear.
  }
}
