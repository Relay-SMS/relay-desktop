/**
 * node:test for the round-69, item 3(b) presence display: the pure
 * half in `src/lib/presence.ts`, mirroring mobile round 67's
 * `PresencePolicy` exactly (same 45 s active window, same
 * Telegram-style buckets, same wording). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/presence.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  bumpLastSeenForward,
  PRESENCE_ACTIVE_WINDOW_MS,
  isPresenceActive,
  lastSeenBucket,
  resolveGroupPresenceStatus,
  resolvePresenceStatus,
} from "../src/lib/presence.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe("presence active window (mobile PresencePolicy)", () => {
  test("the window is 45 s", () => {
    assert.equal(PRESENCE_ACTIVE_WINDOW_MS, 45_000);
  });

  test("a signal 45 s ago is still active; 45 s + 1 ms is not", () => {
    assert.equal(isPresenceActive(NOW - 45_000, NOW), true);
    assert.equal(isPresenceActive(NOW - 45_001, NOW), false);
  });

  test("a future signal (clock skew) is active", () => {
    assert.equal(isPresenceActive(NOW + 1_000, NOW), true);
  });
});

describe("last-seen buckets (mobile PresencePolicy.lastSeenBucket)", () => {
  test("under a minute is just now (negative age too)", () => {
    assert.deepEqual(lastSeenBucket(NOW - 59_999, NOW), { kind: "justNow" });
    assert.deepEqual(lastSeenBucket(NOW + 5_000, NOW), { kind: "justNow" });
  });

  test("1–59 minutes are minutes", () => {
    assert.deepEqual(lastSeenBucket(NOW - MINUTE, NOW), {
      kind: "minutes",
      minutes: 1,
    });
    assert.deepEqual(lastSeenBucket(NOW - 59 * MINUTE, NOW), {
      kind: "minutes",
      minutes: 59,
    });
  });

  test("the second hour is an hour; 2–23 hours are hours", () => {
    assert.deepEqual(lastSeenBucket(NOW - HOUR, NOW), { kind: "anHour" });
    assert.deepEqual(lastSeenBucket(NOW - 119 * MINUTE, NOW), {
      kind: "anHour",
    });
    assert.deepEqual(lastSeenBucket(NOW - 2 * HOUR, NOW), {
      kind: "hours",
      hours: 2,
    });
    assert.deepEqual(lastSeenBucket(NOW - 23 * HOUR, NOW), {
      kind: "hours",
      hours: 23,
    });
  });

  test("the second day is yesterday; 2–6 days are days", () => {
    assert.deepEqual(lastSeenBucket(NOW - DAY, NOW), { kind: "yesterday" });
    assert.deepEqual(lastSeenBucket(NOW - 47 * HOUR, NOW), {
      kind: "yesterday",
    });
    assert.deepEqual(lastSeenBucket(NOW - 2 * DAY, NOW), {
      kind: "days",
      days: 2,
    });
    assert.deepEqual(lastSeenBucket(NOW - 6 * DAY, NOW), {
      kind: "days",
      days: 6,
    });
  });

  test("a week or more is a long time ago", () => {
    assert.deepEqual(lastSeenBucket(NOW - 7 * DAY, NOW), { kind: "longAgo" });
    assert.deepEqual(lastSeenBucket(NOW - 365 * DAY, NOW), {
      kind: "longAgo",
    });
  });
});

describe("resolvePresenceStatus (mobile PresenceStatus wording)", () => {
  test("no signal (0) shows nothing — the header keeps the number", () => {
    assert.equal(resolvePresenceStatus(0, NOW), null);
  });

  test("inside the window is green Active now", () => {
    assert.deepEqual(resolvePresenceStatus(NOW - 10_000, NOW), {
      text: "Active now",
      active: true,
    });
  });

  test("outside the window is grey Last seen …", () => {
    assert.deepEqual(resolvePresenceStatus(NOW - 50_000, NOW), {
      text: "Last seen just now",
      active: false,
    });
    assert.deepEqual(resolvePresenceStatus(NOW - 5 * MINUTE, NOW), {
      text: "Last seen 5 mins ago",
      active: false,
    });
    assert.deepEqual(resolvePresenceStatus(NOW - 90 * MINUTE, NOW), {
      text: "Last seen an hour ago",
      active: false,
    });
    assert.deepEqual(resolvePresenceStatus(NOW - 5 * HOUR, NOW), {
      text: "Last seen 5 hours ago",
      active: false,
    });
    assert.deepEqual(resolvePresenceStatus(NOW - 30 * HOUR, NOW), {
      text: "Last seen yesterday",
      active: false,
    });
    assert.deepEqual(resolvePresenceStatus(NOW - 3 * DAY, NOW), {
      text: "Last seen 3 days ago",
      active: false,
    });
    assert.deepEqual(resolvePresenceStatus(NOW - 30 * DAY, NOW), {
      text: "Last seen a long time ago",
      active: false,
    });
  });
});

describe("resolveGroupPresenceStatus (round 72, item 3)", () => {
  const ALICE = "+14845551234";
  const BOB = "+14845555678";
  const CAROL = "+14845559999";
  const names = { [ALICE]: "Alice", [BOB]: "Bob", [CAROL]: "Carol" };
  const resolveName = (sender: string) => names[sender] ?? sender;

  test("no members with a signal shows nothing", () => {
    assert.equal(resolveGroupPresenceStatus([], NOW, resolveName), null);
    assert.equal(
      resolveGroupPresenceStatus(
        [{ sender: ALICE, lastSeenMs: 0 }],
        NOW,
        resolveName,
      ),
      null,
    );
  });

  test("one active member reads '{name} active now'", () => {
    assert.deepEqual(
      resolveGroupPresenceStatus(
        [{ sender: ALICE, lastSeenMs: NOW - 10_000 }],
        NOW,
        resolveName,
      ),
      { text: "Alice active now", active: true },
    );
  });

  test("several active members join with ', '", () => {
    assert.deepEqual(
      resolveGroupPresenceStatus(
        [
          { sender: ALICE, lastSeenMs: NOW - 10_000 },
          { sender: BOB, lastSeenMs: NOW - 5_000 },
          { sender: CAROL, lastSeenMs: NOW - 3 * DAY },
        ],
        NOW,
        resolveName,
      ),
      { text: "Alice, Bob active now", active: true },
    );
  });

  test("nobody active reads the most recently seen member", () => {
    assert.deepEqual(
      resolveGroupPresenceStatus(
        [
          { sender: ALICE, lastSeenMs: NOW - 3 * DAY },
          { sender: BOB, lastSeenMs: NOW - 5 * MINUTE },
        ],
        NOW,
        resolveName,
      ),
      { text: "Bob last seen 5 mins ago", active: false },
    );
    assert.deepEqual(
      resolveGroupPresenceStatus(
        [{ sender: CAROL, lastSeenMs: NOW - 30 * HOUR }],
        NOW,
        resolveName,
      ),
      { text: "Carol last seen yesterday", active: false },
    );
  });
});

describe("bumpLastSeenForward (incoming message bump)", () => {
  test("advances to the message timestamp, never backwards", () => {
    const map = new Map<string, number>([["c1", NOW - HOUR]]);
    assert.equal(bumpLastSeenForward(map, "c1", NOW), true);
    assert.equal(map.get("c1"), NOW);
    assert.equal(bumpLastSeenForward(map, "c1", NOW - MINUTE), false);
    assert.equal(map.get("c1"), NOW);
    assert.equal(bumpLastSeenForward(map, "c1", NOW), false);
  });

  test("a first signal writes; invalid candidates never do", () => {
    const map = new Map<string, number>();
    assert.equal(bumpLastSeenForward(map, "c1", NOW), true);
    assert.equal(bumpLastSeenForward(map, "", NOW), false);
    assert.equal(bumpLastSeenForward(map, "c2", 0), false);
    assert.equal(bumpLastSeenForward(map, "c2", Number.NaN), false);
    assert.equal(map.has("c2"), false);
  });
});
