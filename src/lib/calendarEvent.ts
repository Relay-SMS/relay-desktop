/**
 * "Add to calendar" for a detected date/time (round 53): the
 * desktop has no system calendar API, so the action generates an
 * `.ics` file and opens it in the user's default calendar app —
 * no Google service involved (the calendar lives entirely on the
 * user's machine, in whatever app they already use).
 *
 * The save needs no dialog and no new Rust command: the file is
 * written to the app-data attachments dir under one stable name —
 * overwritten on every save, so nothing accumulates — and opened
 * with the external-open command (round 57: the opener plugin's
 * `openPath` inherits the AppImage environment and the calendar app
 * never appears — the same failure as the `mailto:` links), the same
 * write-then-open shape the detail pane uses for note files. The OS
 * picks the calendar app; when none is registered the open rejects
 * and the caller shows the failure inline (the date span stays
 * tappable for a retry).
 *
 * Scope note (round 57 device fix, corrected round 59): the `.ics`
 * write is a TEXT write — `writeTextFile` from
 * `@tauri-apps/plugin-fs` — and in tauri-plugin-fs 2.x that is a
 * distinct command gated by `fs:allow-write-text-file`, NOT by
 * `fs:allow-write-file` (the BINARY write command, which the round-57
 * note wrongly claimed covered it). The round-58 build failed the
 * write with `plugin:fs|write_text_file not allowed by ACL` because
 * no `fs:allow-write-text-file` entry existed. The capability
 * therefore carries one, scoped to `$APPDATA/attachments/**` — the
 * only path `writeTextFile` touches (it is used nowhere else; grep
 * it). The `mkdir("attachments")` before the write does NOT match a
 * trailing `/**` either — a trailing `/**` never matches the bare
 * directory itself (glob 0.3.4 tokenizes it as a literal `/` plus
 * `**`, so the dir fails the match before `**` is reached; on device
 * that was `forbidden path: .../attachments`). The capability
 * therefore carries an exact `$APPDATA/attachments` entry on
 * `fs:allow-mkdir` — do not remove it without moving the scratch
 * file a level deeper.
 * `tests/calendarEvent.test.ts` pins all three halves of this shape.
 *
 * The `.ics` itself is pure (`buildIcsEvent`, covered by
 * `tests/calendarEvent.test.ts`): RFC 5545 text with escaped +
 * folded lines, a floating local start (no TZID — the desktop
 * carries no timezone database, and a floating time is what the
 * message meant), a 1-hour default duration for timed events,
 * and an all-day event when no time was given.
 */

import { BaseDirectory } from "@tauri-apps/api/path";
import { writeTextFile, mkdir } from "@tauri-apps/plugin-fs";
import { openExternalPath } from "./externalOpen";
import { absolutePathFor } from "./attachments";
import { diag, formatErrorForLog } from "./diag";

/** The app-data-relative path of the one scratch event file. */
export const CALENDAR_EVENT_PATH = "attachments/relay-calendar-event.ics";
/** Its parent dir (created before the first write — the fs plugin
 * does not create parent directories). */
export const CALENDAR_EVENT_DIR = "attachments";

export interface CalendarEventInput {
  /** The event title (the message body, trimmed — see BubbleText). */
  title: string;
  /** The detected date/time text (goes in the description). */
  detectedText: string;
  /** The parsed start. */
  start: Date;
  /** True when a time was given (else an all-day event). */
  hasTime: boolean;
}

/** Escape one ICS text value (RFC 5545 §3.3.11): backslash, then
 * semicolon, comma, and newlines. */
export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/** Fold one ICS line at 75 octets (RFC 5545 §3.1): continuation
 * lines start with a single space. ASCII is folded by character
 * count (a multi-byte character may push a folded line a byte or
 * two past 75 — calendar apps tolerate that; the alternative is
 * splitting a UTF-8 sequence, which they don't). */
export function foldIcsLine(line: string): string {
  if (line.length <= 75) return line;
  const chunks: string[] = [];
  let rest = line;
  chunks.push(rest.slice(0, 75));
  rest = rest.slice(75);
  while (rest.length > 0) {
    chunks.push(` ${rest.slice(0, 74)}`);
    rest = rest.slice(74);
  }
  return chunks.join("\r\n");
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** `Date` → `YYYYMMDDTHHMMSS` (floating local time). */
function formatIcsDateTime(date: Date): string {
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

/** `Date` → `YYYYMMDD` (an all-day date). */
function formatIcsDate(date: Date): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
}

/** `Date` → `YYYYMMDDTHHMMSSZ` (UTC, for DTSTAMP). */
function formatIcsUtc(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `T${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  );
}

/**
 * The `.ics` text for one event. `uid` is the event id (a random
 * one is generated when omitted); `now` is the DTSTAMP (injectable
 * for tests). A timed event runs 1 hour; an all-day event runs one
 * day (DTEND is exclusive, so the day after). CRLF line endings,
 * per the spec.
 */
export function buildIcsEvent(
  input: CalendarEventInput,
  opts?: { uid?: string; now?: Date },
): string {
  const uid =
    opts?.uid ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}@relay`;
  const stamp = formatIcsUtc(opts?.now ?? new Date());
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Relay//Smart Actions//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${stamp}`,
  ];
  if (input.hasTime) {
    const end = new Date(input.start.getTime() + 60 * 60 * 1000);
    lines.push(`DTSTART:${formatIcsDateTime(input.start)}`);
    lines.push(`DTEND:${formatIcsDateTime(end)}`);
  } else {
    const end = new Date(input.start);
    end.setDate(end.getDate() + 1);
    lines.push(`DTSTART;VALUE=DATE:${formatIcsDate(input.start)}`);
    lines.push(`DTEND;VALUE=DATE:${formatIcsDate(end)}`);
  }
  lines.push(`SUMMARY:${escapeIcsText(input.title)}`);
  lines.push(
    `DESCRIPTION:${escapeIcsText(`Detected in a message: "${input.detectedText}"`)}`,
  );
  lines.push("END:VEVENT");
  lines.push("END:VCALENDAR");
  return lines.map(foldIcsLine).join("\r\n") + "\r\n";
}

/**
 * Save the event's `.ics` to the scratch file and open it in the
 * user's default calendar app. Resolves once the app is launched;
 * rejects when the write or the open fails (the caller shows the
 * failure — no calendar app registered is the common cause). The
 * two steps log separately — a Tauri invoke rejection is a string,
 * not an `Error`, so the old `err instanceof Error ? err.message :
 * "unknown"` discarded the real message and every failure looked
 * the same; the step + the string form now say which half failed
 * and why. No paths are logged (the path names the user).
 */
export async function saveCalendarEvent(
  input: CalendarEventInput,
): Promise<void> {
  const ics = buildIcsEvent(input);
  try {
    await mkdir(CALENDAR_EVENT_DIR, {
      baseDir: BaseDirectory.AppData,
      recursive: true,
    });
    await writeTextFile(CALENDAR_EVENT_PATH, ics, {
      baseDir: BaseDirectory.AppData,
    });
  } catch (err: unknown) {
    diag(
      "error",
      `calendar event save failed (write): ${formatErrorForLog(err)}`,
    );
    throw err;
  }
  try {
    await openExternalPath(await absolutePathFor(CALENDAR_EVENT_PATH));
  } catch (err: unknown) {
    diag(
      "error",
      `calendar event save failed (open): ${formatErrorForLog(err)}`,
    );
    throw err;
  }
}
