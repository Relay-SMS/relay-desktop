/**
 * Auto-link: the pure logic behind "scan the QR and the desktop links
 * itself". While the pairing QR is shown and the device isn't
 * connected, the settings section runs a loop — mDNS scan, try each
 * phone found — instead of asking for a "Find your phone" tap and a
 * "Connect" tap. The backend retries each phone's auth in the
 * background too (the Rust run loop keeps attempting after ANY
 * failure, unknown-device included), so the loop only has to get one
 * connect attempt started per phone; the connection-state event flips
 * the app to connected once the phone registers this device.
 *
 * The wait state spans scan → confirm tap → next retry succeeds: the
 * phone shows a confirm dialog after scanning and only the confirm
 * tap registers the device, so "waiting" covers the whole gap, not
 * just the scan itself.
 *
 * Everything here is pure and unit-testable without Tauri — the
 * settings section wires the loop (scan/connect invokes, cancellation,
 * disconnect-on-stop) around these helpers. This module deliberately
 * imports nothing from `./link`: the node tests can't load the Tauri
 * bridge, so the unknown-device match below mirrors `isUnknownDevice`
 * in `link.ts` (same regex) instead of importing it.
 */

/** How long each auto-link mDNS scan listens, in seconds. */
export const AUTO_LINK_SCAN_TIMEOUT_SECS = 5;

/**
 * Longest the loop parks while one phone's first connect attempt is
 * still in flight (the backend waits up to 20 s for it to resolve).
 * After this the loop resumes cycling instead of waiting forever.
 */
export const AUTO_LINK_MAX_WAIT_MS = 60_000;

/**
 * Delay between auto-link cycles, by consecutive failed cycle (a
 * cycle fails when no phone accepted the connection): 3 s, 5 s, 10 s,
 * 20 s, then 30 s. Each cycle already takes seconds on its own (a 5 s
 * scan plus a connect attempt per phone), so the loop never spins.
 */
export const AUTO_LINK_CYCLE_DELAYS_MS = [3000, 5000, 10000, 20000, 30000];

/** Delay before the next cycle after `failedCycles` failed cycles. */
export function nextCycleDelayMs(failedCycles: number): number {
  const idx = Math.min(
    Math.max(failedCycles, 1) - 1,
    AUTO_LINK_CYCLE_DELAYS_MS.length - 1,
  );
  return AUTO_LINK_CYCLE_DELAYS_MS[idx];
}

/**
 * What a connect failure means for the auto-link loop:
 * - `"wait"`: the phone hasn't registered this device yet — the scan
 *   and confirm tap are still pending. A calm wait state, not an
 *   error; keep cycling.
 * - `"show"`: anything else (bad signature, protocol refusal, TLS /
 *   fingerprint failure, unreachable host, scan or command failure).
 *   Shown verbatim in the section and retried while the QR is open.
 *
 * There is deliberately no `"revoked"` case: the phone never sends
 * `revoked` as an auth-failure reason — revocation arrives as a
 * `revoked` frame on an already-authenticated session, and a removed
 * device that re-authenticates gets `unknown_device` instead. If a
 * `revoked` string ever did appear here it classifies as `"show"`,
 * which is the safe default (visible, never silently a wait).
 */
export type AutoLinkFailureKind = "wait" | "show";

export function classifyConnectFailure(
  error: string | undefined,
): AutoLinkFailureKind {
  return /unknown[_\s-]?device/i.test(error ?? "") ? "wait" : "show";
}

/** What the auto-link status display is doing right now. */
export type AutoLinkPhase =
  | "idle"
  | "scanning"
  | "connecting"
  | "waiting"
  | "error";

export interface AutoLinkViewState {
  phase: AutoLinkPhase;
  /** Name of the phone the loop is currently trying (or last tried). */
  phoneName?: string;
  /**
   * True once a cycle has ended with ONLY unknown-device failures:
   * the Connection row shows the calm wait line instead of flickering
   * between "Connecting…" and the failure text while the backend
   * retries. Cleared by any show-kind failure or when the loop stops.
   */
  waitOnly: boolean;
  /** True when the last scan completed with no phones found. */
  noPhonesFound: boolean;
  /** Show-kind failure lines from the latest cycle, newest first. */
  errors: string[];
  /** Raw unknown-device error from the latest cycle, shown muted under
   * the wait line so the failure detail stays visible (debugging). */
  waitDetail?: string;
}

export function initialAutoLinkState(): AutoLinkViewState {
  return {
    phase: "idle",
    waitOnly: false,
    noPhonesFound: false,
    errors: [],
  };
}

/** Cap on the failure lines shown at once (newest first). */
export const MAX_AUTO_LINK_ERROR_LINES = 3;

/**
 * Prepend a failure line, dropping a consecutive duplicate and capping
 * the list — the display shows the latest failures without growing.
 */
export function addErrorLine(lines: string[], line: string): string[] {
  const next = lines[0] === line ? lines : [line, ...lines];
  return next.slice(0, MAX_AUTO_LINK_ERROR_LINES);
}

/** The primary status line for the auto-link display. */
export function autoLinkStatusLine(state: AutoLinkViewState): string {
  switch (state.phase) {
    case "scanning":
      return state.noPhonesFound
        ? "No phone found yet — looking again…"
        : "Looking for your phone…";
    case "connecting":
      return state.phoneName
        ? `Found ${state.phoneName}, connecting…`
        : "Connecting…";
    case "waiting":
      return "Waiting for the scan…";
    case "error":
      return "Couldn't connect — retrying…";
    default:
      return "";
  }
}

/**
 * Order the phones for one cycle: rotate so the cycle starts with the
 * phone AFTER the one tried last, so with several phones each gets
 * its turn as the last-tried phone — the one whose backend retry task
 * stays alive between cycles. When the last-tried phone isn't in this
 * scan (or there was none), keep discovery order. Never mutates.
 */
export function orderPhonesForCycle<T extends { hub_id: string }>(
  phones: T[],
  lastTriedHubId: string | null,
): T[] {
  if (lastTriedHubId === null || phones.length < 2) return [...phones];
  const lastIdx = phones.findIndex((p) => p.hub_id === lastTriedHubId);
  if (lastIdx < 0) return [...phones];
  const start = (lastIdx + 1) % phones.length;
  return [...phones.slice(start), ...phones.slice(0, start)];
}

/**
 * True when a backend retry task is already running for this phone,
 * so the loop must NOT call `connectToPhone` for it: `connect`
 * stops the old task first, and a re-dial would abort the task that
 * is already retrying this phone's auth and reset its backoff and
 * re-discovery counters (the same fight the auto-connect watch
 * avoids by scanning only while `disconnected` — see
 * `autoConnect.ts`). The task retries after ANY failure, a transient
 * `unknown_device` included, so re-dialling buys nothing and only
 * delays the recovery.
 *
 * A task is recognised by the live state plus whose phone it is for:
 * `connecting` / `failed` means a task is running (the only `failed`
 * without a task is a connect that failed before the task started —
 * no app data dir / no device identity — which no retry can fix),
 * and the task belongs to this phone when the phone is the one the
 * loop tried last, or the linked hub the auto-connect watch dials
 * (the watch starts its task at startup, before this section opens,
 * and the loop must not abort it on its first cycle). A `failed`
 * status carries no hub id, so the loop's own bookkeeping — the
 * last-tried id and the recorded cache owner — is what identifies
 * the phone. A different phone still gets its turn: trying another
 * phone is the one reason to abort a task.
 */
export function hasLiveRetryTask(
  phoneHubId: string,
  lastTriedHubId: string | null,
  linkedHubId: string | null,
  state: "disconnected" | "connecting" | "connected" | "failed",
): boolean {
  if (state !== "connecting" && state !== "failed") return false;
  if (lastTriedHubId !== null && phoneHubId === lastTriedHubId) return true;
  if (linkedHubId && phoneHubId === linkedHubId) return true;
  return false;
}
