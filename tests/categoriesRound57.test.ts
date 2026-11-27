/**
 * node:test for the round-57 spam signals ported to
 * `src/lib/categories.ts`: the one-word opt-out footer ("stoptoend")
 * and the toll-free sender rule. Mirrors the mobile
 * `MessageClassifierRound57Test.kt`.
 *
 * The reported samples are the two Medicare-advantage texts Kristin
 * received from +1 (833) 330-2134 — Monday verbatim, and the
 * follow-up with her first name. Both filed Personal on desktop
 * before this round: the body carries no vote/election keyword, the
 * "StopToEnd" footer is one word (the desktop port knew only
 * "stop2end" / "stop to end"), and the 10-digit toll-free sender
 * counted as a regular number. The fix is the same two narrow
 * signals as mobile — deliberately NO broad standalone advocacy
 * keywords ("fight back", "speak up" stay out: real chats say them).
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/categoriesRound57.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyMessage,
  computeStickyCategory,
} from "../src/lib/categories.ts";

/** A regular 10-digit number: Personal when no rule matches. */
const REGULAR_NUMBER = "+15551234567";
/** The reported toll-free sender, as the phone reports it. */
const TOLL_FREE_NUMBER = "+1 (833) 330-2134";

/** The Monday sample, verbatim. */
const MONDAY_SAMPLE =
  "Washington is threatening Medicare Advantage. 35 million seniors need you to fight back. Speak up now. facts26.net/b/xl4xZk / StopToEnd";

/** The follow-up sample, with her first name, verbatim. */
const TODAY_SAMPLE =
  "URGENT: Washington is still eyeing Medicare Advantage cuts. Kristin, take 60 seconds to speak up! facts26.net/b/mOoD6S / StopToEnd";

/** Classify as a stranger 1:1 (the spam case). */
function stranger(body: string, sender: string = REGULAR_NUMBER) {
  return classifyMessage(body, sender, false, false);
}

describe("classifyMessage — the two reported 833 samples", () => {
  test("Monday sample from the toll-free sender is Promotional", () => {
    assert.equal(
      classifyMessage(MONDAY_SAMPLE, TOLL_FREE_NUMBER, false, false),
      "promotional",
    );
  });

  test("today sample with her first name from the toll-free sender is Promotional", () => {
    assert.equal(
      classifyMessage(TODAY_SAMPLE, TOLL_FREE_NUMBER, false, false),
      "promotional",
    );
  });

  test("Monday sample from a regular number is Promotional", () => {
    // The one-word footer alone files it — the sender rule is belt
    // and braces, not the only signal.
    assert.equal(stranger(MONDAY_SAMPLE), "promotional");
  });

  test("today sample from a regular number is Promotional", () => {
    assert.equal(stranger(TODAY_SAMPLE), "promotional");
  });

  test("Monday sample without the footer from the toll-free sender is Promotional", () => {
    // And the sender alone files it — the footer is belt and
    // braces, not the only signal.
    assert.equal(
      classifyMessage(
        "Washington is threatening Medicare Advantage. 35 million seniors need you to fight back. Speak up now. facts26.net/b/xl4xZk",
        TOLL_FREE_NUMBER,
        false,
        false,
      ),
      "promotional",
    );
  });

  test("today sample without the footer from the toll-free sender is Promotional", () => {
    assert.equal(
      classifyMessage(
        "URGENT: Washington is still eyeing Medicare Advantage cuts. Kristin, take 60 seconds to speak up! facts26.net/b/mOoD6S",
        TOLL_FREE_NUMBER,
        false,
        false,
      ),
      "promotional",
    );
  });
});

describe("classifyMessage — the toll-free sender rule", () => {
  test("a plain personal body from a toll-free sender is Promotional", () => {
    // Ungated, like the short-code rule: a toll-free line is a
    // business / campaign line, not a person — even saved.
    assert.equal(
      classifyMessage(
        "Hi, just checking in, how are you?",
        TOLL_FREE_NUMBER,
        true,
        false,
      ),
      "promotional",
    );
  });

  test("every toll-free area code files Promotional", () => {
    for (const area of ["800", "833", "844", "855", "866", "877", "888"]) {
      assert.equal(
        classifyMessage(
          "Hi, just checking in, how are you?",
          `+1 (${area}) 555-1234`,
          false,
          false,
        ),
        "promotional",
      );
    }
  });

  test("a toll-free number without the country code files Promotional", () => {
    assert.equal(
      classifyMessage(
        "Hi, just checking in, how are you?",
        "8333302134",
        false,
        false,
      ),
      "promotional",
    );
  });
});

describe("classifyMessage — guards: the rule must not swallow real people", () => {
  test("a personal body from a regular ten-digit number stays Personal", () => {
    assert.equal(
      stranger("Hi, just checking in, how are you?", "+1 (212) 555-1234"),
      "personal",
    );
  });

  test("a personal body from a regular eleven-digit number stays Personal", () => {
    assert.equal(
      stranger("Hi, just checking in, how are you?", "+14155551234"),
      "personal",
    );
  });

  test("a personal body from a seven-digit number stays Personal", () => {
    // No area code to read — a short local number is a person.
    assert.equal(
      stranger("Hi, just checking in, how are you?", "5551234"),
      "personal",
    );
  });

  test("a personal body from an international number stays Personal", () => {
    // Longer than NANP — no area code is read.
    assert.equal(
      stranger("Hi, just checking in, how are you?", "+33612345678"),
      "personal",
    );
  });

  test("today sample without the footer from a regular number stays Personal", () => {
    // The guard the samples need: advocacy wording alone is not a
    // signal — only the footer + the sender file them.
    assert.equal(
      stranger(
        "URGENT: Washington is still eyeing Medicare Advantage cuts. Kristin, take 60 seconds to speak up! facts26.net/b/mOoD6S",
      ),
      "personal",
    );
  });

  test("advocacy wording alone from a regular number stays Personal", () => {
    // Deliberately NOT added: "fight back" / "speak up" are
    // everyday language — only the footer + the sender file this
    // sample, never the advocacy phrasing on its own.
    assert.equal(
      stranger(
        "We need you to fight back. Speak up now, they are threatening our benefits.",
      ),
      "personal",
    );
  });
});

describe("computeStickyCategory — the 833 thread re-files on backfill", () => {
  test("both 833 samples backfill Promotional", () => {
    // The desktop backfill runs on every launch load and
    // sync_complete, so an upgrade re-files the already-received
    // thread with no migration: the Monday sample (Promotional
    // under the new rules) plus today's follow-up still files
    // Promotional, not Personal.
    assert.equal(
      computeStickyCategory(
        [
          { body: MONDAY_SAMPLE, isOutgoing: false },
          { body: TODAY_SAMPLE, isOutgoing: false },
        ],
        TOLL_FREE_NUMBER,
        false,
        false,
      ),
      "promotional",
    );
  });
});
