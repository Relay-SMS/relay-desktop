/**
 * Smart actions (round 53): the five detections the phone added to
 * its bubbles, ported to the desktop thread — phone numbers, email
 * addresses, physical addresses, dates/times, and tracking numbers —
 * plus the URL spans they share the bubble with. The desktop had no
 * linkification at all (ThreadView rendered the body as plain text),
 * so this module also owns the bubble segmenter: `segmentBubbleText`
 * splits a body into plain-text runs and tappable action spans, and
 * `BubbleText.tsx` renders them.
 *
 * Doctrine, same as the phone's OtpCodeDetector: a missed detection
 * costs one manual action; a false positive teaches the user to
 * ignore the feature. Every detector below is conservative — a
 * phone number needs a valid NANP shape, a tracking number needs
 * its carrier's check digit, a bare month name never matches
 * without a day number — and the overlap rule keeps detectors from
 * fighting: URLs win over everything inside them, then email,
 * tracking, phone, address, date/time. A tracking number or email
 * inside a URL never fragments the URL.
 *
 * Pure module — covered by `tests/smartActions.test.ts`. No Tauri
 * imports: the actions themselves (dial, opener, calendar save)
 * live in the components that render the spans.
 *
 * v1 limits, on purpose: phone numbers are NANP (US/Canada) only;
 * addresses are US street addresses only (a house number, a street
 * name, a suffix, optionally city/state/ZIP); dates are English
 * month/weekday names and US numeric forms. International forms are
 * the known gap — they simply don't detect, they never mis-detect.
 */

import { findUrlSpans } from "./linkPreview";

export type SmartActionKind =
  | "url"
  | "phone"
  | "email"
  | "address"
  | "datetime"
  | "tracking";

export type TrackingCarrier = "ups" | "usps" | "fedex";

/** One detected span in a message body. */
export interface SmartSpan {
  kind: SmartActionKind;
  start: number;
  end: number;
  /** The exact matched text. */
  text: string;
  /** URL spans: the normalized https target. Tracking spans: the
   * carrier's tracking page for the number. */
  url?: string;
  /** Phone spans: the digits to dial (formatting stripped, a
   * leading `+` kept when the text had one). */
  dialNumber?: string;
  /** Tracking spans: which carrier. */
  carrier?: TrackingCarrier;
  /** Datetime spans: the parsed start. */
  date?: Date;
  /** Datetime spans: true when a time was given (else an all-day event). */
  hasTime?: boolean;
}

/** One run of a segmented bubble body: plain text or one action. */
export type BubbleSegment =
  | { kind: "text"; text: string }
  | { kind: SmartActionKind; text: string; span: SmartSpan };

/** Mobile's linkify input cap, shared with the OTP detector: no
 * detection past 2,000 chars. */
export const SMART_ACTIONS_INPUT_CAP = 2000;

// ---------------------------------------------------------------------------
// Phones (NANP)
// ---------------------------------------------------------------------------

/**
 * A 10- or 11-digit NANP number: optional `+1`/`1` country code,
 * area code (parenthesized or bare), exchange, subscriber — with or
 * without separators. The lookarounds keep it from matching a run
 * inside a longer digit string (an order number) or a word.
 */
const PHONE_10_REGEX =
  /(?<![\d\p{L}\-+])(\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4}(?![\d-])/gu;
/**
 * A 7-digit local number — only WITH a separator between the
 * exchange and the subscriber ("842-3232"): a bare 7-digit run is
 * too often an id or a code to claim as a phone number.
 */
const PHONE_7_REGEX =
  /(?<![\d\p{L}\-+])(?:\(\d{3}\)|\d{3})[-.\s]\d{4}(?![\d-])/gu;

/**
 * The phone numbers in `text` (NANP only — see the module doc). A
 * match is kept only when its digits validate: an 11-digit run
 * must start with `1`, a 10-digit run needs an area code and an
 * exchange that both start with 2–9, a 7-digit run needs an
 * exchange starting with 2–9. `dialNumber` is the digits as
 * dialed (a leading `+` kept when the text had one).
 */
export function detectPhoneNumbers(text: string): SmartSpan[] {
  if (text.length === 0 || text.length > SMART_ACTIONS_INPUT_CAP) return [];
  const spans: SmartSpan[] = [];
  const accept = (match: RegExpExecArray, digits: string): void => {
    const raw = match[0];
    const national =
      digits.length === 11
        ? digits.startsWith("1")
          ? digits.slice(1)
          : null
        : digits.length === 10
          ? digits
          : digits.length === 7
            ? digits
            : null;
    if (national === null) return;
    // NANP: the area code (when present) and the exchange never
    // start with 0 or 1.
    const exchange = national.length === 10 ? national.slice(3, 6) : national.slice(0, 3);
    if (national.length === 10 && (national[0] < "2" || national[0] > "9")) return;
    if (exchange[0] < "2" || exchange[0] > "9") return;
    const dialNumber = raw.trimStart().startsWith("+")
      ? `+${digits}`
      : digits;
    spans.push({
      kind: "phone",
      start: match.index,
      end: match.index + raw.length,
      text: raw,
      dialNumber,
    });
  };
  PHONE_10_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PHONE_10_REGEX.exec(text)) !== null) {
    accept(match, match[0].replace(/\D/g, ""));
  }
  // 7-digit matches that don't overlap an accepted 10/11-digit one
  // (a 10-digit number's tail must never double-detect as local).
  PHONE_7_REGEX.lastIndex = 0;
  while ((match = PHONE_7_REGEX.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (spans.some((s) => start < s.end && end > s.start)) continue;
    accept(match, match[0].replace(/\D/g, ""));
  }
  return spans;
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

const EMAIL_REGEX =
  /(?<![\w.+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;

/** The email addresses in `text`. A match is kept only when its
 * local part doesn't start or end with a dot and every domain label
 * is non-empty and doesn't start or end with a hyphen. */
export function detectEmails(text: string): SmartSpan[] {
  if (text.length === 0 || text.length > SMART_ACTIONS_INPUT_CAP) return [];
  const spans: SmartSpan[] = [];
  EMAIL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMAIL_REGEX.exec(text)) !== null) {
    const raw = match[0];
    const at = raw.lastIndexOf("@");
    const local = raw.slice(0, at);
    const domain = raw.slice(at + 1);
    if (local.startsWith(".") || local.endsWith(".")) continue;
    const labels = domain.split(".");
    if (
      labels.some(
        (label) =>
          label.length === 0 ||
          label.startsWith("-") ||
          label.endsWith("-"),
      )
    ) {
      continue;
    }
    spans.push({
      kind: "email",
      start: match.index,
      end: match.index + raw.length,
      text: raw,
    });
  }
  return spans;
}

// ---------------------------------------------------------------------------
// Physical addresses (US, v1)
// ---------------------------------------------------------------------------

const STREET_SUFFIXES =
  "Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Lane|Ln|Drive|Dr|Court|Ct|Place|Pl|Way|Highway|Hwy|Square|Sq|Terrace|Ter|Trail|Trl|Circle|Cir";
/**
 * A US street address: a house number, then 1–4 street-name words,
 * then a suffix. The suffix matches in any case (`i` flag), and the
 * first name word may start lowercase — but a lowercase-first match
 * only counts when a city/state/ZIP tail extends it (the gate in
 * `detectAddresses`): without that, "5 guys at Main St" matches ("5"
 * + "guys at Main" + "St"), and a count is not a house number. A
 * capitalised first word needs no tail. Lowercase addresses with a
 * tail ("123 main st, springfield, il 62701") detect; bare ones
 * ("123 main st") are the accepted miss. The lookbehind keeps
 * "v2.0 Main St" from matching its "0 Main St" tail.
 */
const STREET_REGEX = new RegExp(
  `(?<![\\d\\p{L}.])\\d{1,5}\\s+[A-Za-z][A-Za-z0-9.'-]*(?:\\s+[A-Za-z][A-Za-z0-9.'-]*){0,3}\\s+(?:${STREET_SUFFIXES})\\b\\.?`,
  "giu",
);
/**
 * The city/state/ZIP tail after a street match: an optional city
 * (with or without the comma), then a two-letter state and a 5-digit
 * (+4) ZIP. City and state match in any case (`i` flag) — the state
 * is upper-cased before the `US_STATES` check in `detectAddresses`.
 * Anchored at the street match's end, so it only ever extends a real
 * street address.
 */
const ADDRESS_TAIL_REGEX =
  /^\s*,?\s*(?:([A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*)*)\s*,?\s+)?([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\b/i;

/** US state codes (the 50 + DC) — the tail's state must be a real one. */
const US_STATES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI",
  "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN",
  "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH",
  "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA",
  "WV", "WI", "WY",
]);

/**
 * The US street addresses in `text` (v1 — see the module doc). A
 * street match extends over a `, City, ST ZIP` tail when one
 * follows (the state must be a real US state code, so "Main St,
 * The IL 62701" extends but "Main St, AB 12345" does not). The
 * lowercase gate: a first street-name word starting lowercase only
 * counts when the tail extended the match — otherwise "5 minutes
 * walk down main street" would be an address, and a bare lowercase
 * street ("123 main st") still does not detect.
 */
export function detectAddresses(text: string): SmartSpan[] {
  if (text.length === 0 || text.length > SMART_ACTIONS_INPUT_CAP) return [];
  const spans: SmartSpan[] = [];
  STREET_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STREET_REGEX.exec(text)) !== null) {
    const coreEnd = match.index + match[0].length;
    let end = coreEnd;
    const tail = ADDRESS_TAIL_REGEX.exec(text.slice(end));
    if (tail !== null && US_STATES.has(tail[2].toUpperCase())) {
      end += tail[0].length;
    }
    const firstWord = match[0].replace(/^\d{1,5}\s+/, "");
    const firstChar = firstWord[0];
    if (
      firstChar !== undefined &&
      firstChar >= "a" &&
      firstChar <= "z" &&
      end === coreEnd
    ) {
      continue;
    }
    spans.push({
      kind: "address",
      start: match.index,
      end,
      text: text.slice(match.index, end),
    });
  }
  return spans;
}


// ---------------------------------------------------------------------------
// Tracking numbers (check-digit validated)
// ---------------------------------------------------------------------------

/**
 * UPS 1Z check digit, over the fifteen characters after the `1Z`
 * prefix (the prefix is outside the checksum): letters map to
 * digits by `(ASCII − 63) mod 10` (A=2 … Z=7), even offsets count
 * once, odd offsets twice, and the check digit brings the total to
 * the next multiple of ten. Verified against UPS's own documented
 * example `1Z999AA10123456784` (check 4).
 */
export function upsCheckDigit(body15: string): string {
  let total = 0;
  for (let i = 0; i < body15.length; i++) {
    const c = body15[i];
    const value =
      c >= "0" && c <= "9"
        ? c.charCodeAt(0) - 48
        : (c.charCodeAt(0) - 63) % 10;
    total += i % 2 === 0 ? value : value * 2;
  }
  return String((10 - (total % 10)) % 10);
}

export function isValidUpsNumber(number: string): boolean {
  const clean = number.trim().toUpperCase();
  if (!/^1Z[0-9A-Z]{16}$/.test(clean)) return false;
  return upsCheckDigit(clean.slice(2, 17)) === clean[17];
}

/**
 * The shared mod-10 check (USPS IMpb + FedEx Ground): weights 3
 * and 1 counted from the right, starting with 3 on the digit just
 * before the check digit; the check digit brings the total to the
 * next multiple of ten. `body` is the digits WITHOUT the check
 * digit; returns the expected check digit.
 */
export function mod10Check31(body: string): string {
  let total = 0;
  for (let i = body.length - 1, weight = 3; i >= 0; i--, weight = weight === 3 ? 1 : 3) {
    total += (body.charCodeAt(i) - 48) * weight;
  }
  return String((10 - (total % 10)) % 10);
}

/**
 * FedEx Express (12-digit) check digit: weights 3, 1, 7 repeating
 * from the LEFT over the first eleven digits; the total mod 11,
 * then mod 10 (a remainder of 10 collapses to 0). Verified
 * against the documented example `012345678983` (check 3) and
 * `986578788855` (check 5).
 */
export function fedexExpressCheckDigit(body11: string): string {
  const weights = [3, 1, 7];
  let total = 0;
  for (let i = 0; i < body11.length; i++) {
    total += (body11.charCodeAt(i) - 48) * weights[i % 3];
  }
  return String((total % 11) % 10);
}

/**
 * UPU S10 check digit (the 13-character international form, `EE…
 * US`): the eight serial digits weighted 8, 6, 4, 2, 3, 5, 9, 7;
 * the check digit is 11 − (total mod 11), with 10 → 0 and 11 → 5.
 */
export function s10CheckDigit(serial8: string): string {
  const weights = [8, 6, 4, 2, 3, 5, 9, 7];
  let total = 0;
  for (let i = 0; i < 8; i++) {
    total += (serial8.charCodeAt(i) - 48) * weights[i];
  }
  const remainder = 11 - (total % 11);
  if (remainder === 10) return "0";
  if (remainder === 11) return "5";
  return String(remainder);
}

/** USPS 20/22-digit prefixes (IMpb service codes). */
const USPS_PREFIXES = new Set(["91", "92", "93", "94", "95"]);
/** Words that mark a bare digit run as a parcel, for the formats
 * whose check digit alone is too weak to trust (FedEx SmartPost's
 * 20/22-digit check runs over a 14-digit slice whose exact span
 * isn't verifiable from public sources, so those numbers are
 * gated on context instead of arithmetic — see below). */
const TRACKING_CONTEXT_REGEX =
  /\b(?:fedex|ups|usps|smartpost|tracking|track|shipment|shipped|delivery|deliver|package|parcel)\b/i;

const UPS_REGEX = /\b1Z[0-9A-Z]{16}\b/gi;
const LONG_DIGITS_REGEX = /\b\d{22}\b|\b\d{20}\b|\b\d{15}\b|\b\d{12}\b/g;
const S10_REGEX = /\b[A-Z]{2}\d{9}[A-Z]{2}\b/g;

/**
 * The tracking numbers in `text`, check-digit validated so order
 * numbers don't false-positive:
 * - UPS `1Z…` (18 chars): the UPS mod-10 check over the 15 chars
 *   after the prefix. Self-identifying — no context needed.
 * - USPS 20/22 digits: prefix 91–95 + the shared mod-10 check.
 * - FedEx Express 12 digits: the 3/1/7 mod-11-then-10 check.
 * - FedEx Ground 15 digits: the shared mod-10 check.
 * - FedEx SmartPost 20/22 digits starting `96`: shape + a
 *   tracking word nearby (its check runs over a 14-digit slice
 *   whose exact span public sources disagree on — arithmetic
 *   alone can't verify it, so context gates it instead).
 * - S10 international (`EE123456785US`): the mod-11 check.
 * A 20-digit run is tried as USPS first (prefix-gated, the more
 * specific claim), then FedEx.
 */
export function detectTrackingNumbers(text: string): SmartSpan[] {
  if (text.length === 0 || text.length > SMART_ACTIONS_INPUT_CAP) return [];
  const spans: SmartSpan[] = [];
  const push = (
    start: number,
    end: number,
    raw: string,
    carrier: TrackingCarrier,
  ): void => {
    spans.push({
      kind: "tracking",
      start,
      end,
      text: raw,
      carrier,
      url: trackingUrl(carrier, raw),
    });
  };
  UPS_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = UPS_REGEX.exec(text)) !== null) {
    if (isValidUpsNumber(match[0])) {
      push(match.index, match.index + match[0].length, match[0], "ups");
    }
  }
  LONG_DIGITS_REGEX.lastIndex = 0;
  while ((match = LONG_DIGITS_REGEX.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    if (spans.some((s) => start < s.end && end > s.start)) continue;
    const body = raw.slice(0, -1);
    const check = raw[raw.length - 1];
    if (raw.length === 12) {
      if (fedexExpressCheckDigit(body) === check) {
        push(start, end, raw, "fedex");
      }
      continue;
    }
    if (raw.length === 15) {
      if (mod10Check31(body) === check) {
        push(start, end, raw, "fedex");
      }
      continue;
    }
    // 20 or 22 digits: USPS first (prefix + check), then SmartPost
    // (96 prefix + a tracking word nearby — see the doc above).
    if (USPS_PREFIXES.has(raw.slice(0, 2)) && mod10Check31(body) === check) {
      push(start, end, raw, "usps");
      continue;
    }
    if (raw.startsWith("96")) {
      const context = text.slice(Math.max(0, start - 80), Math.min(text.length, end + 80));
      if (TRACKING_CONTEXT_REGEX.test(context)) {
        push(start, end, raw, "fedex");
      }
    }
  }
  S10_REGEX.lastIndex = 0;
  while ((match = S10_REGEX.exec(text)) !== null) {
    const raw = match[0];
    const digits = raw.slice(2, 11);
    if (s10CheckDigit(digits.slice(0, 8)) === digits[8]) {
      push(match.index, match.index + raw.length, raw, "usps");
    }
  }
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

// ---------------------------------------------------------------------------
// Dates / times
// ---------------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};
const MONTH_NAME =
  "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";
const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};
const WEEKDAY_NAME =
  "Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun";

/**
 * A date form. Month names ALWAYS need a day number next to them —
 * a bare "May" is a verb, not a month — while weekday names and
 * today/tomorrow ALWAYS need a time after them: a bare "today" is
 * conversational ("I did that today"), not an event, and a bare
 * "Friday" is a plan, not a calendar entry (round 57 device test).
 */
const MONTH_DAY_REGEX = new RegExp(
  `\\b(${MONTH_NAME})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s+(\\d{4}))?`,
  "gi",
);
const DAY_MONTH_REGEX = new RegExp(
  `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAME})\\.?\\s*,?\\s*(\\d{4})?`,
  "gi",
);
const ISO_DATE_REGEX = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g;
const NUMERIC_DATE_REGEX = /\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/g;
/**
 * Round 60 — a duration unit right after a numeric date ("4-5 hrs"):
 * the "4-5" is a duration, not April 5 (Kristin's message, "4-5 hrs
 * isn't bad in one go at night", showed an "Add to calendar" pill
 * for 2027-04-05). Anchored at the match's end, so "meet on 4/5"
 * still detects.
 */
const DURATION_AFTER_REGEX =
  /^\s+(hrs?|hours?|mins?|minutes?|days?|weeks?)\b/i;
const RELATIVE_DATE_REGEX = /\b(today|tomorrow)\b/gi;
const WEEKDAY_REGEX = new RegExp(
  `\\b(?:(next|this)\\s+)?(${WEEKDAY_NAME})\\b`,
  "gi",
);
/** A time right after a date ("Dec 5 at 3pm", "tomorrow 3:30pm",
 * "Friday, noon") — anchored at the date match's end. */
const TIME_AFTER_REGEX =
  /^\s*(?:,?\s*at\s+|\s+|,\s*)(?:(\d{1,2})(?::(\d{2}))?\s*([AaPp])\.?\s*[Mm]\.?|([01]?\d|2[0-3]):([0-5]\d)|(noon|midnight))\b/i;
/** A bare time ("see you at 3pm") — resolves to today (or tomorrow
 * when the time already passed). Requires "at" + am/pm or a 24h
 * clock: a bare "at 3" is too ambiguous to claim. */
const BARE_TIME_REGEX =
  /\bat\s+(?:(\d{1,2})(?::(\d{2}))?\s*([AaPp])\.?\s*[Mm]\.?|([01]?\d|2[0-3]):([0-5]\d)|(noon|midnight))\b/gi;

interface ParsedTime {
  hours: number;
  minutes: number;
}

function parseTimeGroups(
  hour12?: string,
  minute12?: string,
  meridiem?: string,
  hour24?: string,
  minute24?: string,
  named?: string,
): ParsedTime | null {
  if (named !== undefined) {
    return named.toLowerCase() === "noon"
      ? { hours: 12, minutes: 0 }
      : { hours: 0, minutes: 0 };
  }
  if (hour24 !== undefined && minute24 !== undefined) {
    const hours = Number(hour24);
    const minutes = Number(minute24);
    if (hours > 23 || minutes > 59) return null;
    return { hours, minutes };
  }
  if (hour12 !== undefined && meridiem !== undefined) {
    let hours = Number(hour12);
    const minutes = minute12 !== undefined ? Number(minute12) : 0;
    if (hours < 1 || hours > 12 || minutes > 59) return null;
    const pm = meridiem.toLowerCase() === "p";
    if (pm && hours !== 12) hours += 12;
    if (!pm && hours === 12) hours = 0;
    return { hours, minutes };
  }
  return null;
}

/** Build a date and verify the components round-trip (rejects Feb
 * 30, month 13, day 0 — the Date constructor would silently roll
 * them over). */
function makeDate(
  year: number,
  month: number,
  day: number,
  time?: ParsedTime,
): Date | null {
  const date = new Date(
    year,
    month,
    day,
    time?.hours ?? 0,
    time?.minutes ?? 0,
    0,
    0,
  );
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/**
 * The dates/times in `text`, each resolved to a concrete start.
 * `now` is the reference (injectable for tests). Resolution rules:
 * - A month/day without a year takes the next occurrence (this
 *   year when still ahead, else next year).
 * - A weekday takes the next occurrence: today when it IS today
 *   and a future time was given, else next week. "next Friday" is
 *   the Friday of next week; "this Friday" is this week's, or next
 *   week's when already past.
 * - A relative reference (today/tomorrow, weekday) with NO time
 *   yields no span at all: a bare "today" is conversational, not
 *   an event (round 57 device test — "I did that today" showed an
 *   "Add to calendar" pill for a midnight event). Only an explicit
 *   date (month/day, numeric, ISO) detects dateless, as an all-day
 *   event.
 * - A bare "at 3pm" is today when the time is still ahead, else
 *   tomorrow.
 * A date that doesn't parse (Feb 30) or a time that doesn't parse
 * (13pm) yields no span — except an explicit date, whose date part
 * alone still detects when only its time is bad ("Dec 5 at 13pm"
 * is an all-day Dec 5); a relative reference with a bad time
 * yields nothing, like a dateless one.
 */
export function detectDateTimes(text: string, now = new Date()): SmartSpan[] {
  if (text.length === 0 || text.length > SMART_ACTIONS_INPUT_CAP) return [];
  const spans: SmartSpan[] = [];
  const today = startOfDay(now);

  const push = (
    start: number,
    end: number,
    date: Date | null,
    hasTime: boolean,
  ): void => {
    if (date === null) return;
    spans.push({
      kind: "datetime",
      start,
      end,
      text: text.slice(start, end),
      date,
      hasTime,
    });
  };
  /** A time attached right after a date match (extends the span). */
  const timeAfter = (
    end: number,
  ): { end: number; time: ParsedTime } | null => {
    const found = TIME_AFTER_REGEX.exec(text.slice(end));
    if (found === null) return null;
    const time = parseTimeGroups(
      found[1],
      found[2],
      found[3],
      found[4],
      found[5],
      found[6],
    );
    if (time === null) return null;
    return { end: end + found[0].length, time };
  };

  MONTH_DAY_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MONTH_DAY_REGEX.exec(text)) !== null) {
    const month = MONTHS[match[1].toLowerCase().replace(".", "")];
    const day = Number(match[2]);
    const yearGiven =
      match[3] !== undefined ? Number(match[3]) : undefined;
    const attached = timeAfter(match.index + match[0].length);
    const end = attached !== null ? attached.end : match.index + match[0].length;
    const time = attached?.time;
    if (yearGiven !== undefined) {
      push(match.index, end, makeDate(yearGiven, month, day, time), time !== undefined);
      continue;
    }
    // No year: the next occurrence.
    let candidate = makeDate(today.getFullYear(), month, day, time);
    if (candidate !== null && candidate.getTime() < today.getTime()) {
      candidate = makeDate(today.getFullYear() + 1, month, day, time);
    }
    push(match.index, end, candidate, time !== undefined);
  }
  DAY_MONTH_REGEX.lastIndex = 0;
  while ((match = DAY_MONTH_REGEX.exec(text)) !== null) {
    const day = Number(match[1]);
    const month = MONTHS[match[2].toLowerCase().replace(".", "")];
    const yearGiven =
      match[3] !== undefined ? Number(match[3]) : undefined;
    const attached = timeAfter(match.index + match[0].length);
    const end = attached !== null ? attached.end : match.index + match[0].length;
    const time = attached?.time;
    if (yearGiven !== undefined) {
      push(match.index, end, makeDate(yearGiven, month, day, time), time !== undefined);
      continue;
    }
    let candidate = makeDate(today.getFullYear(), month, day, time);
    if (candidate !== null && candidate.getTime() < today.getTime()) {
      candidate = makeDate(today.getFullYear() + 1, month, day, time);
    }
    push(match.index, end, candidate, time !== undefined);
  }
  ISO_DATE_REGEX.lastIndex = 0;
  while ((match = ISO_DATE_REGEX.exec(text)) !== null) {
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const attached = timeAfter(match.index + match[0].length);
    const end = attached !== null ? attached.end : match.index + match[0].length;
    push(
      match.index,
      end,
      makeDate(year, month, day, attached?.time),
      attached !== null,
    );
  }
  NUMERIC_DATE_REGEX.lastIndex = 0;
  while ((match = NUMERIC_DATE_REGEX.exec(text)) !== null) {
    // Round 60 — a duration unit right after the match ("4-5 hrs"):
    // the digits are a duration, not a date — skip the span
    // entirely (see DURATION_AFTER_REGEX).
    if (
      DURATION_AFTER_REGEX.test(text.slice(match.index + match[0].length))
    ) {
      continue;
    }
    const month = Number(match[1]) - 1;
    const day = Number(match[2]);
    const yearRaw = match[3];
    const attached = timeAfter(match.index + match[0].length);
    const end = attached !== null ? attached.end : match.index + match[0].length;
    const time = attached?.time;
    if (yearRaw !== undefined) {
      // A 2-digit year is 20xx (a message date, not a historical one).
      const year =
        yearRaw.length === 2 ? 2000 + Number(yearRaw) : Number(yearRaw);
      push(match.index, end, makeDate(year, month, day, time), time !== undefined);
      continue;
    }
    let candidate = makeDate(today.getFullYear(), month, day, time);
    if (candidate !== null && candidate.getTime() < today.getTime()) {
      candidate = makeDate(today.getFullYear() + 1, month, day, time);
    }
    push(match.index, end, candidate, time !== undefined);
  }
  RELATIVE_DATE_REGEX.lastIndex = 0;
  while ((match = RELATIVE_DATE_REGEX.exec(text)) !== null) {
    const offset = match[1].toLowerCase() === "tomorrow" ? 1 : 0;
    const base = new Date(today);
    base.setDate(base.getDate() + offset);
    const attached = timeAfter(match.index + match[0].length);
    // A bare "today"/"tomorrow" is conversational, not an event —
    // no time after it means no span (see the doc comment above).
    if (attached === null) continue;
    const end = attached.end;
    const time = attached.time;
    push(
      match.index,
      end,
      makeDate(base.getFullYear(), base.getMonth(), base.getDate(), time),
      time !== undefined,
    );
  }
  WEEKDAY_REGEX.lastIndex = 0;
  while ((match = WEEKDAY_REGEX.exec(text)) !== null) {
    const qualifier = match[1]?.toLowerCase();
    const target = WEEKDAYS[match[2].toLowerCase()];
    const attached = timeAfter(match.index + match[0].length);
    // Same rule as today/tomorrow: a weekday with no time after it
    // ("see you Friday") is a plan, not a calendar entry — no span.
    if (attached === null) continue;
    const end = attached.end;
    const time = attached.time;
    // Days until the target weekday (0 = today).
    let delta = (target - today.getDay() + 7) % 7;
    if (qualifier === "next") {
      delta += 7;
    } else if (qualifier === "this") {
      // This week's — already past means next week.
      if (delta === 0 && time !== undefined) {
        const at = new Date(today);
        at.setHours(time.hours, time.minutes, 0, 0);
        if (at.getTime() <= now.getTime()) delta = 7;
      }
    } else if (delta === 0 && time !== undefined) {
      const at = new Date(today);
      at.setHours(time.hours, time.minutes, 0, 0);
      if (at.getTime() <= now.getTime()) delta = 7;
    }
    const base = new Date(today);
    base.setDate(base.getDate() + delta);
    push(
      match.index,
      end,
      makeDate(base.getFullYear(), base.getMonth(), base.getDate(), time),
      time !== undefined,
    );
  }
  // Bare times ("see you at 3pm") — only where no date span already
  // covers the text (a date+time match owns its time).
  BARE_TIME_REGEX.lastIndex = 0;
  while ((match = BARE_TIME_REGEX.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (spans.some((s) => start < s.end && end > s.start)) continue;
    const time = parseTimeGroups(
      match[1],
      match[2],
      match[3],
      match[4],
      match[5],
      match[6],
    );
    if (time === null) continue;
    const at = new Date(today);
    at.setHours(time.hours, time.minutes, 0, 0);
    if (at.getTime() <= now.getTime()) {
      at.setDate(at.getDate() + 1);
    }
    push(start, end, at, true);
  }
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

// ---------------------------------------------------------------------------
// Segmentation
// ---------------------------------------------------------------------------

/** Overlap priority: URLs first, then email, tracking, phone,
 * address, date/time. A later match overlapping an accepted span
 * is dropped — so a phone number inside an address's ZIP never
 * splits the address, and a date inside a URL never splits it. */
const KIND_PRIORITY: Record<SmartActionKind, number> = {
  url: 0,
  email: 1,
  tracking: 2,
  phone: 3,
  address: 4,
  datetime: 5,
};

/** Every detected span in `text`, overlap-resolved by priority. */
export function detectSmartSpans(text: string, now = new Date()): SmartSpan[] {
  if (text.length === 0 || text.length > SMART_ACTIONS_INPUT_CAP) return [];
  const candidates: SmartSpan[] = [];
  const urlSpans = findUrlSpans(text) ?? [];
  for (const span of urlSpans) {
    candidates.push({
      kind: "url",
      start: span.start,
      end: span.end,
      text: text.slice(span.start, span.end),
      url: span.url,
    });
  }
  candidates.push(...detectEmails(text));
  candidates.push(...detectTrackingNumbers(text));
  candidates.push(...detectPhoneNumbers(text));
  candidates.push(...detectAddresses(text));
  candidates.push(...detectDateTimes(text, now));
  candidates.sort(
    (a, b) =>
      KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] || a.start - b.start,
  );
  const accepted: SmartSpan[] = [];
  for (const span of candidates) {
    if (accepted.some((s) => span.start < s.end && span.end > s.start)) {
      continue;
    }
    accepted.push(span);
  }
  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

/**
 * `text` split into plain-text runs and tappable action spans, for
 * the bubble renderer. A body over the input cap (or with no
 * detections) comes back as a single text segment.
 */
export function segmentBubbleText(text: string, now = new Date()): BubbleSegment[] {
  const spans = detectSmartSpans(text, now);
  if (spans.length === 0) return [{ kind: "text", text }];
  const segments: BubbleSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, span.start) });
    }
    segments.push({ kind: span.kind, text: span.text, span });
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ kind: "text", text: text.slice(cursor) });
  }
  return segments;
}

// ---------------------------------------------------------------------------
// Maps providers (Settings → "Maps app")
// ---------------------------------------------------------------------------

/**
 * Where an address opens. Desktop has no maps app to hand off to,
 * so every provider is a web target — except System default, which
 * tries the OS handler for a `geo:` URI first (macOS opens Apple
 * Maps, GNOME Maps takes it on Linux) and falls back to
 * OpenStreetMap directions on the web when nothing handles it (see
 * `openMapsDirections` in `mapPreview.ts`).
 */
export type MapsProvider = "system" | "google" | "apple" | "osm";

export const MAPS_PROVIDER_OPTIONS: {
  value: MapsProvider;
  label: string;
  subtitle: string;
}[] = [
  {
    value: "system",
    label: "System default",
    subtitle: "Your computer's maps app, or OpenStreetMap on the web when none handles the address.",
  },
  {
    value: "google",
    label: "Google Maps",
    subtitle: "google.com/maps in your browser.",
  },
  {
    value: "apple",
    label: "Apple Maps",
    subtitle: "maps.apple.com in your browser.",
  },
  {
    value: "osm",
    label: "OpenStreetMap",
    subtitle: "openstreetmap.org in your browser.",
  },
];

export const DEFAULT_MAPS_PROVIDER: MapsProvider = "system";

/** Parse a stored maps-provider value, defaulting on anything unknown. */
export function parseMapsProvider(value: unknown): MapsProvider {
  return value === "google" ||
    value === "apple" ||
    value === "osm" ||
    value === "system"
    ? value
    : DEFAULT_MAPS_PROVIDER;
}

/** A US state + ZIP tail ("PA 17535", "CA 90210-1234"). */
const STATE_ZIP_REGEX = /^[A-Za-z]{2}\s+\d{5}(-\d{4})?$/;

/**
 * A locality glued to a state + ZIP in one comma component
 * ("Kinzers PA 17535" — no comma before the state).
 */
const CITY_STATE_ZIP_REGEX =
  /^(.+?)\s+([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/;
/**
 * A street suffix followed by trailing words ("5466 Elam Rd
 * Kinzers") — the city glued to the street with no comma between
 * them. The suffix list is the detector's (`STREET_SUFFIXES`).
 */
const STREET_SUFFIX_TAIL_REGEX = new RegExp(
  `^(.*\\b(?:${STREET_SUFFIXES})\\b\\.?)(?:\\s+)(.+)$`,
  "i",
);

/**
 * Round 56 — the structural OSM locality strip, the same rule as
 * the phone's `stripLocalityForOsm` in `SmartActionIntents`: US
 * addresses are "street, locality, ST ZIP", and the locality
 * component breaks the OSM directions load (Kinzers is a hamlet,
 * so it never geocodes as a city — and there is no geocode on this
 * path at all), so when the address has >=3 comma components and
 * the last looks like a state + ZIP, the second-to-last component
 * is dropped. Shorter addresses, non-US tails, and city-only
 * addresses come back unchanged.
 *
 * Round 60 — the strip assumed the canonical comma shape, but the
 * detector's tail commas are optional (`ADDRESS_TAIL_REGEX`), so a
 * detected span can carry the city with no comma before it ("5466
 * Elam Rd Kinzers, PA 17535") or no comma before the state ("5466
 * Elam Rd, Kinzers PA 17535") — and the round-56 strip returned
 * both unchanged, city and all, so the OSM page still didn't load.
 * Both comma-less shapes strip now: a locality glued to the state
 * + ZIP loses its city words, and a city glued to the street loses
 * everything after the street suffix. Known edge: a directional
 * after the suffix ("123 Main St North") reads as the locality and
 * is dropped too — OSM-only, and street + ZIP still geocodes.
 */
export function stripLocalityForOsm(address: string): string {
  const parts = address
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) return address;
  const last = parts[parts.length - 1];
  // The last component IS the state + ZIP ("..., PA 17535").
  if (STATE_ZIP_REGEX.test(last)) {
    if (parts.length < 2) return address;
    if (parts.length === 2) {
      // "Kinzers, PA 17535" is only the locality — unchanged. A
      // street with the city glued on ("5466 Elam Rd Kinzers, PA
      // 17535") keeps just the street.
      const street = STREET_SUFFIX_TAIL_REGEX.exec(parts[0]);
      return street !== null ? `${street[1]}, ${last}` : address;
    }
    const before = parts[parts.length - 2];
    const street = STREET_SUFFIX_TAIL_REGEX.exec(before);
    if (street !== null) {
      // The second-to-last component is street + city ("Apt 4,
      // 5466 Elam Rd Kinzers, PA 17535"): keep the street, drop
      // the city — dropping the whole component would lose the
      // street too.
      return [...parts.slice(0, -2), street[1], last].join(", ");
    }
    return [...parts.slice(0, -2), last].join(", ");
  }
  // The last component carries the locality with the state + ZIP
  // ("..., Kinzers PA 17535" — no comma before the state).
  const glued = CITY_STATE_ZIP_REGEX.exec(last);
  if (glued !== null) {
    if (parts.length < 2) return address;
    return [...parts.slice(0, -1), `${glued[2]} ${glued[3]}`].join(", ");
  }
  return address;
}

/** The directions URL for `address`, for `provider` — the "Get
 * directions" pill's target (round 56: the inline map preview is
 * gone, the pill is the only map action). Google uses the keyless
 * Maps URLs directions form (`dir/?api=1&destination=`), Apple the
 * `daddr` destination parameter (no `saddr`, so the route starts from
 * the user's location), OpenStreetMap the `?to=` destination form; the
 * `geo:` URI has no directions mode, so System default is the
 * address search (the opener falls back to OSM directions on the
 * web when nothing handles `geo:`). OpenStreetMap drops the locality
 * component ([stripLocalityForOsm]) because the city name breaks the
 * map load on the OSM page; the other providers take the full
 * address. */
export function directionsUrl(provider: MapsProvider, address: string): string {
  const queryAddress = provider === "osm" ? stripLocalityForOsm(address) : address;
  const query = encodeURIComponent(queryAddress);
  switch (provider) {
    case "google":
      return `https://www.google.com/maps/dir/?api=1&destination=${query}`;
    case "apple":
      return `https://maps.apple.com/?daddr=${query}`;
    case "osm":
      return `https://www.openstreetmap.org/directions?to=${query}`;
    case "system":
      return `geo:0,0?q=${query}`;
  }
}

// ---------------------------------------------------------------------------
// Carrier tracking pages
// ---------------------------------------------------------------------------

/** The carrier's tracking page for `number`. Relay never queries
 * carriers itself — the page opens in the browser, user-initiated.
 * UPS needs the full deep-link form (round 56, Kristin's device
 * test on 1Z7A377E0392030514): the bare `track?tracknum=` URL
 * redirects to a broken page; the license-agreement + `loc` +
 * `requester=ST/trackdetails` form lands on the details page. */
export function trackingUrl(carrier: TrackingCarrier, number: string): string {
  const encoded = encodeURIComponent(number);
  switch (carrier) {
    case "ups":
      return `https://www.ups.com/track?tracknum=${encoded}&accept_UPS_license_agreement=yes&loc=en_US&requester=ST/trackdetails`;
    case "usps":
      return `https://tools.usps.com/go/TrackConfirmAction_input?qtc_tLabels1=${encoded}`;
    case "fedex":
      return `https://www.fedex.com/apps/fedextrack/?tracknumbers=${encoded}`;
  }
}

/** The carrier's display name for pill labels ("Track UPS package"). */
export function carrierDisplayName(carrier: TrackingCarrier): string {
  switch (carrier) {
    case "ups":
      return "UPS";
    case "usps":
      return "USPS";
    case "fedex":
      return "FedEx";
  }
}
