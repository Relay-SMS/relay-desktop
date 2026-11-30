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
 * The phone does NOT forward presence yet (no `PresenceSyncForwarder`
 * on the hub — only typing has one): until it does, the engine's map
 * stays empty and the header keeps the phone number, exactly like
 * mobile with no signal. The frame the phone must send is documented
 * on `onPresence` in `sync.ts`.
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
 * 1:1 only — the phone's presence packet is 1:1 (no group id), so
 * groups never get an entry.
 */
export type PresenceByConversation = Record<string, number>;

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
