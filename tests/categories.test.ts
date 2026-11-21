/**
 * node:test for the round-35 spam-protection rules in
 * `src/lib/categories.ts`: the six spam samples Kristin sent (each
 * becomes a test case filed Promotional), the false-positive guards,
 * the sticky-category transitions, the backfill computation, and the
 * truncation case. The sample texts are the placeholder-redacted
 * texts from `~/workspace/user/files/spam_texts.txt`, verbatim —
 * including the real-estate sample's "seIling" spelling (a capital I
 * for the first L; it folds to "seiling", not "selling" — see the
 * note on `REAL_ESTATE_SELL_WORDS`). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/categories.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyConversation,
  classifyMessage,
  computeStickyCategory,
  parseStickyCategory,
  updateStickyCategory,
} from "../src/lib/categories.ts";
import type { Conversation } from "../src/lib/types.ts";

/** A regular 10-digit number: Personal when no rule matches. */
const STRANGER_NUMBER = "+15551234567";

/** Classify as a stranger 1:1 (the spam case). */
function stranger(body: string) {
  return classifyMessage(body, STRANGER_NUMBER, false, false);
}

// --- The six samples, verbatim (placeholder-redacted) ---

const REAL_ESTATE_SAMPLE =
  "Hi 'my name' Have you ever considered seIling 'my address'?";

const JADE_SAMPLE =
  "Hi, I'm Jade with SSRS. Can you take a quick non-partisan survey for ABC, the AP, CBS, CNN, Fox, MSNOW, & NBC? We'll send you $5.\n\n1) Yes\n2) No (or END Survey)";

const SHAPIRO_SAMPLE =
  "Shady Josh Shapiro has made a career out of lying to Pennsylvania voters.\n\nWhen Shapiro's good friend and right-hand man was sexually harassing women while working in the Governor's Office, Shapiro claimed ignorance, even as his office deleted the victim's emails and coordinated a tax-payer funded pay out.\n\nHow many others were silenced? We can't trust Shady Shapiro with 4 more years.\n\nTOMORROW NOV 3, 2026 you can retire Shady Shapiro and elect STACY GARRITY as PA's FIRST WOMAN GOVERNOR.\n\nFind your polling place here: www.pagop.org/voting.\n\nStop to End";

const HEALING_HANDS_SAMPLE =
  "Welcome to Healing Hands Massage's text marketing messages. Reply STOP to opt out at any point. Message and data rates may apply.";

const TREE_SAMPLE =
  "Hello 'my name', Slone with a nearby tree service company. We're providing affordable tree care in 'my city'. Would you like pricing for trimming or removal?";

const HERO_HOMES_FIRST =
  "Hey 'my name'! Just passing through and saw 'my address'. I'm a local investor and reaching out to see if it's available to own? -Hero Homes";

const HERO_HOMES_FOLLOWUP =
  "'my name', Adam here with Hero Homes. Touching base again about 'my address'. Do you have a moment this week? I only need a few minutes.";

/** A follow-up with no promo signal of its own (the sticky test's). */
const PLAIN_FOLLOWUP =
  "'my name', Adam here with Hero Homes. Just checking if you saw my message about 'my address'.";

function conversation(
  overrides: Partial<Conversation>,
): Conversation {
  return {
    id: "conv-1",
    title: "Unknown",
    isGroup: false,
    participants: [STRANGER_NUMBER],
    phoneNumber: STRANGER_NUMBER,
    isContact: false,
    lastMessage: "",
    lastMessageAt: 0,
    unread: 0,
    ...overrides,
  };
}

describe("classifyMessage — the six spam samples", () => {
  test("real-estate pitch: 'considered seIling' files Promotional", () => {
    // The exact sample text, misspelling included — the fold
    // lowercases "seIling" to "seiling", so the phrase list carries
    // the misspelled variant (see categories.ts).
    assert.equal(stranger(REAL_ESTATE_SAMPLE), "promotional");
  });

  test("survey spam: Jade + incentive files Promotional", () => {
    assert.equal(stranger(JADE_SAMPLE), "promotional");
  });

  test("political spam: the full Shapiro text files Promotional", () => {
    assert.equal(stranger(SHAPIRO_SAMPLE), "promotional");
  });

  test("Healing Hands welcome files Promotional", () => {
    assert.equal(stranger(HEALING_HANDS_SAMPLE), "promotional");
  });

  test("tree-service pitch files Promotional", () => {
    assert.equal(stranger(TREE_SAMPLE), "promotional");
  });

  test("Hero Homes first message files Promotional", () => {
    assert.equal(stranger(HERO_HOMES_FIRST), "promotional");
  });

  test("Hero Homes follow-up files Promotional on its own signals", () => {
    assert.equal(stranger(HERO_HOMES_FOLLOWUP), "promotional");
  });
});

describe("classifyMessage — real-estate family", () => {
  test("'are you selling your house?' from a stranger is Promotional", () => {
    assert.equal(stranger("are you selling your house?"), "promotional");
  });

  test("'cash offer for your home' from a stranger is Promotional", () => {
    assert.equal(
      stranger("I can give you a cash offer for your home"),
      "promotional",
    );
  });

  test("'cash offer' without a real-estate noun stays Personal", () => {
    assert.equal(
      stranger("I'll give you a cash offer for the bike"),
      "personal",
    );
  });

  test("'are you selling your bike?' stays Personal (contact)", () => {
    assert.equal(
      classifyMessage("are you selling your bike?", STRANGER_NUMBER, true, false),
      "personal",
    );
  });

  test("'are you selling your bike?' stays Personal (stranger)", () => {
    assert.equal(stranger("are you selling your bike?"), "personal");
  });
});

describe("classifyMessage — survey pair", () => {
  test("'survey' + 'earn a gift card' from a stranger is Promotional", () => {
    assert.equal(
      stranger("take our survey and earn a gift card"),
      "promotional",
    );
  });

  test("'survey' without an incentive stays Personal (stranger)", () => {
    assert.equal(stranger("we're doing a survey next week"), "personal");
  });

  test("'can you take my survey for class?' stays Personal (stranger)", () => {
    // A documented choice: a bare survey ask from a stranger is a
    // real person asking, not spam — only survey + incentive counts.
    assert.equal(
      stranger("can you take my survey for class?"),
      "personal",
    );
  });

  test("'can you take my survey for class?' stays Personal (contact)", () => {
    assert.equal(
      classifyMessage(
        "can you take my survey for class?",
        STRANGER_NUMBER,
        true,
        false,
      ),
      "personal",
    );
  });
});

describe("classifyMessage — political words", () => {
  test("'polling place' from a stranger is Promotional", () => {
    assert.equal(
      stranger("find your polling place here: www.example.org/voting"),
      "promotional",
    );
  });

  test("'governor' from a stranger is Promotional", () => {
    assert.equal(
      stranger("the governor announced a visit"),
      "promotional",
    );
  });

  test("'governor' from a contact stays Personal", () => {
    assert.equal(
      classifyMessage(
        "the governor announced a visit",
        STRANGER_NUMBER,
        true,
        false,
      ),
      "personal",
    );
  });

  test("'elect' matches, but not inside 'elected'", () => {
    assert.equal(
      stranger("you can retire him and elect her as governor"),
      "promotional",
    );
    // Word-boundary matching: " elected " does not contain " elect ".
    assert.equal(
      stranger("my sister was elected to the school board"),
      "personal",
    );
  });

  test("'I voted today' stays Personal", () => {
    assert.equal(stranger("I voted today"), "personal");
  });

  test("'Did you vote for the Democrat?' from a contact stays Personal", () => {
    assert.equal(
      classifyMessage(
        "Did you vote for the Democrat?",
        STRANGER_NUMBER,
        true,
        false,
      ),
      "personal",
    );
  });

  test("locale additions: FR 'electeur', ES 'votante', IT 'governatore', DE 'Wähler'", () => {
    assert.equal(stranger("chaque electeur doit voter"), "promotional");
    assert.equal(stranger("cada votante debe registrarse"), "promotional");
    assert.equal(stranger("il governatore ha parlato"), "promotional");
    assert.equal(stranger("die Wähler entscheiden"), "promotional");
  });

  test("deliberate skips: DE 'wählen' and ES 'elegir' stay Personal", () => {
    // Both also mean "to choose" — everyday personal language.
    assert.equal(stranger("ich muss wählen"), "personal");
    assert.equal(stranger("tengo que elegir"), "personal");
  });
});

describe("classifyMessage — cold pitch wording", () => {
  test("'I'm Jade with SSRS' matches the business intro", () => {
    // Intro + service noun, no offer marker and no closer: without
    // "i m" in the intro regex this stays Personal.
    assert.equal(
      stranger("Hi, I'm Jade with SSRS, we do tree trimming"),
      "promotional",
    );
  });

  test("'I'm Sarah with the kids' stays Personal", () => {
    // The negative lookahead blocks determiners/pronouns after
    // "with", so the intro never matches.
    assert.equal(stranger("I'm Sarah with the kids"), "personal");
  });

  test("'providing' + a service noun is a pitch", () => {
    assert.equal(
      stranger("We're providing affordable roof inspections"),
      "promotional",
    );
  });

  test("'would you like' + two service nouns is a list pitch", () => {
    assert.equal(
      stranger("Would you like pricing for trimming or removal?"),
      "promotional",
    );
  });
});

describe("classifyMessage — pitch-follow-up signals", () => {
  test("'touching base again' from a stranger is Promotional", () => {
    assert.equal(stranger("touching base again about the house"), "promotional");
  });

  test("'do you have a moment' from a stranger is Promotional", () => {
    assert.equal(
      stranger("do you have a moment this week?"),
      "promotional",
    );
  });

  test("'following up again' from a stranger is Promotional", () => {
    assert.equal(
      stranger("following up again about your roof"),
      "promotional",
    );
  });

  test("bare 'following up' stays Personal", () => {
    assert.equal(
      stranger("just following up on the homework"),
      "personal",
    );
  });
});

describe("updateStickyCategory", () => {
  test("OTP and Transactions always win", () => {
    assert.equal(updateStickyCategory(null, "otp"), "otp");
    assert.equal(updateStickyCategory("promotional", "otp"), "otp");
    assert.equal(updateStickyCategory(null, "transactions"), "transactions");
    assert.equal(
      updateStickyCategory("promotional", "transactions"),
      "transactions",
    );
  });

  test("Promotional sticks past a later Personal / Other message", () => {
    assert.equal(updateStickyCategory("promotional", "personal"), "promotional");
    assert.equal(updateStickyCategory("promotional", "other"), "promotional");
  });

  test("a later Personal message overwrites OTP / Transactions", () => {
    assert.equal(updateStickyCategory("otp", "personal"), "personal");
    assert.equal(updateStickyCategory("transactions", "personal"), "personal");
  });

  test("with nothing stored, the fresh value is stored", () => {
    assert.equal(updateStickyCategory(null, "personal"), "personal");
    assert.equal(updateStickyCategory(null, "promotional"), "promotional");
    assert.equal(updateStickyCategory(null, "other"), "other");
  });
});

describe("computeStickyCategory", () => {
  test("Hero Homes first + plain follow-up backfills Promotional", () => {
    assert.equal(
      computeStickyCategory(
        [
          { body: HERO_HOMES_FIRST, isOutgoing: false },
          { body: PLAIN_FOLLOWUP, isOutgoing: false },
        ],
        STRANGER_NUMBER,
        false,
        false,
      ),
      "promotional",
    );
  });

  test("an outgoing message resets the window", () => {
    assert.equal(
      computeStickyCategory(
        [
          { body: HERO_HOMES_FIRST, isOutgoing: false },
          { body: PLAIN_FOLLOWUP, isOutgoing: false },
          { body: "Sorry, not interested", isOutgoing: true },
          { body: "No problem, have a nice day", isOutgoing: false },
        ],
        STRANGER_NUMBER,
        false,
        false,
      ),
      "personal",
    );
  });

  test("the latest incoming OTP wins over an earlier promo", () => {
    assert.equal(
      computeStickyCategory(
        [
          { body: HERO_HOMES_FIRST, isOutgoing: false },
          { body: "Your verification code is 123456", isOutgoing: false },
        ],
        STRANGER_NUMBER,
        false,
        false,
      ),
      "otp",
    );
  });

  test("the window caps at the last 10 incoming messages", () => {
    // A promo more than 10 incoming messages back falls out of the
    // window — the design's bound; the next promo message from the
    // sender re-sticks it at receive time.
    const plain = { body: "just checking in", isOutgoing: false };
    assert.equal(
      computeStickyCategory(
        [
          { body: HERO_HOMES_FIRST, isOutgoing: false },
          ...Array.from({ length: 10 }, () => ({ ...plain })),
        ],
        STRANGER_NUMBER,
        false,
        false,
      ),
      "personal",
    );
  });

  test("contacts, groups, and empty threads never stick", () => {
    const messages = [{ body: HERO_HOMES_FIRST, isOutgoing: false }];
    assert.equal(
      computeStickyCategory(messages, STRANGER_NUMBER, true, false),
      null,
    );
    assert.equal(
      computeStickyCategory(messages, null, false, true),
      null,
    );
    assert.equal(
      computeStickyCategory([], STRANGER_NUMBER, false, false),
      null,
    );
  });
});

describe("parseStickyCategory", () => {
  test("the five names parse; anything else is null", () => {
    assert.equal(parseStickyCategory("promotional"), "promotional");
    assert.equal(parseStickyCategory("otp"), "otp");
    assert.equal(parseStickyCategory("bogus"), null);
    assert.equal(parseStickyCategory(null), null);
    assert.equal(parseStickyCategory(undefined), null);
  });
});

describe("classifyConversation — sticky", () => {
  test("a stored Promotional wins over a plain latest message", () => {
    assert.equal(
      classifyConversation(
        conversation({
          stickyCategory: "promotional",
          lastMessage: PLAIN_FOLLOWUP,
        }),
      ),
      "promotional",
    );
  });

  test("a stored OTP wins over a plain latest message", () => {
    assert.equal(
      classifyConversation(
        conversation({
          stickyCategory: "otp",
          lastMessage: "thanks, got it",
        }),
      ),
      "otp",
    );
  });

  test("adding the sender to contacts un-sticks (current status)", () => {
    assert.equal(
      classifyConversation(
        conversation({
          stickyCategory: "promotional",
          lastMessage: PLAIN_FOLLOWUP,
          isContact: true,
        }),
      ),
      "personal",
    );
  });

  test("a stored value on a group is ignored", () => {
    assert.equal(
      classifyConversation(
        conversation({
          stickyCategory: "promotional",
          lastMessage: PLAIN_FOLLOWUP,
          isGroup: true,
          phoneNumber: undefined,
        }),
      ),
      "personal",
    );
  });

  test("with no sticky value, live classification applies", () => {
    assert.equal(
      classifyConversation(
        conversation({ lastMessage: HERO_HOMES_FIRST }),
      ),
      "promotional",
    );
    assert.equal(
      classifyConversation(conversation({ lastMessage: "hey, how are you?" })),
      "personal",
    );
  });
});

describe("Hero Homes sticky sequence", () => {
  test("first Promotional, follow-up STAYS Promotional, reply moves it to Personal", () => {
    // 1. The first message files Promotional and sticks.
    let stored = updateStickyCategory(
      null,
      stranger(HERO_HOMES_FIRST),
    );
    assert.equal(stored, "promotional");

    // 2. The plain follow-up is Personal on its own — but the
    // conversation STAYS Promotional without a reply.
    assert.equal(stranger(PLAIN_FOLLOWUP), "personal");
    stored = updateStickyCategory(stored, stranger(PLAIN_FOLLOWUP));
    assert.equal(stored, "promotional");
    assert.equal(
      classifyConversation(
        conversation({ stickyCategory: stored, lastMessage: PLAIN_FOLLOWUP }),
      ),
      "promotional",
    );

    // 3. The user replies: the outgoing message clears the sticky
    // value, and the conversation moves to Personal.
    stored = null;
    assert.equal(
      classifyConversation(
        conversation({
          stickyCategory: stored,
          lastMessage: "Sorry, not interested",
        }),
      ),
      "personal",
    );
  });
});

describe("truncation", () => {
  test("a footer signal past char 240 needs the full body", () => {
    // The receive-time rule classifies the FULL body: the tab list
    // only sees the 240-char preview, which cuts this footer off.
    const neutral =
      "The neighborhood meeting is next Tuesday at the library and we will talk about the park benches and the garden flowers. ";
    const body = neutral.repeat(3) + "\n\nStop to End";
    assert.ok(body.length > 240);
    assert.equal(stranger(body), "promotional");
    assert.equal(stranger(body.slice(0, 240)), "personal");
  });

  test("the Shapiro 240-char prefix matches via 'voters' now", () => {
    // The design's truncation case expected the Shapiro prefix NOT
    // to match — but "voters" (char 66) and "governor" (char 171)
    // are round-35 keywords, so the prefix files Promotional too.
    // The footer-only case above is the one that still proves the
    // full-body rule.
    assert.equal(stranger(SHAPIRO_SAMPLE.slice(0, 240)), "promotional");
  });
});
