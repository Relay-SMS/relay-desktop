/**
 * node:test for the spam follow-up rules in `src/lib/categories.ts`:
 * the eight samples Kristin sent after round 35 (each becomes a test
 * case filed Promotional), the new signal families (real-estate
 * address pairs, opt-out footer variants, the subscription-expiry
 * scam), their false-positive guards, and the backfill re-filing a
 * new-promo sample buried under a plain follow-up. The sample texts
 * are verbatim from `~/workspace/user/files/morespam.txt`. Sample 1
 * was already Promotional under the round-35 lists ("Reply STOP to
 * opt out"); it is pinned here so the whole batch is covered.
 * Samples 2–8 filed Personal before this round. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/categoriesSpamFollowUp.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyMessage,
  computeStickyCategory,
} from "../src/lib/categories.ts";

/** A regular 10-digit number: Personal when no rule matches. */
const STRANGER_NUMBER = "+15551234567";

/** Classify as a stranger 1:1 (the spam case). */
function stranger(body: string) {
  return classifyMessage(body, STRANGER_NUMBER, false, false);
}

// --- The eight samples, verbatim ---

const SURVEY_OPT_OUT_SAMPLE =
  "'my name', we need to hear from more people under 50 on our national survey; please take it here: https://surveyus.co/wPzQkg\nThanks, Lea\nReply STOP to opt out";

const GETTING_RID_SAMPLE =
  "Hey 'name', it's Diana. Wanted to see if getting rid of 3220 Upper Valley Rd is something you'd consider?";

const FREE_TICKETS_SAMPLE =
  "Be part of history this July 4th on the National Mall. Celebrate America's 250th at Salute to America 250. Free tickets: usa-250.co/5pt3ve\n\nstop=end";

const PRESIDENT_EVENT_SAMPLE =
  "See President Donald J. Trump on Wednesday, 6/24 at 7 PM at America Is Back! Celebrate America's 250th kickoff. Get FREE tickets: usa-250.co/eoucyo\n\nStop=End";

const ROKU_SAMPLE =
  "Dear Customer, Your Roku TV subscription will expire on May 5th. Please call us at 818-937-3504 to continue your services. Thank you";

const SURVEY_STOP_SAMPLE =
  "We're conducting a quick survey to learn more about Pennsylvanians' top priorities. Please complete it here: paact.co/o9zN\n\n-PA Rising\n\nStop to stop";

const FUNDRAISING_SAMPLE =
  "BREAKING: PBS is officially defunded. Help us fight Trump and fight back: no-surrender.us/npr-pbs-fr?t=ICH01U \n\n-No Surrender Fund\nText STOP to quit";

const YOUR_PLACE_SAMPLE =
  "Hey 'name', hope all is well. I'm curious about your place at 3220 Upper Valley Rd. Mind if we chat this week? Thanks, Alex";

describe("classifyMessage — the eight follow-up samples", () => {
  test("survey + opt-out footer files Promotional", () => {
    assert.equal(stranger(SURVEY_OPT_OUT_SAMPLE), "promotional");
  });

  test("'getting rid of 3220 Upper Valley Rd' files Promotional", () => {
    assert.equal(stranger(GETTING_RID_SAMPLE), "promotional");
  });

  test("free tickets + 'stop=end' files Promotional", () => {
    assert.equal(stranger(FREE_TICKETS_SAMPLE), "promotional");
  });

  test("president event + 'Stop=End' files Promotional", () => {
    assert.equal(stranger(PRESIDENT_EVENT_SAMPLE), "promotional");
  });

  test("Roku subscription-expiry scam files Promotional", () => {
    assert.equal(stranger(ROKU_SAMPLE), "promotional");
  });

  test("survey + 'Stop to stop' files Promotional", () => {
    assert.equal(stranger(SURVEY_STOP_SAMPLE), "promotional");
  });

  test("fundraising + 'Text STOP to quit' files Promotional", () => {
    assert.equal(stranger(FUNDRAISING_SAMPLE), "promotional");
  });

  test("'curious about your place at 3220 Upper Valley Rd' files Promotional", () => {
    assert.equal(stranger(YOUR_PLACE_SAMPLE), "promotional");
  });
});

describe("classifyMessage — real-estate address pairs", () => {
  test("'getting rid of' without an address stays Personal", () => {
    assert.equal(
      stranger("I'm getting rid of my old couch, want it?"),
      "personal",
    );
  });

  test("'your place' without an address stays Personal", () => {
    assert.equal(stranger("Can I come to your place at 5?"), "personal");
  });

  test("'getting rid of' + address from a contact stays Personal", () => {
    assert.equal(
      classifyMessage(
        "We're getting rid of 3220 Upper Valley Rd, interested?",
        STRANGER_NUMBER,
        true,
        false,
      ),
      "personal",
    );
  });

  test("'your place' + address from a contact stays Personal", () => {
    assert.equal(
      classifyMessage(
        "I'm curious about your place at 3220 Upper Valley Rd",
        STRANGER_NUMBER,
        true,
        false,
      ),
      "personal",
    );
  });
});

describe("classifyMessage — opt-out footer variants", () => {
  test("'Stop. End of story.' stays Personal", () => {
    // The equals sign is what makes "stop=end" a footer: without
    // it, "Stop. End of story." is a sentence, not an opt-out.
    assert.equal(
      stranger("Stop. End of story. I'm done talking about it."),
      "personal",
    );
  });

  test("'stop = end' with spaces is Promotional", () => {
    assert.equal(stranger("See you there. stop = end"), "promotional");
  });

  test("'stop to stop' from a contact stays Personal", () => {
    assert.equal(
      classifyMessage(
        "I had to stop to stop the bleeding",
        STRANGER_NUMBER,
        true,
        false,
      ),
      "personal",
    );
  });

  test("'Text STOP to quit' from a contact stays Personal", () => {
    assert.equal(
      classifyMessage("Text STOP to quit", STRANGER_NUMBER, true, false),
      "personal",
    );
  });
});

describe("classifyMessage — subscription-expiry scam", () => {
  test("subscription expiry without 'Dear Customer' is Promotional", () => {
    assert.equal(
      stranger(
        "Your Netflix subscription will expire tomorrow, call us to renew.",
      ),
      "promotional",
    );
  });

  test("subscription expiry from a contact stays Personal", () => {
    assert.equal(
      classifyMessage(
        "My subscription will expire next week, should I renew?",
        STRANGER_NUMBER,
        true,
        false,
      ),
      "personal",
    );
  });

  test("'Dear Customer' from a contact stays Personal", () => {
    assert.equal(
      classifyMessage(
        "Dear Customer, thanks for coming by today",
        STRANGER_NUMBER,
        true,
        false,
      ),
      "personal",
    );
  });
});

describe("classifyMessage — survey: the pair, not the word", () => {
  test("a class survey with a link stays Personal", () => {
    // Deliberately NOT added: a survey + link pair would misfile a
    // class survey shared with its link. Only the survey +
    // opt-out-footer pair counts — sample 6 files Promotional via
    // "Stop to stop", not via its link.
    assert.equal(
      stranger(
        "Hi, can you take my survey for class? https://forms.example.com/abc",
      ),
      "personal",
    );
  });

  test("survey + 'Stop to stop' is Promotional", () => {
    assert.equal(
      stranger("Quick survey here: example.co/x Stop to stop"),
      "promotional",
    );
  });
});

describe("computeStickyCategory — new-promo backfill", () => {
  test("a new-promo sample buried under a plain follow-up backfills Promotional", () => {
    // The desktop backfill runs on every launch load and sync, so
    // an upgrade re-files already-received threads: the Roku scam
    // (Promotional under the new rules) plus a plain follow-up
    // still files Promotional, not Personal.
    assert.equal(
      computeStickyCategory(
        [
          { body: ROKU_SAMPLE, isOutgoing: false },
          { body: "Hey, just checking in, let me know what you think", isOutgoing: false },
        ],
        STRANGER_NUMBER,
        false,
        false,
      ),
      "promotional",
    );
  });
});
