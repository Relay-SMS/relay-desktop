/**
 * node:test for the round-42 thread date labels + row merge:
 * `threadDateLabel` in `src/lib/dateGroups.ts` (mobile's
 * `daySeparatorLabel` ladder — Today / Yesterday / weekday /
 * "27 Mar" / "Tuesday 27 March 2024") and `computeThreadPrefixes`
 * in `src/lib/threadRows.ts` (day separators + E2E notice pills
 * merged into the message flow by date). Pure functions — no
 * Tauri, no stubs. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/threadDates.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { isSameDay, startOfDay, threadDateLabel } from "../src/lib/dateGroups.ts";
import { computeThreadPrefixes } from "../src/lib/threadRows.ts";

// A fixed "now": Wednesday 2026-11-25, noon local time (all dates
// below are constructed local, so the tests hold in any timezone).
const NOW = new Date(2026, 10, 25, 12, 0, 0);

function at(year, month, day, hour = 12, minute = 0) {
  return new Date(year, month, day, hour, minute).getTime();
}

function message(id, timestamp) {
  return {
    id,
    conversationId: "7",
    body: `message ${id}`,
    isOutgoing: false,
    timestamp,
    status: "sent",
  };
}

function notice(id, date, kind = "activated") {
  return { id, conversationId: "7", kind, date };
}

describe("threadDateLabel", () => {
  test("today reads Today", () => {
    assert.equal(threadDateLabel(at(2026, 10, 25, 9, 30), NOW), "Today");
  });

  test("yesterday reads Yesterday", () => {
    assert.equal(threadDateLabel(at(2026, 10, 24, 18, 0), NOW), "Yesterday");
  });

  test("the same Sunday-start week reads the full weekday name", () => {
    assert.equal(threadDateLabel(at(2026, 10, 23, 12, 0), NOW), "Monday");
    // Sunday 2026-11-22 is the same week (Sunday-start, en-US).
    assert.equal(threadDateLabel(at(2026, 10, 22, 12, 0), NOW), "Sunday");
  });

  test("an earlier week in the same year reads day-first short date", () => {
    // Saturday 2026-11-21 is last week, not this one.
    assert.equal(threadDateLabel(at(2026, 10, 21, 12, 0), NOW), "21 Nov");
    assert.equal(threadDateLabel(at(2026, 10, 15, 12, 0), NOW), "15 Nov");
    assert.equal(threadDateLabel(at(2026, 0, 5, 12, 0), NOW), "5 Jan");
  });

  test("an earlier year reads weekday + day + full month + year, no comma", () => {
    assert.equal(
      threadDateLabel(at(2025, 2, 27, 12, 0), NOW),
      "Thursday 27 March 2025",
    );
  });

  test("same-week does NOT cross the year boundary (mobile's rule)", () => {
    // Friday 2026-01-02: Wednesday 2025-12-31 is the same
    // Sunday-start week (Sun Dec 28 – Sat Jan 3), but mobile's
    // same-week rule requires the same year
    // (`sameWeek = sameYear && same WEEK_OF_YEAR`), so it reads
    // as the full date, not the weekday.
    const newYear = new Date(2026, 0, 2, 12, 0, 0);
    assert.equal(
      threadDateLabel(at(2025, 11, 31, 12, 0), newYear),
      "Wednesday 31 December 2025",
    );
  });

  test("yesterday beats same-week", () => {
    // Monday 2026-11-23 viewed on Tuesday: Yesterday, not Monday.
    const tuesday = new Date(2026, 10, 24, 12, 0, 0);
    assert.equal(threadDateLabel(at(2026, 10, 23, 12, 0), tuesday), "Yesterday");
  });
});

describe("startOfDay / isSameDay", () => {
  test("startOfDay is local midnight", () => {
    const start = new Date(startOfDay(new Date(2026, 10, 25, 15, 42, 7)));
    assert.equal(start.getHours(), 0);
    assert.equal(start.getMinutes(), 0);
    assert.equal(start.getDate(), 25);
  });

  test("isSameDay compares calendar days, not 24h spans", () => {
    assert.equal(
      isSameDay(at(2026, 10, 25, 0, 5), at(2026, 10, 25, 23, 55)),
      true,
    );
    assert.equal(
      isSameDay(at(2026, 10, 25, 23, 55), at(2026, 10, 26, 0, 5)),
      false,
    );
  });
});

describe("computeThreadPrefixes", () => {
  test("a separator sits above the first message of each day", () => {
    const prefixes = computeThreadPrefixes(
      [
        message("1", at(2026, 10, 25, 9, 0)),
        message("2", at(2026, 10, 25, 10, 0)),
        message("3", at(2026, 10, 24, 9, 0)),
      ].sort((a, b) => a.timestamp - b.timestamp),
      [],
      NOW,
    );
    // Message 3 (yesterday) is first in the flow.
    assert.deepEqual(prefixes.byMessageId.get("3"), [
      {
        kind: "separator",
        label: "Yesterday",
        dayStart: startOfDay(new Date(at(2026, 10, 24))),
      },
    ]);
    assert.deepEqual(prefixes.byMessageId.get("1"), [
      {
        kind: "separator",
        label: "Today",
        dayStart: startOfDay(new Date(at(2026, 10, 25))),
      },
    ]);
    // Same day as message 1: no separator.
    assert.equal(prefixes.byMessageId.get("2"), undefined);
    assert.deepEqual(prefixes.trailing, []);
  });

  test("a notice merges into the flow at its date, below the separator", () => {
    const prefixes = computeThreadPrefixes(
      [message("1", at(2026, 10, 25, 9, 0)), message("2", at(2026, 10, 25, 11, 0))],
      [notice("n1", at(2026, 10, 25, 10, 0))],
      NOW,
    );
    // Above message 1: the day's separator only.
    assert.deepEqual(
      prefixes.byMessageId.get("1")?.map((row) => row.kind),
      ["separator"],
    );
    // Above message 2: the notice (same day — no second separator).
    const rows = prefixes.byMessageId.get("2");
    assert.equal(rows?.length, 1);
    assert.equal(rows?.[0].kind, "notice");
    assert.equal(rows?.[0].notice.id, "n1");
    assert.deepEqual(prefixes.trailing, []);
  });

  test("a notice with the same timestamp as a message lands above the bubble", () => {
    const ts = at(2026, 10, 25, 9, 0);
    const prefixes = computeThreadPrefixes(
      [message("1", ts)],
      [notice("n1", ts)],
      NOW,
    );
    const rows = prefixes.byMessageId.get("1");
    assert.deepEqual(
      rows?.map((row) => row.kind),
      ["separator", "notice"],
    );
  });

  test("a notice on its own day opens its day with a separator", () => {
    const prefixes = computeThreadPrefixes(
      [message("1", at(2026, 10, 25, 9, 0))],
      [notice("n1", at(2026, 10, 24, 20, 0))],
      NOW,
    );
    // Above message 1: yesterday's separator + the notice, then
    // today's separator.
    assert.deepEqual(
      prefixes.byMessageId.get("1")?.map((row) =>
        row.kind === "separator" ? `sep:${row.label}` : `notice:${row.notice.id}`,
      ),
      ["sep:Yesterday", "notice:n1", "sep:Today"],
    );
    assert.deepEqual(prefixes.trailing, []);
  });

  test("notices after the last message are trailing, with separators", () => {
    const prefixes = computeThreadPrefixes(
      [message("1", at(2026, 10, 24, 9, 0))],
      [
        notice("n1", at(2026, 10, 24, 10, 0)),
        notice("n2", at(2026, 10, 25, 8, 0)),
      ],
      NOW,
    );
    // n1 is after the only message: trailing, same day — no
    // separator (the day's separator already sits above message 1).
    // n2 is the next day: trailing with its own separator.
    assert.deepEqual(
      prefixes.trailing.map((row) =>
        row.kind === "separator" ? `sep:${row.label}` : `notice:${row.notice.id}`,
      ),
      ["notice:n1", "sep:Today", "notice:n2"],
    );
  });

  test("notices with no messages render as trailing rows", () => {
    const prefixes = computeThreadPrefixes(
      [],
      [notice("n1", at(2026, 10, 25, 8, 0))],
      NOW,
    );
    assert.equal(prefixes.byMessageId.size, 0);
    assert.deepEqual(
      prefixes.trailing.map((row) =>
        row.kind === "separator" ? `sep:${row.label}` : `notice:${row.notice.id}`,
      ),
      ["sep:Today", "notice:n1"],
    );
  });

  test("empty input yields empty prefixes", () => {
    const prefixes = computeThreadPrefixes([], [], NOW);
    assert.equal(prefixes.byMessageId.size, 0);
    assert.deepEqual(prefixes.trailing, []);
  });

  test("notices are merged in date order even when given unsorted", () => {
    const prefixes = computeThreadPrefixes(
      [message("1", at(2026, 10, 25, 12, 0))],
      [
        notice("n2", at(2026, 10, 25, 11, 0)),
        notice("n1", at(2026, 10, 25, 10, 0)),
      ],
      NOW,
    );
    assert.deepEqual(
      prefixes.byMessageId
        .get("1")
        ?.filter((row) => row.kind === "notice")
        .map((row) => row.notice.id),
      ["n1", "n2"],
    );
  });
});
