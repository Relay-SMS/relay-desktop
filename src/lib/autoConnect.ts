/**
 * Auto-connect: the pure logic behind "the desktop links itself to the
 * phone it already knows". Two behaviors share one watch:
 *
 * - Startup: when the app opens and a phone was previously linked, the
 *   app connects in the background on its own — no visit to Linked
 *   devices, no QR, no tap.
 * - Background watch: while the app runs disconnected, it keeps
 *   scanning, so when the phone comes back onto the Wi-Fi the desktop
 *   connects and pulls in the new messages.
 * - Remote re-dial: when the phone is not on the LAN at all (it is
 *   out), the watch dials the last-known tunnel address from the
 *   backend's store instead — once per activation, after a couple of
 *   failed LAN scans. The backend's retry task owns the connection
 *   from there (it keeps retrying the tunnel address and re-runs
 *   discovery, so a phone coming home still switches to the LAN).
 *
 * How the linked hub is known: the cache owner record
 * (`relay.cacheHubId` in localStorage — see `cacheHub.ts`). It holds
 * the hub id once a sync request has gone out to that hub, `""` after
 * a wipe (re-sync / forget), and `null` on a fresh install (or an
 * install from before the record existed). The watch only ever dials
 * the recorded hub, matched by its stable hub id — never by name or
 * IP, both of which can change or collide. A fresh install has no
 * record, so the watch never scans and never connects.
 *
 * The watch only has to get ONE connect started. Once
 * `connect_to_phone` returns, the backend's retry task owns the
 * connection: it retries after ANY failure with backoff and re-runs
 * mDNS discovery after 3 consecutive failures to find the same hub at
 * a new address (see `run_loop` in `src-tauri/src/channel.rs`). That
 * is why the watch scans ONLY while the state is `disconnected`, and
 * deliberately NOT while `failed`: a `failed` status means the retry
 * task is already running, and another connect would abort it
 * (`ChannelManager::connect` stops the old task first) and reset its
 * backoff and re-discovery counters — the watch would fight the very
 * loop that already handles the phone coming home. The only `failed`
 * without a task is a connect that failed before the task started
 * (no app data dir / no device identity), which no retry can fix.
 *
 * Explicit disconnect: when the user deliberately disconnects
 * (Settings → Linked devices → Disconnect), the watch stays off until
 * they reconnect manually or restart the app. The flag lives in App
 * state (session-only — a restart starts unsuppressed) and the pure
 * gate below just reads it. Revocation suppresses the same way: the
 * backend reports a revoked device as `disconnected` with a
 * `revoked: …` error, and re-dialling that hub would only fail auth
 * (`unknown_device`) and retry forever — only a fresh pairing can
 * link again.
 *
 * Everything here is pure and unit-testable without Tauri — App wires
 * the loop (scan/connect invokes, cancellation) around these helpers.
 * This module deliberately imports nothing from `./link`: the node
 * tests can't load the Tauri bridge, so the connection state is its
 * own string union here (same literals as `ConnectionState`) and the
 * revoked match mirrors the backend's `auth_failed_message("revoked")`
 * instead of importing anything.
 */

/** How long each auto-connect mDNS scan listens, in seconds. */
export const AUTO_CONNECT_SCAN_TIMEOUT_SECS = 5;

/**
 * Delay between auto-connect scans, by consecutive failed scan (a scan
 * fails when the known hub isn't in it, or the scan itself errors):
 * 30 s, 45 s, then 60 s. The first scan runs at once, with no delay —
 * at startup the phone is usually already home. Each scan already
 * takes 5 s on its own, so the loop never spins.
 */
export const AUTO_CONNECT_SCAN_DELAYS_MS = [30_000, 45_000, 60_000];

/** Delay before the next scan after `failedScans` failed scans. */
export function nextScanDelayMs(failedScans: number): number {
  const idx = Math.min(
    Math.max(failedScans, 1) - 1,
    AUTO_CONNECT_SCAN_DELAYS_MS.length - 1,
  );
  return AUTO_CONNECT_SCAN_DELAYS_MS[idx];
}

/**
 * Failed LAN scans before the watch tries the remote re-dial: two
 * misses means the phone is probably not on this network at all (one
 * miss could just be a slow mDNS answer), and the LAN scan stays the
 * first move — the tunnel dial is the fallback, not the default.
 */
export const REMOTE_DIAL_AFTER_FAILED_SCANS = 2;

/**
 * Whether the remote re-dial is due: enough failed LAN scans, and not
 * already tried this activation. The dial happens once per activation
 * — after it the backend's retry task owns the connection (or, if the
 * dial itself failed to start a task, the LAN scans keep running and
 * the re-dial is not worth repeating).
 */
export function remoteDialDue(failedScans: number, tried: boolean): boolean {
  return !tried && failedScans >= REMOTE_DIAL_AFTER_FAILED_SCANS;
}

/**
 * The linked hub's stored tunnel address, from the backend's
 * last-known store (`listKnownHubs`) — the address the remote re-dial
 * dials. `null` when the hub has no stored tunnel address (never seen
 * one, or an older phone build that never reported it) or no hub is
 * linked. Never mutates.
 */
export function findKnownHubTunnelIp(
  hubs: { hub_id: string; tunnel_ip?: string | null }[],
  linkedHubId: string | null,
): string | null {
  if (!linkedHubId) return null;
  const hub = hubs.find((h) => h.hub_id === linkedHubId);
  const tunnelIp = hub?.tunnel_ip;
  return tunnelIp ? tunnelIp : null;
}

/** The connection states, as the backend reports them (see `link.ts`). */
export type AutoConnectState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "failed";

/**
 * True when a status error means the hub phone removed this device:
 * the backend reports revocation as `disconnected` with the error
 * `revoked: this device was removed from the hub phone — re-pair to
 * link it again`. Anchored — a revocation is only ever the leading
 * reason code, never a word inside another failure.
 */
export function isRevokedError(error: string | undefined): boolean {
  return /^revoked:/i.test(error ?? "");
}

/**
 * The known hub in one scan's results, by its stable hub id — the id
 * in the mDNS TXT record, not the name (two hubs can share a name)
 * and not the address (it changes while the phone is away). An empty
 * or missing linked id never matches: there is no known hub then.
 * Never mutates.
 */
export function findKnownHub<T extends { hub_id: string }>(
  phones: T[],
  linkedHubId: string | null,
): T | null {
  if (!linkedHubId) return null;
  return phones.find((p) => p.hub_id === linkedHubId) ?? null;
}

/** Everything the watch gate needs, as plain values. */
export interface AutoConnectGate {
  /** True when the page runs inside the Tauri webview. */
  available: boolean;
  /**
   * The recorded cache owner (`relay.cacheHubId`): the linked hub's
   * id, `""` after a wipe, `null` when never recorded.
   */
  linkedHubId: string | null;
  /** The live connection state. */
  state: AutoConnectState;
  /** The live status error, when any (revocation arrives here). */
  error?: string;
  /** True after the user deliberately disconnected this session. */
  userDisconnected: boolean;
}

/**
 * Whether the background watch may scan right now. All of these must
 * hold: inside the desktop app, a hub was previously linked, the
 * state is `disconnected` (connecting/connected need no watch, and
 * `failed` means the backend retry task is already running — see the
 * header), the user hasn't deliberately disconnected this session,
 * and the phone hasn't revoked this device.
 */
export function shouldWatch(gate: AutoConnectGate): boolean {
  if (!gate.available) return false;
  if (!gate.linkedHubId) return false;
  if (gate.state !== "disconnected") return false;
  if (gate.userDisconnected) return false;
  if (isRevokedError(gate.error)) return false;
  return true;
}

/**
 * Whether a connection state lifts the explicit-disconnect
 * suppression: any connect in flight means someone — the user tapping
 * Connect, or the watch itself — wants the connection. A later
 * deliberate disconnect sets the suppression again.
 */
export function clearsSuppression(state: AutoConnectState): boolean {
  return state === "connecting" || state === "connected";
}

/**
 * What the thread pane's empty state shows below the brand mark:
 * - `select` — "Select a conversation to start messaging." (only
 *   once connected; before that it tells the user to do something
 *   they can't do yet).
 * - `connecting` — the spinner + "Connecting to your phone..." (the
 *   app is reaching the phone it already knows).
 * - `link` — the "Link your phone..." hint + Link device button
 *   (the path back to Settings → Connect).
 */
export type ThreadEmptyState = "select" | "connecting" | "link";

/** Everything the empty-state decision needs, as plain values. */
export interface ThreadEmptyStateInput {
  /** True when the cache owner record holds a hub id — a phone was
   * linked before. `""` (wiped) and `null` (never recorded) both
   * count as never linked, the same reading the watch uses. */
  linkedBefore: boolean;
  /** The live connection state. */
  state: AutoConnectState;
  /** True after the user deliberately disconnected this session. */
  suppressed: boolean;
  /** The live status error, when any (revocation arrives here). */
  error?: string;
}

/**
 * Which empty-state variant shows. Connected → the select line. A
 * deliberate disconnect, a never-linked install, or a revocation
 * (nothing is trying to connect then — the watch stays off and only
 * a fresh pairing links again) → the Link prompt. Everything else
 * is a linked phone the app is actively reaching: `connecting`,
 * `failed` (the backend retry task owns the retries), or
 * `disconnected` (the watch is scanning for the known hub) → the
 * spinner. The Link prompt never shows for a linked phone the app
 * is still trying to reach — at launch that would flash "Link your
 * phone" for a phone that is already linked.
 */
export function threadEmptyState(input: ThreadEmptyStateInput): ThreadEmptyState {
  if (input.state === "connected") return "select";
  if (input.suppressed) return "link";
  if (!input.linkedBefore) return "link";
  if (isRevokedError(input.error)) return "link";
  return "connecting";
}
