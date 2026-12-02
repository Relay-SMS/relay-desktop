/**
 * Round 69, item 3(b) — contact presence ("Active now" / "Last seen …"),
 * the desktop port of mobile round 67. Pure logic, mirroring the phone's
 * `PresencePolicy` exactly (same 45 s active window, same Telegram-style
 * buckets, same wording) so the two apps agree on what "active" means
 * and when a bucket flips. No Tauri imports, no state — the engine
 * (`src/lib/sync.ts`) owns the live per-conversation last-seen map
 * fed by `presence` frames; this module resolves that map to header
 * text, following the `typing.ts` split.
 *
 * The phone forwards presence (a `PresenceSyncForwarder` on the hub,
 * round 69) and sends the full last-seen set on (re)connect (the
 * presence snapshot, round 71, item 7); the engine (`src/lib/sync.ts`)
 * owns the live per-conversation last-seen map fed by `presence`
 * frames, and this module resolves that map to header text,
 * following the `typing.ts` split.
 */

/** A peer counts as "Active now" this long after its last VIEWING. */
export const PRESENCE_ACTIVE_WINDOW_MS = 45_000;

/**
 * How often the header re-resolves a last-seen bucket while one is
 * shown (mobile's `PRESENCE_TICK_MS` — the buckets only move on
 * minute boundaries, so 60 s is exact).
 */
export const PRESENCE_TICK_MS = 60_000;

/**
 * How often the header re-checks while "Active now" is shown: the
 * active window is 45 s and the ticker is what flips it off, so a
 * 60 s tick would leave a stale "Active now" up to a minute — 5 s
 * keeps the flip prompt without a 1 s timer.
 */
export const PRESENCE_ACTIVE_TICK_MS = 5_000;

/**
 * The live presence snapshot for the app shell: conversation id →
 * the epoch-millis of the peer's last VIEWING signal (receipt time
 * on this desktop's clock). Only conversations with a signal appear.
 * 1:1 only — a group conversation's presence lives in
 * `GroupPresenceByConversation` instead (per member), so groups
 * never get an entry here.
 */
export type PresenceByConversation = Record<string, number>;

/** One group member's last VIEWING signal (sender = canonical address). */
export interface GroupPresenceMember {
  sender: string;
  lastSeenMs: number;
}

/**
 * The live group-presence snapshot for the app shell (round 72,
 * item 3): group conversation id → member address → the
 * epoch-millis of that member's last VIEWING signal (receipt time
 * on this desktop's clock). Only members with a signal appear.
 * Live only — the phone's presence snapshot carries no per-member
 * group entries, so this map is in-memory (it clears on a cache
 * wipe, like the 1:1 map) and fills from live `presence` frames.
 * Entries age naturally: the header re-resolves against `now`, so
 * a stale timestamp reads as "Last seen …", never as active.
 */
export type GroupPresenceByConversation = Record<
  string,
  Record<string, number>
>;

/**
 * Bump one last-seen entry FORWARD only: an incoming message is
 * proof the sender was active at its timestamp, so the stored
 * last-seen advances to it — but never backwards (an out-of-order
 * or old message must not rewind a fresher VIEWING signal).
 * Returns true when the map changed. Invalid candidates (blank
 * key, non-finite / non-positive timestamp) never write.
 */
export function bumpLastSeenForward(
  map: Map<string, number>,
  key: string,
  timestampMs: number,
): boolean {
  if (key === "" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return false;
  }
  const current = map.get(key) ?? 0;
  if (timestampMs <= current) return false;
  map.set(key, timestampMs);
  return true;
}

/** Whether the peer counts as active from a signal last seen at [lastSeenMs]. */
export function isPresenceActive(lastSeenMs: number, nowMs: number): boolean {
  return nowMs - lastSeenMs <= PRESENCE_ACTIVE_WINDOW_MS;
}

/**
 * A last-seen bucket, Telegram-style — the phone's
 * `PresencePolicy.LastSeenBucket`, in the same order and with the same
 * boundaries: under a minute, the minutes, "an hour" for the second
 * hour, the hours, "yesterday" for the second day, the days up to a
 * week, and "a long time ago" past that. A negative age (clock skew)
 * reads as just now.
 */
export type LastSeenBucket =
  | { kind: "justNow" }
  | { kind: "minutes"; minutes: number }
  | { kind: "anHour" }
  | { kind: "hours"; hours: number }
  | { kind: "yesterday" }
  | { kind: "days"; days: number }
  | { kind: "longAgo" };

export function lastSeenBucket(lastSeenMs: number, nowMs: number): LastSeenBucket {
  const ageMs = nowMs - lastSeenMs;
  const minuteMs = 60_000;
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  if (ageMs < minuteMs) return { kind: "justNow" };
  if (ageMs < hourMs) return { kind: "minutes", minutes: Math.floor(ageMs / minuteMs) };
  if (ageMs < 2 * hourMs) return { kind: "anHour" };
  if (ageMs < dayMs) return { kind: "hours", hours: Math.floor(ageMs / hourMs) };
  if (ageMs < 2 * dayMs) return { kind: "yesterday" };
  if (ageMs < 7 * dayMs) return { kind: "days", days: Math.floor(ageMs / dayMs) };
  return { kind: "longAgo" };
}

/**
 * The header status for one last-seen timestamp — mobile's
 * `PresenceStatus` (`ThreadPresenceSubtitle.rememberPresenceStatus`):
 * green "Active now" inside the window, grey "Last seen …" after it.
 * Null when there is no signal (`lastSeenMs` <= 0) — the header keeps
 * the phone number then, like mobile with no presence.
 */
export function resolvePresenceStatus(
  lastSeenMs: number,
  nowMs: number,
): { text: string; active: boolean } | null {
  if (lastSeenMs <= 0) return null;
  if (isPresenceActive(lastSeenMs, nowMs)) {
    return { text: "Active now", active: true };
  }
  const bucket = lastSeenBucket(lastSeenMs, nowMs);
  switch (bucket.kind) {
    case "justNow":
      return { text: "Last seen just now", active: false };
    case "minutes":
      return { text: `Last seen ${bucket.minutes} mins ago`, active: false };
    case "anHour":
      return { text: "Last seen an hour ago", active: false };
    case "hours":
      return { text: `Last seen ${bucket.hours} hours ago`, active: false };
    case "yesterday":
      return { text: "Last seen yesterday", active: false };
    case "days":
      return { text: `Last seen ${bucket.days} days ago`, active: false };
    case "longAgo":
      return { text: "Last seen a long time ago", active: false };
  }
}

/**
 * The header status for a group's members (round 72, item 3) —
 * the group counterpart of `resolvePresenceStatus`, per member:
 *
 * - one or more members inside the active window → "{names} active
 *   now" (green), the active members' display names joined with
 *   ", ";
 * - nobody active but members with a signal → the most recently
 *   seen member's "Last seen …" (grey), e.g. "Alice last seen 5
 *   mins ago" — the 1:1 wording with the member's name in front
 *   (the leading "Last" lowercases to "last");
 * - no member with a signal → null, and the header keeps the
 *   member list, like a 1:1 with no presence.
 *
 * `resolveName` turns a member's canonical address into its display
 * name (contact name, else the formatted number) — the caller owns
 * that mapping, this module owns the wording.
 */
export function resolveGroupPresenceStatus(
  members: GroupPresenceMember[],
  nowMs: number,
  resolveName: (sender: string) => string,
): { text: string; active: boolean } | null {
  const known = members.filter((m) => m.lastSeenMs > 0);
  if (known.length === 0) return null;
  const active = known.filter((m) => isPresenceActive(m.lastSeenMs, nowMs));
  if (active.length > 0) {
    const names = active.map((m) => resolveName(m.sender));
    return { text: `${names.join(", ")} active now`, active: true };
  }
  const latest = known.reduce((a, b) =>
    b.lastSeenMs > a.lastSeenMs ? b : a,
  );
  const status = resolvePresenceStatus(latest.lastSeenMs, nowMs);
  if (status === null) return null;
  const lastSeen =
    status.text.charAt(0).toLowerCase() + status.text.slice(1);
  return { text: `${resolveName(latest.sender)} ${lastSeen}`, active: false };
}
