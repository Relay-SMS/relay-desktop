/**
 * Error log — a permanent, user-facing troubleshooting aid (Kristin
 * decided 2026-11-17 it stays): when the app crashes or misbehaves,
 * the user copies this log from Settings → Advanced and sends it to
 * us, so real issues can be fixed from real reports.
 *
 * Local-only by design (Kristin's no-tracking rule): lines go to a
 * plain log file in the app data dir via the `log_diag` Rust command.
 * No network, no telemetry SDK, nothing leaves the machine — the user
 * views and copies the log in Settings herself.
 *
 * What lands here: uncaught JS errors and unhandled rejections
 * (message + top stack frames), React render crashes, Rust panics,
 * a 30 s heartbeat, and a warning when the previous session ended
 * without a clean shutdown. The `diag()` call sites scattered
 * through the code (grep `TEMP-DIAG`) are dev trace lines for the
 * media-heavy freeze investigation — still prunable, but the log
 * itself and the error capture are permanent.
 *
 * Privacy: NEVER log message text, phone numbers, or contact names.
 * Ids only (conversation / message / attachment ids are opaque
 * numbers), counts only, error codes only. Avatar download ids carry a
 * phone number — `sanitizeAttachmentId` strips them before any log
 * call. Stack frames are file paths + function names only. A freeze
 * leaves no crash to report, so the heartbeat is the signal: a gap in
 * the 30 s beats is when the UI thread stopped.
 */
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./link";
import { loadJson, saveJson } from "./prefs";

export type DiagLevel = "info" | "warn" | "error";

const DIAG_ENABLED_KEY = "relay.diagnostics.enabled";
/** One short "alive" line per beat — small at this interval. */
const HEARTBEAT_MS = 30_000;
/** A previous session whose last heartbeat is older than this, with no
 * clean "app closing" line after it, probably ended in a force-quit,
 * a crash, or the freeze. */
const PREVIOUS_RUN_GAP_MS = 5 * 60_000;
/** Longest error text kept in one log line. */
const MAX_ERROR_CHARS = 200;
/** Stack frames kept per error (the top frames name the crash site). */
const MAX_STACK_FRAMES = 3;
/** Longest single stack frame kept. */
const MAX_FRAME_CHARS = 90;
/** Longest formatted error kept in one log line (the Rust side caps
 * messages at 500 chars, so the cut lands the same either way). */
const MAX_ERROR_LOG_CHARS = 500;

let enabled = loadJson<boolean>(DIAG_ENABLED_KEY, false);
let initialized = false;

/** Whether diagnostics logging is on (the Settings toggle, default OFF). */
export function isDiagnosticsEnabled(): boolean {
  return enabled;
}

/**
 * Push the toggle's value to the Rust side, so Rust-side log lines
 * (HFP, badge, media, notifications) obey the same toggle as the
 * frontend `diag()` calls — the Rust side keeps its own flag because
 * localStorage is webview-side. Fire-and-forget: never throws, and
 * a no-op outside the desktop app. The Rust flag defaults to OFF,
 * so a missed push only ever loses lines, never leaks them.
 */
function pushDiagnosticsEnabled(next: boolean): void {
  if (!isTauri()) return;
  void invoke("set_diagnostics_enabled", { enabled: next }).catch(() => {});
}

/**
 * Flip the toggle (Settings). Persists; takes effect immediately, on
 * both sides — the Rust flag is pushed too, so Rust-side lines stop
 * with the frontend ones. The change itself is logged: the
 * "disabled" line goes out before either flag flips, so the log
 * shows why the lines stop; the "enabled" line goes out after the
 * push, so it lands.
 */
export function setDiagnosticsEnabled(next: boolean): void {
  if (!next) diag("info", "diagnostics disabled");
  enabled = next;
  saveJson(DIAG_ENABLED_KEY, next);
  pushDiagnosticsEnabled(next);
  if (next) diag("info", "diagnostics enabled");
}

/**
 * Fire-and-forget log line. Never throws, never blocks. No-op when
 * diagnostics are off or outside the desktop app.
 */
export function diag(level: DiagLevel, message: string): void {
  if (!enabled || !isTauri()) return;
  void invoke("log_diag", { level, message }).catch(() => {});
}

/**
 * Attachment ids are opaque numbers and safe to log — except avatar
 * downloads, whose id is `avatar:<phone-number>`. Those log as just
 * "avatar", never the number.
 */
export function sanitizeAttachmentId(id: string): string {
  return id.startsWith("avatar:") ? "avatar" : id;
}

/**
 * Start diagnostics (call once, from main.tsx): the app-start line,
 * JS error capture, the 30 s heartbeat, and the previous-run gap
 * check. Safe to call twice — the second call is a no-op. When the
 * toggle is off, the handlers and heartbeat are still installed but
 * every line is a no-op, so flipping the toggle back on resumes
 * logging without a restart.
 */
export function initDiagnostics(): void {
  if (initialized) return;
  initialized = true;
  if (!isTauri()) return;
  // The Rust side keeps its own copy of the toggle (localStorage is
  // webview-side) and defaults to OFF — push the stored value before
  // the first line, so Rust-side trace lines obey the toggle from
  // this launch on.
  pushDiagnosticsEnabled(enabled);
  diag("info", "app started");
  window.addEventListener("error", (event) => {
    // `event.error` carries the stack when the throw was an Error;
    // otherwise fall back to the message + location.
    const detail =
      event.error instanceof Error
        ? formatErrorForLog(event.error)
        : `${shorten(event.message)} at ${event.filename}:${event.lineno}`;
    diag("error", `window error: ${detail}`);
  });
  window.addEventListener("unhandledrejection", (event) => {
    diag("error", `unhandled rejection: ${formatErrorForLog(event.reason)}`);
  });
  // A clean close leaves a marker, so the next start can tell a
  // force-quit (or freeze) from a normal quit. Fire-and-forget — the
  // webview may die before the invoke lands, so a missing marker is
  // only a hint, never proof of a crash.
  window.addEventListener("beforeunload", () => {
    diag("info", "app closing");
  });
  window.setInterval(() => {
    diag("info", "heartbeat alive");
  }, HEARTBEAT_MS);
  void checkPreviousRun();
}

/**
 * Best-effort: if the log's last heartbeat is old and no clean "app
 * closing" line follows it, note it once. A missing or unreadable log
 * is not an error.
 */
async function checkPreviousRun(): Promise<void> {
  try {
    const text = await readDiagnostics();
    if (text.length === 0) return;
    const lines = text.split("\n").filter((line) => line.length > 0);
    if (lines.length === 0) return;
    let lastHeartbeat = -1;
    let lastClosing = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? "";
      if (lastHeartbeat === -1 && line.includes("heartbeat alive")) {
        lastHeartbeat = i;
      }
      if (lastClosing === -1 && line.includes("app closing")) {
        lastClosing = i;
      }
      if (lastHeartbeat !== -1 && lastClosing !== -1) break;
    }
    if (lastHeartbeat === -1) return;
    if (lastClosing > lastHeartbeat) return;
    const match = (lines[lastHeartbeat] ?? "").match(/^(\S+)/);
    const at = match ? Date.parse(match[1] ?? "") : Number.NaN;
    if (Number.isNaN(at)) return;
    if (Date.now() - at > PREVIOUS_RUN_GAP_MS) {
      diag(
        "warn",
        `previous session ended without a clean shutdown (last heartbeat ${new Date(at).toISOString()})`,
      );
    }
  } catch {
    // Best-effort only.
  }
}

/** The log's tail for the Settings view. "" when empty or unavailable. */
export async function readDiagnostics(): Promise<string> {
  if (!isTauri()) return "";
  try {
    return await invoke<string>("read_diagnostics");
  } catch {
    return "";
  }
}

/** Empty the log (Settings → Clear). Never throws. */
export async function clearDiagnostics(): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("clear_diagnostics");
  } catch {
    // Nothing to clear, or no bridge — either way, done.
  }
}

/**
 * One-line error text for the log: the message plus the top stack
 * frames (the frames name the crash site — a bare message rarely
 * does). Non-Errors log as their string form. Stack frames are file
 * paths + function names only, never message content. Pure — covered
 * by tests/diag.test.ts.
 */
export function formatErrorForLog(value: unknown): string {
  if (!(value instanceof Error)) return shorten(String(value));
  const frames = (value.stack ?? "")
    .split("\n")
    .slice(1) // The first stack line repeats "Name: message".
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, MAX_STACK_FRAMES)
    .map((line) => shorten(line, MAX_FRAME_CHARS));
  return shorten([shorten(value.message), ...frames].join(" | "), MAX_ERROR_LOG_CHARS);
}

function shorten(text: string, maxChars: number = MAX_ERROR_CHARS): string {
  const oneLine = text.replace(/[\r\n]+/g, " ");
  return oneLine.length > maxChars
    ? `${oneLine.slice(0, maxChars)}…`
    : oneLine;
}
