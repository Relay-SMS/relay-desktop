/**
 * node:test for the schedule-time logic in `src/lib/scheduleTime.ts`:
 * the four preset send times (15-minute dedupe + backfill) and the
 * 12-hour custom time controls (parse, normalize, step). Run with plain
 * node (no test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/scheduleTime.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultCustomDateTime,
  formatScheduledFor,
  normalizeHour,
  normalizeMinute,
  parseCustomDateTime,
  presetLabel,
  sanitizeTimeDigits,
  schedulePresets,
  stepHour,
  stepMinute,
  to12Hour,
  to24Hour,
  toLocalDateValue,
} from "../src/lib/scheduleTime.ts";

/** A local-time timestamp, so the tests hold in any timezone. */
function at(year: number, month: number, day: number, hour: number, minute: number): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

const MINUTE_MS = 60_000;

describe("schedulePresets", () => {
  test("returns four presets, sorted ascending, all in the future", () => {
    const now = at(2026, 11, 20, 10, 30);
    const presets = schedulePresets(now);
    assert.equal(presets.length, 4);
    for (let i = 1; i < presets.length; i++) {
      assert.ok(presets[i].epochMillis > presets[i - 1].epochMillis);
    }
    for (const preset of presets) {
      assert.ok(preset.epochMillis > now);
    }
  });

  test("the four presets are in-1-hour, 8 PM, 9 AM, noon when nothing collides", () => {
    const now = at(2026, 11, 20, 10, 30);
    const presets = schedulePresets(now);
    assert.deepEqual(
      presets.map((p) => p.epochMillis),
      [
        at(2026, 11, 20, 11, 30), // in 1 hour
        at(2026, 11, 20, 12, 0), // today noon
        at(2026, 11, 20, 20, 0), // tonight 8 PM
        at(2026, 11, 21, 9, 0), // tomorrow 9 AM
      ],
    );
    assert.equal(presets[0].isInOneHour, true);
  });

  test("'tonight 8 PM' rolls to tomorrow once 8 PM has passed", () => {
    const now = at(2026, 11, 20, 21, 15);
    const presets = schedulePresets(now);
    assert.ok(presets.some((p) => p.epochMillis === at(2026, 11, 21, 20, 0)));
    assert.ok(!presets.some((p) => p.epochMillis === at(2026, 11, 20, 20, 0)));
    const eightPm = presets.find((p) => p.epochMillis === at(2026, 11, 21, 20, 0))!;
    assert.ok(presetLabel(eightPm, now).startsWith("Tomorrow, "));
    assert.ok(presetLabel(eightPm, now).includes("8:00"));
  });

  test("'tonight 8 PM' stays today before 8 PM", () => {
    const now = at(2026, 11, 20, 17, 0);
    const presets = schedulePresets(now);
    assert.ok(presets.some((p) => p.epochMillis === at(2026, 11, 20, 20, 0)));
    const eightPm = presets.find((p) => p.epochMillis === at(2026, 11, 20, 20, 0))!;
    assert.ok(presetLabel(eightPm, now).startsWith("Today, "));
  });

  test("a preset within 15 minutes of an earlier one is dropped and backfilled", () => {
    // 7:50 AM: in-1-hour is 8:50 AM, 9 AM is only 10 minutes later.
    const now = at(2026, 11, 20, 7, 50);
    const presets = schedulePresets(now);
    assert.equal(presets.length, 4);
    assert.ok(!presets.some((p) => p.epochMillis === at(2026, 11, 20, 9, 0)));
    for (let i = 1; i < presets.length; i++) {
      assert.ok(presets[i].epochMillis - presets[i - 1].epochMillis >= 15 * MINUTE_MS);
    }
  });

  test("the in-1-hour preset labels with its clock time", () => {
    const now = at(2026, 11, 20, 10, 30);
    const presets = schedulePresets(now);
    const inOneHour = presets.find((p) => p.isInOneHour)!;
    assert.ok(presetLabel(inOneHour, now).startsWith("In 1 hour · "));
    assert.ok(presetLabel(inOneHour, now).includes("11:30"));
  });
});

describe("formatScheduledFor", () => {
  // Round 72 — the full-date list-screen format, matching the phone
  // (Kristin's decision, 2026-11-30): "Scheduled for: Nov 30, 2026,
  // 10:49 PM", always, whatever the day. No more Today / Tomorrow /
  // weekday / M-D, and no `now` argument — the format no longer
  // depends on it. 2026-11-20 is a Friday; 11-23 the Monday after.
  test("same day reads the full date", () => {
    assert.equal(
      formatScheduledFor(at(2026, 11, 20, 22, 49)),
      "Scheduled for: Nov 20, 2026, 10:49 PM",
    );
  });

  test("tomorrow reads the full date", () => {
    assert.equal(
      formatScheduledFor(at(2026, 11, 21, 9, 0)),
      "Scheduled for: Nov 21, 2026, 9:00 AM",
    );
  });

  test("within the week reads the full date, not the weekday", () => {
    assert.equal(
      formatScheduledFor(at(2026, 11, 23, 10, 49)),
      "Scheduled for: Nov 23, 2026, 10:49 AM",
    );
  });

  test("beyond the week reads the full date, not M/D", () => {
    assert.equal(
      formatScheduledFor(at(2026, 11, 30, 10, 49)),
      "Scheduled for: Nov 30, 2026, 10:49 AM",
    );
  });

  test("a stale past time reads its real date, not Today", () => {
    assert.equal(
      formatScheduledFor(at(2026, 11, 20, 9, 0)),
      "Scheduled for: Nov 20, 2026, 9:00 AM",
    );
  });
});

describe("to24Hour / to12Hour", () => {
  test("12 AM is midnight, 12 PM is noon", () => {
    assert.equal(to24Hour(12, "AM"), 0);
    assert.equal(to24Hour(12, "PM"), 12);
    assert.deepEqual(to12Hour(0), { hour: 12, meridiem: "AM" });
    assert.deepEqual(to12Hour(12), { hour: 12, meridiem: "PM" });
  });

  test("other hours convert both ways", () => {
    assert.equal(to24Hour(1, "AM"), 1);
    assert.equal(to24Hour(1, "PM"), 13);
    assert.equal(to24Hour(11, "PM"), 23);
    assert.deepEqual(to12Hour(1), { hour: 1, meridiem: "AM" });
    assert.deepEqual(to12Hour(13), { hour: 1, meridiem: "PM" });
    assert.deepEqual(to12Hour(23), { hour: 11, meridiem: "PM" });
  });
});

describe("parseCustomDateTime", () => {
  test("combines date, hour, minute, and AM/PM into local epoch millis", () => {
    assert.equal(
      parseCustomDateTime("2026-11-21", "8", "30", "PM"),
      at(2026, 11, 21, 20, 30),
    );
    assert.equal(
      parseCustomDateTime("2026-11-21", "9", "05", "AM"),
      at(2026, 11, 21, 9, 5),
    );
  });

  test("12 AM is midnight and 12 PM is noon", () => {
    assert.equal(
      parseCustomDateTime("2026-11-21", "12", "00", "AM"),
      at(2026, 11, 21, 0, 0),
    );
    assert.equal(
      parseCustomDateTime("2026-11-21", "12", "00", "PM"),
      at(2026, 11, 21, 12, 0),
    );
  });

  test("returns NaN for missing or out-of-range parts", () => {
    assert.ok(Number.isNaN(parseCustomDateTime("2026-11-21", "", "30", "PM")));
    assert.ok(Number.isNaN(parseCustomDateTime("2026-11-21", "8", "", "PM")));
    assert.ok(Number.isNaN(parseCustomDateTime("", "8", "30", "PM")));
    assert.ok(Number.isNaN(parseCustomDateTime("2026-11-21", "0", "30", "PM")));
    assert.ok(Number.isNaN(parseCustomDateTime("2026-11-21", "13", "30", "PM")));
    assert.ok(Number.isNaN(parseCustomDateTime("2026-11-21", "8", "60", "PM")));
    assert.ok(Number.isNaN(parseCustomDateTime("2026-11-21", "8", "-1", "PM")));
    assert.ok(Number.isNaN(parseCustomDateTime("21/11/2026", "8", "30", "PM")));
  });

  test("returns NaN for an impossible date instead of rolling over", () => {
    assert.ok(Number.isNaN(parseCustomDateTime("2026-02-30", "8", "30", "PM")));
  });
});

describe("defaultCustomDateTime", () => {
  test("defaults to one hour from now", () => {
    const defaults = defaultCustomDateTime(at(2026, 11, 20, 17, 45));
    assert.deepEqual(defaults, {
      dateValue: "2026-11-20",
      hourValue: "6",
      minuteValue: "45",
      meridiem: "PM",
    });
  });

  test("crossing midnight rolls the date and flips to 12 AM", () => {
    const defaults = defaultCustomDateTime(at(2026, 11, 20, 23, 30));
    assert.deepEqual(defaults, {
      dateValue: "2026-11-21",
      hourValue: "12",
      minuteValue: "30",
      meridiem: "AM",
    });
  });
});

describe("toLocalDateValue", () => {
  test("formats a local yyyy-mm-dd value", () => {
    assert.equal(toLocalDateValue(at(2026, 1, 5, 9, 0)), "2026-01-05");
  });
});

describe("sanitizeTimeDigits", () => {
  test("keeps digits only, at most two", () => {
    assert.equal(sanitizeTimeDigits("1a2"), "12");
    assert.equal(sanitizeTimeDigits("123"), "12");
    assert.equal(sanitizeTimeDigits(""), "");
    assert.equal(sanitizeTimeDigits("07"), "07");
  });
});

describe("normalizeHour / normalizeMinute", () => {
  test("empty stays empty; anything else clamps into range", () => {
    assert.equal(normalizeHour(""), "");
    assert.equal(normalizeHour("0"), "1");
    assert.equal(normalizeHour("13"), "12");
    assert.equal(normalizeHour("5"), "5");
    assert.equal(normalizeMinute(""), "");
    assert.equal(normalizeMinute("5"), "05");
    assert.equal(normalizeMinute("60"), "59");
    assert.equal(normalizeMinute("30"), "30");
  });
});

describe("stepHour / stepMinute", () => {
  test("hour steps wrap 12 to 1 and 1 to 12", () => {
    assert.equal(stepHour("11", 1), "12");
    assert.equal(stepHour("12", 1), "1");
    assert.equal(stepHour("1", -1), "12");
    assert.equal(stepHour("5", -1), "4");
  });

  test("minute steps wrap 59 to 00 and 00 to 59, padded", () => {
    assert.equal(stepMinute("59", 1), "00");
    assert.equal(stepMinute("00", -1), "59");
    assert.equal(stepMinute("05", 1), "06");
    assert.equal(stepMinute("30", -1), "29");
  });

  test("stepping an empty field starts at the near end", () => {
    assert.equal(stepHour("", 1), "1");
    assert.equal(stepHour("", -1), "12");
    assert.equal(stepMinute("", 1), "00");
    assert.equal(stepMinute("", -1), "59");
  });
});
