/**
 * node:test for the `.ics` builder in `src/lib/calendarEvent.ts`
 * (round 53). Pure — the Tauri save (write + open) runs only in
 * the app. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/calendarEvent.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildIcsEvent,
  CALENDAR_EVENT_DIR,
  CALENDAR_EVENT_PATH,
  escapeIcsText,
  foldIcsLine,
} from "../src/lib/calendarEvent.ts";

const UID = "test-uid@relay";
const NOW = new Date(Date.UTC(2026, 10, 24, 15, 30, 0));

describe("escapeIcsText", () => {
  test("escapes backslash, semicolon, comma, and newlines", () => {
    assert.equal(escapeIcsText("a;b,c\\d"), "a\\;b\\,c\\\\d");
    assert.equal(escapeIcsText("line1\nline2"), "line1\\nline2");
    assert.equal(escapeIcsText("line1\r\nline2"), "line1\\nline2");
    assert.equal(escapeIcsText("plain"), "plain");
  });
});

describe("foldIcsLine", () => {
  test("leaves a short line alone", () => {
    assert.equal(foldIcsLine("SUMMARY:Hi"), "SUMMARY:Hi");
  });

  test("folds a long line at 75 with a space continuation", () => {
    const line = `SUMMARY:${"x".repeat(100)}`;
    const folded = foldIcsLine(line);
    const parts = folded.split("\r\n");
    assert.equal(parts.length, 2);
    assert.equal(parts[0].length, 75);
    assert.ok(parts[1].startsWith(" "));
    assert.equal(parts[0] + parts[1].slice(1), line);
  });
});

describe("buildIcsEvent", () => {
  test("a timed event runs one hour, floating local time", () => {
    const ics = buildIcsEvent(
      {
        title: "Dinner at Maria's",
        detectedText: "Dec 5 at 3pm",
        start: new Date(2026, 11, 5, 15, 0, 0),
        hasTime: true,
      },
      { uid: UID, now: NOW },
    );
    assert.ok(ics.includes("BEGIN:VCALENDAR\r\n"));
    assert.ok(ics.includes("VERSION:2.0\r\n"));
    assert.ok(ics.includes("PRODID:-//Relay//Smart Actions//EN\r\n"));
    assert.ok(ics.includes(`UID:${UID}\r\n`));
    assert.ok(ics.includes("DTSTAMP:20261124T153000Z\r\n"));
    assert.ok(ics.includes("DTSTART:20261205T150000\r\n"));
    assert.ok(ics.includes("DTEND:20261205T160000\r\n"));
    assert.ok(ics.includes("SUMMARY:Dinner at Maria's\r\n"));
    assert.ok(
      ics.includes('DESCRIPTION:Detected in a message: "Dec 5 at 3pm"\r\n'),
    );
    assert.ok(ics.includes("END:VEVENT\r\nEND:VCALENDAR\r\n"));
  });

  test("an all-day event spans one day, DTEND exclusive", () => {
    const ics = buildIcsEvent(
      {
        title: "Trip",
        detectedText: "Dec 5",
        start: new Date(2026, 11, 5, 0, 0, 0),
        hasTime: false,
      },
      { uid: UID, now: NOW },
    );
    assert.ok(ics.includes("DTSTART;VALUE=DATE:20261205\r\n"));
    assert.ok(ics.includes("DTEND;VALUE=DATE:20261206\r\n"));
    assert.ok(!ics.includes("DTSTART:20261205T"));
  });

  test("the summary is escaped and the lines are CRLF", () => {
    const ics = buildIcsEvent(
      {
        title: "Meet Sam, bring notes; don't forget",
        detectedText: "tomorrow",
        start: new Date(2026, 10, 25, 0, 0, 0),
        hasTime: false,
      },
      { uid: UID, now: NOW },
    );
    assert.ok(
      ics.includes("SUMMARY:Meet Sam\\, bring notes\\; don't forget\r\n"),
    );
    // No bare LF anywhere — every line ends CRLF.
    assert.equal(ics.replace(/\r\n/g, "").includes("\n"), false);
  });

  test("a long title folds instead of breaking the line", () => {
    const ics = buildIcsEvent(
      {
        title: `A very long event title that keeps going past the seventy-five octet limit for one line`,
        detectedText: "tomorrow",
        start: new Date(2026, 10, 25, 0, 0, 0),
        hasTime: false,
      },
      { uid: UID, now: NOW },
    );
    const lines = ics.split("\r\n");
    assert.ok(lines.every((line) => line.length <= 75));
    // The folded summary still carries the whole title once
    // unfolded (CRLF + space removed).
    const unfolded = ics.replace(/\r\n /g, "");
    assert.ok(
      unfolded.includes(
        "A very long event title that keeps going past the seventy-five octet limit for one line",
      ),
    );
  });

  test("a missing uid generates one", () => {
    const ics = buildIcsEvent({
      title: "Hi",
      detectedText: "tomorrow",
      start: new Date(2026, 10, 25, 0, 0, 0),
      hasTime: false,
    });
    assert.match(ics, /UID:[A-Za-z0-9@.-]+\r\n/);
  });
});

/**
 * The write shape's fs-scope coverage (round 57 device bug, corrected
 * round 59): the save mkdirs the bare `attachments` dir, then writes
 * the `.ics` under it. A trailing `/**` scope entry never matches the
 * bare dir itself (glob 0.3.4: the `/` before `**` is a literal token,
 * so the dir fails the match before `**` is reached) — on device that
 * was `calendar event save failed (write): forbidden path:
 * .../attachments`, before any open was attempted. So the capability
 * must carry an EXACT `$APPDATA/attachments` entry on
 * `fs:allow-mkdir`. And the file write is a TEXT write
 * (`writeTextFile`), gated in tauri-plugin-fs 2.x by
 * `fs:allow-write-text-file` — NOT by `fs:allow-write-file` (the
 * BINARY write command, which the round-57 note wrongly claimed
 * covered it). The round-58 build failed the write with
 * `plugin:fs|write_text_file not allowed by ACL` for exactly that
 * reason. This pins all three halves so a capability cleanup or a
 * path move fails loudly here instead of on the phone.
 */
describe("calendar write fs-scope coverage", () => {
  /** The `allow` paths of one fs permission in default.json. */
  function allowPathsFor(identifier: string): string[] {
    const capability = JSON.parse(
      readFileSync(
        new URL("../src-tauri/capabilities/default.json", import.meta.url),
        "utf-8",
      ),
    ) as {
      permissions: Array<
        string | { identifier: string; allow?: Array<{ path?: string }> }
      >;
    };
    const permission = capability.permissions.find(
      (entry) => typeof entry === "object" && entry.identifier === identifier,
    ) as
      | { identifier: string; allow?: Array<{ path?: string }> }
      | undefined;
    assert.ok(permission, `missing capability permission ${identifier}`);
    return (permission.allow ?? []).map((entry) => entry.path ?? "");
  }

  test("the bare attachments dir has an exact mkdir scope entry", () => {
    assert.equal(CALENDAR_EVENT_DIR, "attachments");
    assert.ok(
      allowPathsFor("fs:allow-mkdir").includes("$APPDATA/attachments"),
      "fs:allow-mkdir must carry the exact $APPDATA/attachments entry — $APPDATA/attachments/** never matches the bare dir",
    );
  });

  test("the .ics file sits under the mkdir dir and its write matches **", () => {
    assert.equal(
      CALENDAR_EVENT_PATH,
      `${CALENDAR_EVENT_DIR}/relay-calendar-event.ics`,
    );
    // The write is `writeTextFile` — a TEXT command, so the entry
    // that must cover it is `fs:allow-write-text-file`, not the
    // binary `fs:allow-write-file` (round 59: the round-58 build
    // failed the write on exactly this distinction).
    assert.ok(
      allowPathsFor("fs:allow-write-text-file").includes(
        "$APPDATA/attachments/**",
      ),
      "fs:allow-write-text-file must keep $APPDATA/attachments/** for the .ics write — fs:allow-write-file (binary) does not gate writeTextFile",
    );
  });
});
