/**
 * node:test for the smart-action detectors + segmenter in
 * `src/lib/smartActions.ts` (round 53). Pure module — no Tauri
 * stubs needed. The tracking check-digit vectors are the
 * carriers' own documented examples (UPS `1Z999AA10123456784`,
 * FedEx Express `012345678983` + `986578788855`) plus hand-verified
 * USPS / FedEx Ground / S10 numbers (see the comments — each check
 * digit was computed by hand from the documented algorithm, not
 * from the code under test). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/smartActions.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  carrierDisplayName,
  detectAddresses,
  detectDateTimes,
  detectEmails,
  detectPhoneNumbers,
  detectSmartSpans,
  detectTrackingNumbers,
  directionsUrl,
  isValidUpsNumber,
  parseMapsProvider,
  segmentBubbleText,
  stripLocalityForOsm,
  trackingUrl,
} from "../src/lib/smartActions.ts";

/** Tuesday, November 24, 2026, 10:00 — the datetime reference. */
const NOW = new Date(2026, 10, 24, 10, 0, 0);

function texts(
  spans: { text: string }[],
): string[] {
  return spans.map((s) => s.text);
}

describe("detectPhoneNumbers", () => {
  test("finds the common NANP shapes", () => {
    assert.deepEqual(texts(detectPhoneNumbers("call 610-842-3232")), [
      "610-842-3232",
    ]);
    assert.deepEqual(texts(detectPhoneNumbers("call (610) 842-3232")), [
      "(610) 842-3232",
    ]);
    assert.deepEqual(texts(detectPhoneNumbers("call +1 610-842-3232")), [
      "+1 610-842-3232",
    ]);
    assert.deepEqual(texts(detectPhoneNumbers("call 6108423232")), [
      "6108423232",
    ]);
    assert.deepEqual(texts(detectPhoneNumbers("call 1-610-842-3232")), [
      "1-610-842-3232",
    ]);
    assert.deepEqual(texts(detectPhoneNumbers("call 610.842.3232")), [
      "610.842.3232",
    ]);
  });

  test("dialNumber strips formatting and keeps a leading +", () => {
    const [span] = detectPhoneNumbers("+1 (610) 842-3232");
    assert.equal(span.dialNumber, "+16108423232");
    const [plain] = detectPhoneNumbers("610-842-3232");
    assert.equal(plain.dialNumber, "6108423232");
  });

  test("finds a 7-digit number only with a separator", () => {
    assert.deepEqual(texts(detectPhoneNumbers("call 842-3232")), [
      "842-3232",
    ]);
    assert.deepEqual(texts(detectPhoneNumbers("code 8423232")), []);
  });

  test("rejects area codes and exchanges starting with 0 or 1", () => {
    assert.deepEqual(texts(detectPhoneNumbers("010-842-3232")), []);
    assert.deepEqual(texts(detectPhoneNumbers("610-142-3232")), []);
    assert.deepEqual(texts(detectPhoneNumbers("142-3232")), []);
  });

  test("rejects an 11-digit run not starting with 1", () => {
    assert.deepEqual(texts(detectPhoneNumbers("26108423232")), []);
  });

  test("rejects digits inside a longer run or a word", () => {
    assert.deepEqual(texts(detectPhoneNumbers("order 610842323299")), []);
    assert.deepEqual(texts(detectPhoneNumbers("id A6108423232")), []);
  });

  test("rejects dates", () => {
    assert.deepEqual(texts(detectPhoneNumbers("on 2026-11-24")), []);
    assert.deepEqual(texts(detectPhoneNumbers("on 11/24/2026")), []);
  });

  test("caps the input like the OTP detector", () => {
    assert.deepEqual(
      texts(detectPhoneNumbers(`x`.repeat(2001) + " 610-842-3232")),
      [],
    );
  });
});

describe("detectEmails", () => {
  test("finds plain addresses", () => {
    assert.deepEqual(texts(detectEmails("mail bob@example.com")), [
      "bob@example.com",
    ]);
    assert.deepEqual(
      texts(detectEmails("mail first.last+tag@mail.example.co.uk")),
      ["first.last+tag@mail.example.co.uk"],
    );
  });

  test("keeps a sentence-final period out of the match", () => {
    assert.deepEqual(texts(detectEmails("mail bob@example.com. Thanks")), [
      "bob@example.com",
    ]);
  });

  test("rejects a leading or trailing dot in the local part", () => {
    assert.deepEqual(texts(detectEmails(".bob@example.com")), []);
    assert.deepEqual(texts(detectEmails("bob.@example.com")), []);
  });

  test("rejects an empty or hyphen-edged domain label", () => {
    assert.deepEqual(texts(detectEmails("bob@example..com")), []);
    assert.deepEqual(texts(detectEmails("bob@-example.com")), []);
  });

  test("rejects a one-letter TLD", () => {
    assert.deepEqual(texts(detectEmails("bob@example.c")), []);
  });
});

describe("detectAddresses", () => {
  test("finds a street address", () => {
    assert.deepEqual(texts(detectAddresses("meet at 123 Main St")), [
      "123 Main St",
    ]);
    assert.deepEqual(
      texts(detectAddresses("meet at 123 Martin Luther King Jr Blvd")),
      ["123 Martin Luther King Jr Blvd"],
    );
  });

  test("extends over a city/state/ZIP tail", () => {
    assert.deepEqual(
      texts(
        detectAddresses("meet at 123 Main St, Springfield, IL 62701"),
      ),
      ["123 Main St, Springfield, IL 62701"],
    );
    assert.deepEqual(
      texts(detectAddresses("meet at 123 Main St, IL 62701-1234")),
      ["123 Main St, IL 62701-1234"],
    );
    assert.deepEqual(
      texts(detectAddresses("meet at 123 Main St, Springfield IL 62701")),
      ["123 Main St, Springfield IL 62701"],
    );
  });

  test("does not extend over a fake state code", () => {
    assert.deepEqual(
      texts(detectAddresses("meet at 123 Main St, AB 12345")),
      ["123 Main St"],
    );
  });

  test("rejects a count before a street name", () => {
    // "5 guys at Main St" — the number is a count, not a house
    // number (a lowercase-first match needs a tail to count).
    assert.deepEqual(texts(detectAddresses("5 guys at Main St")), []);
  });

  test("rejects a version-like prefix", () => {
    assert.deepEqual(texts(detectAddresses("v2.0 Main St")), []);
  });

  test("finds an address in any case with a city/state/ZIP tail", () => {
    // The detected text keeps the case the user wrote, so the
    // directions query is verbatim.
    for (const address of [
      "5466 Elam Rd, Kinzers, PA 17535",
      "5466 elam rd, kinzers, pa 17535",
      "5466 Elam Rd, kinzers, PA 17535",
      "5466 ELAM RD, KINZERS, PA 17535",
    ]) {
      assert.deepEqual(texts(detectAddresses(`meet at ${address}`)), [address]);
    }
  });

  test("rejects a lowercase sentence shaped like an address", () => {
    assert.deepEqual(texts(detectAddresses("5 minutes walk down main street")), []);
  });

  test("misses a lowercase-first street name without a tail", () => {
    // The tail gate: a lowercase address with no tail is the
    // accepted cost of keeping sentences out.
    assert.deepEqual(texts(detectAddresses("123 main st")), []);
  });
});

describe("detectTrackingNumbers", () => {
  test("UPS: the documented example passes, one digit off fails", () => {
    assert.equal(isValidUpsNumber("1Z999AA10123456784"), true);
    assert.equal(isValidUpsNumber("1Z999AA10123456785"), false);
    assert.deepEqual(
      texts(detectTrackingNumbers("ups 1Z999AA10123456784")),
      ["1Z999AA10123456784"],
    );
    assert.deepEqual(
      texts(detectTrackingNumbers("ups 1Z999AA10123456785")),
      [],
    );
  });

  test("UPS: lowercase input validates too", () => {
    assert.deepEqual(
      texts(detectTrackingNumbers("ups 1z999aa10123456784")),
      ["1z999aa10123456784"],
    );
  });

  test("FedEx Express 12-digit: documented examples pass", () => {
    assert.deepEqual(
      texts(detectTrackingNumbers("fedex 012345678983")),
      ["012345678983"],
    );
    assert.deepEqual(
      texts(detectTrackingNumbers("fedex 986578788855")),
      ["986578788855"],
    );
    assert.deepEqual(
      texts(detectTrackingNumbers("fedex 986578788856")),
      [],
    );
  });

  test("FedEx Ground 15-digit: the mod-10 check decides", () => {
    // Body 12345678901234 → mod-10 3/1 check digit 3 (hand-computed).
    assert.deepEqual(
      texts(detectTrackingNumbers("fedex 123456789012343")),
      ["123456789012343"],
    );
    assert.deepEqual(
      texts(detectTrackingNumbers("fedex 123456789012344")),
      [],
    );
  });

  test("USPS 20-digit: prefix + mod-10 check decide", () => {
    // Body 9400110200880000000 → check digit 1 (hand-computed).
    const found = detectTrackingNumbers("usps 94001102008800000001");
    assert.deepEqual(texts(found), ["94001102008800000001"]);
    assert.equal(found[0].carrier, "usps");
    assert.deepEqual(
      texts(detectTrackingNumbers("usps 94001102008800000002")),
      [],
    );
    // A 20-digit run outside the USPS prefix set is not USPS.
    assert.deepEqual(
      texts(detectTrackingNumbers("xx 12001102008800000001")),
      [],
    );
  });

  test("S10 international: the mod-11 check decides", () => {
    // Serial 12345678 → weights 8,6,4,2,3,5,9,7 total 204,
    // 11 − (204 mod 11) = 5 (hand-computed).
    assert.deepEqual(texts(detectTrackingNumbers("EE123456785US")), [
      "EE123456785US",
    ]);
    assert.deepEqual(texts(detectTrackingNumbers("EE123456786US")), []);
  });

  test("SmartPost 96: shape + a tracking word, no bare match", () => {
    const found = detectTrackingNumbers(
      "your package 96120190000000000000 is on its way",
    );
    assert.deepEqual(texts(found), ["96120190000000000000"]);
    assert.equal(found[0].carrier, "fedex");
    assert.deepEqual(
      texts(detectTrackingNumbers("ref 96120190000000000000")),
      [],
    );
  });

  test("a tracking URL carries the carrier page", () => {
    const [span] = detectTrackingNumbers("1Z999AA10123456784");
    assert.equal(
      span.url,
      "https://www.ups.com/track?tracknum=1Z999AA10123456784&accept_UPS_license_agreement=yes&loc=en_US&requester=ST/trackdetails",
    );
  });
});

describe("detectDateTimes", () => {
  test("month + day, with and without a year", () => {
    const [dec5] = detectDateTimes("meet Dec 5", NOW);
    assert.equal(dec5.date?.getFullYear(), 2026);
    assert.equal(dec5.date?.getMonth(), 11);
    assert.equal(dec5.date?.getDate(), 5);
    assert.equal(dec5.hasTime, false);
    const [dec5y] = detectDateTimes("meet Dec 5, 2027", NOW);
    assert.equal(dec5y.date?.getFullYear(), 2027);
  });

  test("a past month/day without a year rolls to next year", () => {
    const [nov20] = detectDateTimes("meet Nov 20", NOW);
    assert.equal(nov20.date?.getFullYear(), 2027);
    assert.equal(nov20.date?.getMonth(), 10);
    assert.equal(nov20.date?.getDate(), 20);
  });

  test("day-first form + ordinal suffixes", () => {
    const [fifth] = detectDateTimes("meet 5th December", NOW);
    assert.equal(fifth.date?.getMonth(), 11);
    assert.equal(fifth.date?.getDate(), 5);
  });

  test("numeric and ISO forms", () => {
    const [us] = detectDateTimes("meet 12/5/2026", NOW);
    assert.equal(us.date?.getMonth(), 11);
    assert.equal(us.date?.getDate(), 5);
    const [iso] = detectDateTimes("meet 2026-12-05", NOW);
    assert.equal(iso.date?.getMonth(), 11);
    assert.equal(iso.date?.getDate(), 5);
    const [short] = detectDateTimes("meet 12/5", NOW);
    assert.equal(short.date?.getFullYear(), 2026);
  });

  test("today / tomorrow, with a time attached", () => {
    const [tomorrow] = detectDateTimes("meet tomorrow at 3pm", NOW);
    assert.equal(tomorrow.text, "tomorrow at 3pm");
    assert.equal(tomorrow.date?.getDate(), 25);
    assert.equal(tomorrow.date?.getHours(), 15);
    assert.equal(tomorrow.hasTime, true);
  });

  test("weekdays resolve to the next occurrence", () => {
    // NOW is Tuesday Nov 24, 10:00.
    // Today, past time: next week.
    const [past] = detectDateTimes("see you Tuesday at 9am", NOW);
    assert.equal(past.date?.getDate(), 1);
    assert.equal(past.date?.getMonth(), 11);
    // Today, future time: today.
    const [future] = detectDateTimes("see you Tuesday at 3pm", NOW);
    assert.equal(future.date?.getDate(), 24);
    assert.equal(future.date?.getHours(), 15);
  });

  test("a bare relative day is conversational, not an event", () => {
    // Round 57 device test — "I did that today" showed an
    // "Add to calendar" pill for a midnight event. A relative
    // reference needs a time after it; without one there is no span
    // at all, so no pill on any surface.
    assert.deepEqual(texts(detectDateTimes("I did that today", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("today was fun", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("see you tomorrow", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("see you Friday", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("see you next Friday", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("see you Tuesday", NOW)), []);
    // Two bare relatives in one message: zero calendar actions, not
    // one — both spans are suppressed (Kristin's message, 2026-11-26:
    // "today" + "next Sunday", neither with a time).
    const twoBare =
      "Hey, missed you guys today! You probably heard we were out see you guys this next Sunday!";
    assert.deepEqual(texts(detectDateTimes(twoBare, NOW)), []);
    // End to end for the pill: no datetime span, so BubbleText
    // renders no "Add to calendar" pill for this message.
    assert.equal(
      detectSmartSpans(twoBare, NOW).some((s) => s.kind === "datetime"),
      false,
    );
    // With a time, the same references still fire — one pill.
    const [todayAt3] = detectDateTimes("meet today at 3pm", NOW);
    assert.equal(todayAt3.date?.getDate(), 24);
    assert.equal(todayAt3.date?.getHours(), 15);
    assert.equal(todayAt3.hasTime, true);
    const [tomorrow10] = detectDateTimes("meet tomorrow 10am", NOW);
    assert.equal(tomorrow10.date?.getDate(), 25);
    assert.equal(tomorrow10.date?.getHours(), 10);
    const [friday6] = detectDateTimes("see you Friday 6pm", NOW);
    assert.equal(friday6.date?.getDate(), 27);
    assert.equal(friday6.date?.getHours(), 18);
    assert.equal(
      detectSmartSpans("see you Sunday at 2pm", NOW).filter(
        (s) => s.kind === "datetime",
      ).length,
      1,
    );
    // Explicit dates stay all-day, and a bare time still fires —
    // unchanged by this fix.
    const [dec5] = detectDateTimes("meet Dec 5", NOW);
    assert.equal(dec5.hasTime, false);
    const [at3] = detectDateTimes("see you at 3pm", NOW);
    assert.equal(at3.date?.getHours(), 15);
    assert.equal(at3.hasTime, true);
  });

  test("a bare time resolves to today, or tomorrow when past", () => {
    const [later] = detectDateTimes("see you at 3pm", NOW);
    assert.equal(later.date?.getDate(), 24);
    assert.equal(later.date?.getHours(), 15);
    const [earlier] = detectDateTimes("see you at 9am", NOW);
    assert.equal(earlier.date?.getDate(), 25);
    assert.equal(earlier.date?.getHours(), 9);
  });

  test("noon, midnight, 24h times", () => {
    const [noon] = detectDateTimes("meet tomorrow at noon", NOW);
    assert.equal(noon.date?.getHours(), 12);
    const [midnight] = detectDateTimes("meet tomorrow at midnight", NOW);
    assert.equal(midnight.date?.getHours(), 0);
    const [late] = detectDateTimes("meet Dec 5 at 15:30", NOW);
    assert.equal(late.date?.getHours(), 15);
    assert.equal(late.date?.getMinutes(), 30);
  });

  test("a bare month name never matches", () => {
    assert.deepEqual(texts(detectDateTimes("May I come?", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("March on", NOW)), []);
  });

  test("an impossible date yields no span", () => {
    assert.deepEqual(texts(detectDateTimes("meet Feb 30", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("meet 13/5/2026", NOW)), []);
  });

  test("a bare 'at 3' is too ambiguous", () => {
    assert.deepEqual(texts(detectDateTimes("see you at 3", NOW)), []);
  });

  test("a bad time still leaves the date", () => {
    const [span] = detectDateTimes("meet Dec 5 at 13pm", NOW);
    assert.equal(span.text, "Dec 5");
    assert.equal(span.hasTime, false);
  });

  test("a numeric range followed by a duration unit is not a date", () => {
    // Round 60 device test — "4-5 hrs isn't bad in one go at night"
    // showed an "Add to calendar" pill for 2027-04-05.
    assert.deepEqual(
      texts(detectDateTimes("4-5 hrs isn't bad in one go at night", NOW)),
      [],
    );
    assert.deepEqual(texts(detectDateTimes("it took 4-5 hours", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("wait 4/5 mins", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("back in 4-5 days", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("in 4-5 weeks", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("ran 4-5 hr", NOW)), []);
    assert.deepEqual(texts(detectDateTimes("ran 4-5 min", NOW)), []);
    // No duration after it: still a date.
    assert.deepEqual(texts(detectDateTimes("meet on 4/5", NOW)), ["4/5"]);
    assert.deepEqual(texts(detectDateTimes("4-5", NOW)), ["4-5"]);
    assert.deepEqual(texts(detectDateTimes("meet Dec 5", NOW)), ["Dec 5"]);
    // End to end for the pill: no datetime span, so BubbleText
    // renders no "Add to calendar" pill for the duration message.
    assert.equal(
      detectSmartSpans("4-5 hrs isn't bad in one go at night", NOW).some(
        (s) => s.kind === "datetime",
      ),
      false,
    );
  });
});

describe("detectSmartSpans / segmentBubbleText", () => {
  test("a URL wins over a tracking number inside it", () => {
    const spans = detectSmartSpans(
      "see https://example.com/a?b=1Z999AA10123456784",
      NOW,
    );
    assert.equal(spans.length, 1);
    assert.equal(spans[0].kind, "url");
  });

  test("a URL wins over an email inside it", () => {
    const spans = detectSmartSpans(
      "see https://example.com/?to=bob@example.com",
      NOW,
    );
    assert.equal(spans.length, 1);
    assert.equal(spans[0].kind, "url");
  });

  test("an email wins over the bare domain inside it", () => {
    const spans = detectSmartSpans("mail bob@example.com", NOW);
    assert.equal(spans.length, 1);
    assert.equal(spans[0].kind, "email");
  });

  test("segments split text and actions in order", () => {
    const segments = segmentBubbleText(
      "Call 610-842-3232 on Dec 5",
      NOW,
    );
    assert.deepEqual(
      segments.map((s) => [s.kind, s.text]),
      [
        ["text", "Call "],
        ["phone", "610-842-3232"],
        ["text", " on "],
        ["datetime", "Dec 5"],
      ],
    );
  });

  test("no detections returns one text segment", () => {
    assert.deepEqual(segmentBubbleText("hello there", NOW), [
      { kind: "text", text: "hello there" },
    ]);
  });

  test("the input cap returns the whole body as text", () => {
    const body = `${"x".repeat(2001)} 610-842-3232`;
    assert.deepEqual(segmentBubbleText(body, NOW), [
      { kind: "text", text: body },
    ]);
  });
});

describe("maps providers", () => {
  test("parseMapsProvider defaults on unknown values", () => {
    assert.equal(parseMapsProvider("google"), "google");
    assert.equal(parseMapsProvider("apple"), "apple");
    assert.equal(parseMapsProvider("osm"), "osm");
    assert.equal(parseMapsProvider("system"), "system");
    assert.equal(parseMapsProvider("bing"), "system");
    assert.equal(parseMapsProvider(null), "system");
    assert.equal(parseMapsProvider(undefined), "system");
  });

  test("directionsUrl builds the provider directions URL", () => {
    assert.equal(
      directionsUrl("google", "123 Main St"),
      "https://www.google.com/maps/dir/?api=1&destination=123%20Main%20St",
    );
    assert.equal(
      directionsUrl("apple", "123 Main St"),
      "https://maps.apple.com/?daddr=123%20Main%20St",
    );
    assert.equal(
      directionsUrl("osm", "123 Main St"),
      "https://www.openstreetmap.org/directions?to=123%20Main%20St",
    );
    assert.equal(directionsUrl("system", "123 Main St"), "geo:0,0?q=123%20Main%20St");
  });

  // Round 56 — the structural OSM strip, same rule as the phone
  // (`stripLocalityForOsm` in `SmartActionIntents`): the locality
  // breaks the OSM load, so it is dropped before "ST ZIP".
  test("stripLocalityForOsm drops the locality before a state + ZIP", () => {
    assert.equal(
      stripLocalityForOsm("5466 Elam Rd, Kinzers, PA 17535"),
      "5466 Elam Rd, PA 17535",
    );
    // Earlier components survive.
    assert.equal(
      stripLocalityForOsm("Apt 4, 5466 Elam Rd, Kinzers, PA 17535"),
      "Apt 4, 5466 Elam Rd, PA 17535",
    );
    // Short addresses, non-US tails, and city-only addresses unchanged.
    assert.equal(stripLocalityForOsm("5466 Elam Rd, PA 17535"), "5466 Elam Rd, PA 17535");
    assert.equal(stripLocalityForOsm("Kinzers, PA 17535"), "Kinzers, PA 17535");
    assert.equal(
      stripLocalityForOsm("10 Downing St, London SW1A 2AA"),
      "10 Downing St, London SW1A 2AA",
    );
  });

  test("stripLocalityForOsm drops a lowercase locality before a lowercase state + ZIP", () => {
    assert.equal(
      stripLocalityForOsm("5466 elam rd, kinzers, pa 17535"),
      "5466 elam rd, pa 17535",
    );
  });

  test("stripLocalityForOsm strips the comma-less detector shapes (round 60)", () => {
    // The detector's tail commas are optional, so a detected span
    // can glue the city to the street or to the state + ZIP — and
    // the round-56 strip returned both unchanged, city and all.
    // City glued to the street (no comma before it):
    assert.equal(
      stripLocalityForOsm("5466 Elam Rd Kinzers, PA 17535"),
      "5466 Elam Rd, PA 17535",
    );
    // Multi-word city glued to the street:
    assert.equal(
      stripLocalityForOsm("5466 Elam Rd New Holland, PA 17557"),
      "5466 Elam Rd, PA 17557",
    );
    // City glued to the state + ZIP (no comma before the state):
    assert.equal(
      stripLocalityForOsm("5466 Elam Rd, Kinzers PA 17535"),
      "5466 Elam Rd, PA 17535",
    );
    // Earlier components survive a glued street + city:
    assert.equal(
      stripLocalityForOsm("Apt 4, 5466 Elam Rd Kinzers, PA 17535"),
      "Apt 4, 5466 Elam Rd, PA 17535",
    );
    // A bare "City ST ZIP" is only the locality — unchanged.
    assert.equal(
      stripLocalityForOsm("Kinzers PA 17535"),
      "Kinzers PA 17535",
    );
    // End to end: the detector yields the comma-less span, and the
    // OSM URL carries no city for it.
    const [span] = detectAddresses("meet at 5466 Elam Rd Kinzers, PA 17535");
    assert.equal(span.text, "5466 Elam Rd Kinzers, PA 17535");
    assert.equal(
      directionsUrl("osm", span.text),
      "https://www.openstreetmap.org/directions?to=5466%20Elam%20Rd%2C%20PA%2017535",
    );
    const [span2] = detectAddresses("meet at 5466 Elam Rd, Kinzers PA 17535");
    assert.equal(
      directionsUrl("osm", span2.text),
      "https://www.openstreetmap.org/directions?to=5466%20Elam%20Rd%2C%20PA%2017535",
    );
  });

  test("directionsUrl strips the locality for OSM only", () => {
    assert.equal(
      directionsUrl("osm", "5466 Elam Rd, Kinzers, PA 17535"),
      "https://www.openstreetmap.org/directions?to=5466%20Elam%20Rd%2C%20PA%2017535",
    );
    assert.equal(
      directionsUrl("google", "5466 Elam Rd, Kinzers, PA 17535"),
      "https://www.google.com/maps/dir/?api=1&destination=5466%20Elam%20Rd%2C%20Kinzers%2C%20PA%2017535",
    );
    assert.equal(
      directionsUrl("system", "5466 Elam Rd, Kinzers, PA 17535"),
      "geo:0,0?q=5466%20Elam%20Rd%2C%20Kinzers%2C%20PA%2017535",
    );
  });

  test("directionsUrl keeps a lowercase address as written, stripping the locality for OSM only", () => {
    assert.equal(
      directionsUrl("osm", "5466 elam rd, kinzers, pa 17535"),
      "https://www.openstreetmap.org/directions?to=5466%20elam%20rd%2C%20pa%2017535",
    );
    assert.equal(
      directionsUrl("google", "5466 elam rd, kinzers, pa 17535"),
      "https://www.google.com/maps/dir/?api=1&destination=5466%20elam%20rd%2C%20kinzers%2C%20pa%2017535",
    );
  });
});

describe("trackingUrl", () => {
  test("builds the carrier page URL", () => {
    assert.equal(
      trackingUrl("ups", "1Z999AA10123456784"),
      "https://www.ups.com/track?tracknum=1Z999AA10123456784&accept_UPS_license_agreement=yes&loc=en_US&requester=ST/trackdetails",
    );
    assert.equal(
      trackingUrl("usps", "94001102008800000001"),
      "https://tools.usps.com/go/TrackConfirmAction_input?qtc_tLabels1=94001102008800000001",
    );
    assert.equal(
      trackingUrl("fedex", "986578788855"),
      "https://www.fedex.com/apps/fedextrack/?tracknumbers=986578788855",
    );
  });

  // Round 56 — the UPS deep link Kristin's device test verified
  // (1Z7A377E0392030514): the bare track?tracknum= URL redirects to
  // a broken page; the license-agreement + loc + /trackdetails form
  // lands on the details page.
  test("the UPS URL carries the license agreement and trackdetails", () => {
    assert.equal(
      trackingUrl("ups", "1Z7A377E0392030514"),
      "https://www.ups.com/track?tracknum=1Z7A377E0392030514&accept_UPS_license_agreement=yes&loc=en_US&requester=ST/trackdetails",
    );
  });

  test("carrierDisplayName names the carrier for pill labels", () => {
    assert.equal(carrierDisplayName("ups"), "UPS");
    assert.equal(carrierDisplayName("usps"), "USPS");
    assert.equal(carrierDisplayName("fedex"), "FedEx");
  });
});
