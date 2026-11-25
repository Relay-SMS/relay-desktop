/**
 * node:test for the `.ics` builder in `src/lib/calendarEvent.ts`
 * (round 53). Pure — the Tauri save (write + open) runs only in
 * the app. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/calendarEvent.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildIcsEvent,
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
