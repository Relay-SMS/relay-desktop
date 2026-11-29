/**
 * Conversation categories — a TypeScript port of the mobile app's
 * MessageClassifier + OtpCodeDetector (domain/categories,
 * domain/otp), English keyword lists. Same priority, first match wins:
 *
 * 1. OTP — a login code in the latest message.
 * 2. Transactions — bank / payment / delivery / appointment content.
 * 3. Promotional — marketing, deals, or (from a stranger) political
 *    content and cold sales pitches; short-code, toll-free, or
 *    alphanumeric senders.
 * 4. Personal — a contact, a group, or a regular phone number.
 * 5. Other — nothing else matched.
 *
 * Matching is word-boundary aware: the body is folded (lowercase,
 * accents stripped) and every non-letter/digit becomes a single space.
 * The mobile lists also cover FR/DE/ES/IT — only the English lists are
 * ported here, except the round-35 political additions, which carry
 * their FR/ES/IT/DE words (unambiguous single words); the other
 * locales are a follow-up when real (non-mock) messages arrive with
 * phone sync.
 *
 * Round 35 adds the spam-protection rules (the real-estate pitch
 * family, the survey pair, political words, cold-pitch wording, and
 * pitch-follow-up signals) and the sticky category: once a stranger's
 * conversation is Promotional it stays Promotional until the user
 * replies — the value is computed from the FULL message body at
 * receive time and stored on the conversation row, so a plain
 * follow-up cannot re-file it as Personal (see
 * `updateStickyCategory`, `computeStickyCategory`).
 */
import type { Conversation } from "./types";

export type MessageCategory =
  | "personal"
  | "otp"
  | "promotional"
  | "transactions"
  | "other";

export const CATEGORY_ORDER: MessageCategory[] = [
  "personal",
  "otp",
  "promotional",
  "transactions",
  "other",
];

export const CATEGORY_LABELS: Record<MessageCategory, string> = {
  personal: "Personal",
  otp: "OTP",
  // The desktop mockups say "Promotions"; the mobile app says
  // "Promotional". Desktop follows its own mockup here.
  promotional: "Promotions",
  transactions: "Transactions",
  other: "Other",
};

const SHORT_CODE_MAX_DIGITS = 6;
const REGULAR_NUMBER_MIN_DIGITS = 7;
const MIN_LIST_PITCH_SERVICES = 2;

/**
 * Round 57 — the NANP toll-free area codes. A 10-digit number
 * (with or without the leading 1) in one of these is a business /
 * campaign line, not a person — see `isShortCodeOrTollFree`.
 * Same set as the mobile classifier's TOLL_FREE_AREA_CODES.
 */
const TOLL_FREE_AREA_CODES = new Set([
  "800", "833", "844", "855", "866", "877", "888",
]);

/** Bank / payment / delivery / appointment content (EN). */
const TRANSACTION_KEYWORDS = [
  "your order", "order shipped", "order delivered", "order confirmed",
  "order cancelled", "your package", "your parcel", "out for delivery",
  "delivery scheduled", "delivery attempted", "your delivery",
  "delivery update", "tracking number", "shipment", "shipped",
  "package delivered", "parcel delivered", "your shipment",
  "payment received", "payment confirmed", "payment successful",
  "payment due", "your payment", "payment failed", "card charged",
  "charged to your card", "you ll be charged", "will be charged",
  "charged on", "tap to pay", "transaction alert", "your transaction",
  "account balance", "your account", "your balance", "low balance",
  "statement ready", "direct debit", "withdrawal", "deposit received",
  "your receipt", "receipt for", "invoice", "your invoice",
  "amount due", "refund issued", "your refund",
  "your appointment", "appointment reminder", "appointment confirmed",
  "appointment scheduled", "appointment cancelled", "your booking",
  "booking confirmation", "booking confirmed", "your reservation",
  "reservation confirmed", "reservation cancelled", "boarding pass",
  "your flight",
];

/** Marketing, deals and political content (EN). */
const PROMOTIONAL_KEYWORDS = [
  "unsubscribe", "opt out", "reply stop", "to opt out", "stop2end",
  // Round 57 — the one-word footer ("stoptoend", the reported
  // "StopToEnd"): folding keeps it one word, so the spaced keyword
  // never matches it. Same as the mobile classifier.
  "stop to end", "stoptoend", "limited time",
  "special offer", "exclusive offer", "limited offer", "offer ends",
  "offer expires", "discount code", "promo code", "percent off",
  "sale ends", "flash sale", "clearance sale", "big sale",
  "black friday", "free shipping", "free trial", "free gift",
  "free dvd", "buy one get one", "deal of the day", "coupon", "voucher",
  "sweepstakes", "you have won", "claim your", "claim your prize",
  "congratulations you have won",
];

/** Political phrases (EN) — only count from a stranger. */
const POLITICAL_KEYWORDS = [
  // EN
  "election", "ballot", "vote for",
  "vote now", "your vote", "voting day", "candidate", "campaign",
  "donate", "donation",
  // Round 35 — EN additions for the political spam family. "elect"
  // must not match "election": word-boundary matching guarantees
  // that (" election " does not contain " elect ").
  "voter", "voters", "governor", "polling place", "elect",
  // Round 35 — locale additions, only where unambiguous.
  // FR
  "electeur", "gouverneur", "bureau de vote", "elire",
  // ES
  "votante", "gobernador", "lugar de votacion",
  // IT
  "elettore", "governatore", "seggio elettorale", "eleggere",
  // DE — "Wähler" only means voter, so it is safe to add.
  "wahler",
  // DELIBERATELY SKIPPED (round 35): DE "wählen" (also "to choose" /
  // "to dial") and ES "elegir" (also "to choose") — both are everyday
  // personal language, so they stay out.
];

/**
 * Round 35 — the real-estate pitch family (stranger-gated): "Have
 * you ever considered selling …?", "cash offer" + a real-estate noun,
 * "available to own", "interested in buying your home/house/
 * property", and the "sell/selling" + real-estate-noun pair. "bike"
 * is not a real-estate noun, so "are you selling your bike?" stays
 * Personal. "considered selling" also covers "ever considered
 * selling" (substring of the padded body).
 */
const REAL_ESTATE_NOUNS = ["home", "house", "property", "condo", "land"];
// "seiling" is the sample's spelling ("seIling" — a capital I for the
// first L, a filter-evasion misspelling): it lowercases to "seiling",
// NOT "selling", so the pair rule needs the variant too.
const REAL_ESTATE_SELL_WORDS = ["selling", "sell", "seiling"];
const REAL_ESTATE_PITCH_PHRASES = [
  "considered selling",
  // The observed spam spelling — see the note above.
  "considered seiling",
  "available to own",
  "interested in buying your home",
  "interested in buying your house",
  "interested in buying your property",
];

/**
 * Round 35 — survey spam (stranger-gated pair): "survey" together
 * with an incentive marker. Bare "survey" is deliberately NOT a
 * signal — "can you take my survey for class?" from a stranger is a
 * real person asking, and stays Personal. ("$5" cannot be a keyword:
 * "$" folds to a space, so "$5" becomes " 5 ".)
 */
const SURVEY_INCENTIVE_MARKERS = [
  "we ll send you",
  "send you",
  "reward",
  "gift card",
  "get paid",
  "earn",
];

/**
 * Round 35 — pitch-follow-up signals (stranger-gated, standalone):
 * the follow-up to a pitch often carries no service nouns, so the
 * cold-pitch list rule cannot catch it ("Touching base again …
 * Do you have a moment this week?"). Bare "following up" is
 * deliberately NOT here — "just following up on the homework" is
 * everyday personal language; only "following up again" counts.
 */
const PITCH_FOLLOWUP_SIGNALS = [
  "touching base",
  "do you have a moment",
  "following up again",
];

/**
 * Spam follow-up — the street-address detector for the real-estate
 * address pairs (see `isRealEstatePitch`): a house number, one to
 * three street-name words, and a street suffix, on the folded body
 * ("3220 upper valley rd"). It never fires alone — only paired with
 * "getting rid of" or "your place" — so a loose match ("5 guys in
 * st louis" reads as an address) cannot misfile a message on its
 * own. Same pattern as the Android classifier's STREET_ADDRESS_REGEX.
 */
const STREET_ADDRESS_REGEX =
  / \d{1,6}( [a-z]+){1,3} (rd|road|st|street|ave|avenue|dr|drive|ln|lane|blvd|boulevard|ct|court|way|ter|terrace|pl|place|hwy|highway|cir|circle) /;

/**
 * Spam follow-up — opt-out footer variants the first spam round did
 * not cover: "Stop to stop" and "Text STOP to quit". Unlike "stop
 * to end" (ungated), these are stranger-gated — "I had to stop to
 * stop the bleeding" is a real sentence, so a contact saying it
 * stays Personal.
 */
const OPT_OUT_FOOTER_PHRASES = ["stop to stop", "stop to quit"];

/**
 * Spam follow-up — the subscription-expiry scam family ("Dear
 * Customer, Your Roku TV subscription will expire… call us").
 * Stranger-gated: "my subscription will expire next week" is
 * ordinary personal language from a friend, so a contact saying it
 * stays Personal; from a stranger's number it is the scam template.
 * "dear customer" is the generic-greeting marker — a real person
 * never opens a personal text with it.
 */
const SCAM_PHRASES = ["dear customer", "subscription will expire"];

/**
 * Spam follow-up — the "stop=end" opt-out footer ("Stop=End",
 * "stop = end"), matched on the RAW body: folding turns "=" into a
 * space, so the folded "stop end" would also match "Stop. End of
 * story." The equals sign is what makes this a footer, not a
 * sentence.
 */
const STOP_END_FOOTER_REGEX = /stop\s*=\s*end/i;

/** Cold-pitch offer markers and home-service nouns (EN). */
const COLD_PITCH_OFFER_MARKERS = [
  "no cost",
  "free",
  "complimentary",
  "offering",
  "reaching out",
  // Round 35 — "We're providing affordable tree care …".
  "providing",
];
const COLD_PITCH_SERVICE_NOUNS = [
  "roof", "roofing", "solar", "inspection", "inspections",
  "estimate", "estimates", "quote", "quotes", "consultation",
  "hvac", "duct", "ducts", "gutter", "gutters", "siding",
  "plumbing", "remodel", "remodeling", "driveway", "paving",
  "window", "windows",
  "tree", "trimming", "removal", "arborist", "vent", "vents",
  "cleaning", "investor", "investors",
];
const COLD_PITCH_CLOSERS = [
  "interested",
  // Round 35 — "Would you like pricing for trimming or removal?".
  "would you like",
];

/** Business self-introduction: "it's Maria with Roofing Pros". */
const BUSINESS_INTRO_REGEX =
  / (?:it s|this is|i m) [a-z]+ with (?!the |my |a |an |our |your |his |her |me |us |them |him )[a-z]+ /;

/** OTP code words (EN phrases + bare-code patterns). */
const OTP_KEYWORD_REGEX =
  /(?<!postal )(?<!zip )\b(?:verification code|confirmation code|login code|sign-in code|signin code|security code|one-time code|one time code|authentication code|auth code|access code|your code|otp|passcode|code\s+(?:is|est|lautet|ist|es|è)|code\s*[:=])(?!\s+postal)\b/i;

/** A plain code run: 4–8 digits, not glued to a digit or letter. */
const PLAIN_CODE_REGEX = /(?<![\d\p{L}])(\d{4,8})(?!\d)/u;
/** A split 6-digit code: exactly two groups of three ("123 456"). */
const GROUPED_CODE_REGEX = /(?<![\d\p{L}])(\d{3})[ -](\d{3})(?!\d)/u;
/** A code with a single-letter prefix ("G-123456"), whole message only. */
const LETTER_DASH_CODE_REGEX = /^[A-Za-z]-(\d{4,8})$/;
const DIGIT_RUN_REGEX = /\d+/g;

/**
 * OTP detection, mirroring OtpCodeDetector's two tiers: an explicit code
 * word next to the digits (4–8), or a standalone code (the whole message
 * is the code, or a single 6–8 digit run in an otherwise number-free
 * message). Returns the code digits, or null.
 */
export function detectOtpCode(body: string): string | null {
  const trimmed = body.trim();
  if (trimmed.length === 0 || trimmed.length > 2000) return null;

  // Tier 1 — a code word sits next to the digits, in either order.
  const keywordMatch = OTP_KEYWORD_REGEX.exec(body);
  if (keywordMatch) {
    const at = keywordMatch.index;
    const end = at + keywordMatch[0].length;
    const plain = PLAIN_CODE_REGEX.exec(body);
    if (plain) {
      const dist = plain.index < at ? at - (plain.index + plain[0].length) : plain.index - end;
      if (dist >= 0 && dist <= 40) return plain[1];
    }
    const grouped = GROUPED_CODE_REGEX.exec(body);
    if (grouped) {
      const dist = grouped.index < at ? at - (grouped.index + grouped[0].length) : grouped.index - end;
      if (dist >= 0 && dist <= 40) return grouped[1] + grouped[2];
    }
  }

  // Tier 2 — standalone: the whole message is just the code.
  const wholePlain = /^(\d{4,8})$/.exec(trimmed);
  if (wholePlain) return wholePlain[1];
  const wholeGrouped = /^(\d{3})[ -](\d{3})$/.exec(trimmed);
  if (wholeGrouped) return wholeGrouped[1] + wholeGrouped[2];
  const letterDash = LETTER_DASH_CODE_REGEX.exec(trimmed);
  if (letterDash) return letterDash[1];

  // Tier 2 — a single 6–8 digit run in an otherwise number-free message.
  const runs = trimmed.match(DIGIT_RUN_REGEX) ?? [];
  if (runs.length === 1 && runs[0].length >= 6 && runs[0].length <= 8) {
    return runs[0];
  }
  return null;
}

/**
 * Folds the body for matching: lowercase + accents stripped, every
 * non-letter/digit collapsed to a single space, padded with one space on
 * each side so a keyword check is word-boundary aware.
 */
function normalizeForMatching(body: string): string {
  const folded = body
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
  let out = " ";
  let lastWasSpace = true;
  for (const char of folded) {
    if (/[\p{L}\p{N}]/u.test(char)) {
      out += char;
      lastWasSpace = false;
    } else if (!lastWasSpace) {
      out += " ";
      lastWasSpace = true;
    }
  }
  if (!lastWasSpace) out += " ";
  return out;
}

function containsAny(paddedBody: string, keywords: string[]): boolean {
  return keywords.some((keyword) => paddedBody.includes(` ${keyword} `));
}

function distinctServiceCount(paddedBody: string): number {
  return COLD_PITCH_SERVICE_NOUNS.filter((noun) =>
    paddedBody.includes(` ${noun} `),
  ).length;
}

function isColdSalesPitch(paddedBody: string): boolean {
  const hasOffer = containsAny(paddedBody, COLD_PITCH_OFFER_MARKERS);
  const hasService = containsAny(paddedBody, COLD_PITCH_SERVICE_NOUNS);
  if (hasOffer && hasService) return true;
  if (BUSINESS_INTRO_REGEX.test(paddedBody) && (hasOffer || hasService)) return true;
  return (
    containsAny(paddedBody, COLD_PITCH_CLOSERS) &&
    distinctServiceCount(paddedBody) >= MIN_LIST_PITCH_SERVICES
  );
}

function isPoliticalVote(paddedBody: string): boolean {
  const voteWords = ["vote", "voted", "voting", "votes"];
  const partyWords = ["republican", "republicans", "democrat", "democrats"];
  return containsAny(paddedBody, voteWords) && containsAny(paddedBody, partyWords);
}

/** Round 35 — the real-estate pitch family (see the lists above).
 * Spam follow-up — the address pairs: the pitch names the property
 * by its street address instead of a noun ("getting rid of 3220
 * Upper Valley Rd", "curious about your place at 3220 Upper Valley
 * Rd"). Either phrase alone is ordinary language ("getting rid of
 * my old couch", "come to your place"), so only the pair with a
 * street address counts. */
function isRealEstatePitch(paddedBody: string): boolean {
  if (containsAny(paddedBody, REAL_ESTATE_PITCH_PHRASES)) return true;
  if (
    containsAny(paddedBody, REAL_ESTATE_SELL_WORDS) &&
    containsAny(paddedBody, REAL_ESTATE_NOUNS)
  ) {
    return true;
  }
  // "cash offer" counts only with a real-estate noun — a bare cash
  // offer ("I'll give you a cash offer for the bike") is not a pitch.
  if (
    paddedBody.includes(" cash offer ") &&
    containsAny(paddedBody, REAL_ESTATE_NOUNS)
  ) {
    return true;
  }
  return (
    STREET_ADDRESS_REGEX.test(paddedBody) &&
    (paddedBody.includes(" getting rid of ") ||
      paddedBody.includes(" your place "))
  );
}

/** Round 35 — survey spam: "survey" + an incentive marker. */
function isSurveySpam(paddedBody: string): boolean {
  return (
    paddedBody.includes(" survey ") &&
    containsAny(paddedBody, SURVEY_INCENTIVE_MARKERS)
  );
}

/** Round 35 — a pitch follow-up with no service nouns. */
function isPitchFollowup(paddedBody: string): boolean {
  return containsAny(paddedBody, PITCH_FOLLOWUP_SIGNALS);
}

/** Spam follow-up — an opt-out footer variant. */
function isOptOutFooter(paddedBody: string): boolean {
  return containsAny(paddedBody, OPT_OUT_FOOTER_PHRASES);
}

/** Spam follow-up — a subscription-scam marker. */
function isScamPhrase(paddedBody: string): boolean {
  return containsAny(paddedBody, SCAM_PHRASES);
}

/** Spam follow-up — the "stop=end" footer on the raw body. */
function hasStopEndFooter(rawBody: string | null): boolean {
  return rawBody !== null && STOP_END_FOOTER_REGEX.test(rawBody);
}

function isStrangerOnlyPromo(
  paddedBody: string,
  rawBody: string | null,
  isContact: boolean,
  isGroup: boolean,
): boolean {
  if (isContact || isGroup) return false;
  return (
    containsAny(paddedBody, POLITICAL_KEYWORDS) ||
    isPoliticalVote(paddedBody) ||
    isColdSalesPitch(paddedBody) ||
    isRealEstatePitch(paddedBody) ||
    isSurveySpam(paddedBody) ||
    isPitchFollowup(paddedBody) ||
    isOptOutFooter(paddedBody) ||
    isScamPhrase(paddedBody) ||
    hasStopEndFooter(rawBody)
  );
}

/** The sender's digits when the sender is purely numeric, else null. */
function numericDigits(sender: string | null | undefined): string | null {
  if (!sender) return null;
  const normalized = sender.replace(/[\s().-]/g, "");
  const withoutPlus = normalized.startsWith("+") ? normalized.slice(1) : normalized;
  if (withoutPlus.length === 0 || !/^\d+$/.test(withoutPlus)) return null;
  return withoutPlus;
}

/**
 * Round 57 — a sender that is not a real person: a short code
 * (≤ SHORT_CODE_MAX_DIGITS digits) or a 10-digit NANP toll-free
 * number (area code 800/833/844/855/866/877/888, with or without
 * the leading 1). A toll-free line is a business / campaign line —
 * the reported Medicare-advantage sample ("Washington is
 * threatening Medicare Advantage… StopToEnd", +1 (833) 330-2134)
 * files Promotional on the sender alone, ungated like a short
 * code: a saved toll-free business line is still not a person.
 * The area code is only read on 10- and 11-digit NANP shapes — a
 * shorter number has no area code, and a longer one is not NANP.
 * Same as the mobile classifier's `isShortCodeOrTollFree`.
 */
function isShortCodeOrTollFree(digits: string | null): boolean {
  if (digits === null) return false;
  if (digits.length <= SHORT_CODE_MAX_DIGITS) return true;
  let areaCode: string | null = null;
  if (digits.length === 10) {
    areaCode = digits.substring(0, 3);
  } else if (digits.length === 11 && digits.startsWith("1")) {
    areaCode = digits.substring(1, 4);
  } else {
    return false;
  }
  return TOLL_FREE_AREA_CODES.has(areaCode);
}

function isRegularNumber(digits: string | null): boolean {
  return digits !== null && digits.length >= REGULAR_NUMBER_MIN_DIGITS;
}

function isAlphanumericSender(sender: string | null | undefined): boolean {
  return sender !== null && sender !== undefined && /[A-Za-z]/.test(sender);
}

/**
 * Classifies one message. `sender` is the sender's address (null for a
 * group message or an unknown sender); `isContact` is true when the
 * sender is in contacts; `isGroup` is true for a group conversation.
 */
export function classifyMessage(
  body: string | null,
  sender: string | null | undefined,
  isContact: boolean,
  isGroup: boolean,
): MessageCategory {
  const paddedBody = !body || body.trim().length === 0 ? " " : normalizeForMatching(body);
  const isOtp = body !== null && body.trim().length > 0 && detectOtpCode(body) !== null;
  const digits = numericDigits(sender);
  if (isOtp) return "otp";
  if (containsAny(paddedBody, TRANSACTION_KEYWORDS)) return "transactions";
  if (
    containsAny(paddedBody, PROMOTIONAL_KEYWORDS) ||
    isStrangerOnlyPromo(paddedBody, body, isContact, isGroup) ||
    isShortCodeOrTollFree(digits) ||
    isAlphanumericSender(sender)
  ) {
    return "promotional";
  }
  if (isContact || isGroup || isRegularNumber(digits)) return "personal";
  return "other";
}

/**
 * Round 35 — the sticky category. Once a stranger's conversation is
 * Promotional it STAYS Promotional until the user replies: the value
 * is computed from the FULL message body at receive time (the tab
 * list only sees the 240-char preview, which cuts off opt-out
 * footers) and stored on the conversation row, so a plain follow-up
 * cannot re-file it as Personal. Contacts and groups never store a
 * value — live classification handles them.
 */

/**
 * Parses a stored sticky value back to a category: anything that is
 * not one of the five category names (a stray value, a pre-migration
 * row) is null, never a crash.
 */
export function parseStickyCategory(
  value: string | null | undefined,
): MessageCategory | null {
  return value === "personal" ||
    value === "otp" ||
    value === "promotional" ||
    value === "transactions" ||
    value === "other"
    ? value
    : null;
}

/**
 * The receive-time update for one incoming message: `fresh` is the
 * full-body classification of the new message, `stored` the current
 * stored value. OTP / Transactions always win (they overwrite);
 * Promotional sticks — a later Personal / Other message keeps a
 * stored Promotional, which is the sticky rule itself; otherwise the
 * fresh value is stored. An outgoing message clears the stored value
 * outright (the caller handles that — it is not a classification).
 */
export function updateStickyCategory(
  stored: MessageCategory | null,
  fresh: MessageCategory,
): MessageCategory {
  if (fresh === "otp" || fresh === "transactions") return fresh;
  if (fresh === "promotional") return "promotional";
  return stored === "promotional" ? "promotional" : fresh;
}

/** The message fields the sticky backfill reads. */
export interface StickyBackfillMessage {
  body: string;
  isOutgoing: boolean;
}

/**
 * Computes the sticky category from a conversation's cached messages
 * (oldest first): only the incoming messages since the last outgoing
 * one count, capped at the last 10 incoming — each is classified on
 * its full body and folded through the receive-time rule, so the
 * result is what live receive-time updates would have produced for
 * those messages. Returns null for contacts / groups (never sticky)
 * and when no incoming message counts. A promo more than 10 incoming
 * messages back falls out of the window — the cap is the design's
 * bound; the next promo message from the sender re-sticks it at
 * receive time.
 */
export function computeStickyCategory(
  messages: StickyBackfillMessage[],
  sender: string | null | undefined,
  isContact: boolean,
  isGroup: boolean,
): MessageCategory | null {
  if (isContact || isGroup) return null;
  // Walk newest-first to find the window: incoming since the last
  // outgoing message, capped at the last 10 incoming.
  const windowBodies: string[] = [];
  for (
    let i = messages.length - 1;
    i >= 0 && windowBodies.length < 10;
    i--
  ) {
    const message = messages[i];
    if (message.isOutgoing) break;
    windowBodies.push(message.body);
  }
  // Fold oldest-first through the receive-time rule.
  let stored: MessageCategory | null = null;
  for (let i = windowBodies.length - 1; i >= 0; i--) {
    stored = updateStickyCategory(
      stored,
      classifyMessage(windowBodies[i], sender, false, false),
    );
  }
  return stored;
}

/**
 * Classifies a conversation by its latest message. Groups pass a null
 * sender, so a group is Personal unless an earlier rule matched its
 * latest message. A conversation with no explicit `isContact` counts as
 * a stranger: the desktop has no contact list yet (contact sync has not
 * landed), so an unknown sender cannot be assumed known — and the
 * stranger-only rules (cold sales pitches, political) are narrow enough
 * that a real friend's messages do not match them. Counting unknowns as
 * contacts instead silently disables those rules for every synced
 * conversation, so a cold pitch the phone files as Promotional would
 * land here as Personal.
 *
 * Round 35 — sticky: a stored value computed from the FULL body of
 * the latest incoming message wins for a stranger 1:1, evaluated
 * with CURRENT contact status — adding the sender to contacts later
 * un-sticks via this check. Contacts and groups never store a value,
 * so a stored value on one is stale and ignored.
 */
export function classifyConversation(conversation: Conversation): MessageCategory {
  if (
    conversation.stickyCategory !== null &&
    conversation.stickyCategory !== undefined &&
    !conversation.isGroup &&
    !(conversation.isContact ?? false)
  ) {
    return conversation.stickyCategory;
  }
  const sender = conversation.isGroup ? null : (conversation.phoneNumber ?? null);
  return classifyMessage(
    conversation.lastMessage,
    sender,
    conversation.isContact ?? false,
    conversation.isGroup,
  );
}

// ---------------------------------------------------------------------------
// Custom category sync (round 67 item 14)
// ---------------------------------------------------------------------------

/**
 * One user-created category from the phone, as the desktop renders
 * its tab. `id` is the hub's Room id as a decimal string (the wire
 * carries ids as strings, like conversation ids); `color` is the
 * wire `"#RRGGBB"`, or null when the category has none (the tab
 * renders in the theme colours); `sortOrder` is the dense position
 * in the user's order.
 */
export interface SyncedCustomCategory {
  id: string;
  name: string;
  color: string | null;
  sortOrder: number;
}

/**
 * The phone's full custom-category state (`custom_categories`
 * frame, sent on connect and on every change). `assignments` maps
 * a conversation id to its EFFECTIVE membership keys
 * (`"builtin:<name>"` / `"custom:<id>"`, the same keys as the
 * phone's `conversations.categoryOrder`) — the categories the
 * phone's list shows it in, as computed on the hub. A conversation
 * with no explicit assignment is absent: the caller falls back to
 * its own classifier for it.
 */
export interface CustomCategoriesSyncState {
  categories: SyncedCustomCategory[];
  assignments: Map<string, Set<string>>;
}

/** A category-membership key: `builtin:<name>` or `custom:<id>`. */
export function builtinCategoryKey(category: MessageCategory): string {
  return `builtin:${category}`;
}

/** The membership key for one custom category. */
export function customCategoryKey(id: string): string {
  return `custom:${id}`;
}

const COLOR_HEX = /^#[0-9A-Fa-f]{6}$/;

/**
 * Parse a `custom_categories` frame payload: the phone's full
 * custom-category state. The wire fields are `categories` (an
 * array of `{id, name, color?, sort_order}`, in the user's order)
 * and `assignments` (an array of `{conversation_id, categories}`
 * — only conversations WITH an explicit assignment). Unknown
 * builtin names are dropped, assignments naming a category the
 * frame does not define are dropped, duplicates collapse, and
 * the categories are sorted by `sort_order` (then id) so the
 * tabs render in the phone's order even if the frame lists them
 * out of order. Anything malformed yields an empty state — never
 * a throw (a bad frame must not kill the engine).
 */
export function parseCustomCategories(
  payload: Record<string, unknown>,
): CustomCategoriesSyncState {
  const categories: SyncedCustomCategory[] = [];
  const rawCategories = payload["categories"];
  if (Array.isArray(rawCategories)) {
    for (const raw of rawCategories) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      const id = entry["id"];
      const name = entry["name"];
      const sortOrder = entry["sort_order"];
      if (typeof id !== "string" || id === "") continue;
      if (typeof name !== "string" || name === "") continue;
      if (typeof sortOrder !== "number" || !Number.isFinite(sortOrder)) continue;
      const color = entry["color"];
      categories.push({
        id,
        name,
        color:
          typeof color === "string" && COLOR_HEX.test(color) ? color : null,
        sortOrder,
      });
    }
  }
  categories.sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const knownCustom = new Set(categories.map((c) => customCategoryKey(c.id)));
  const assignments = new Map<string, Set<string>>();
  const rawAssignments = payload["assignments"];
  if (Array.isArray(rawAssignments)) {
    for (const raw of rawAssignments) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      const conversationId = entry["conversation_id"];
      const keys = entry["categories"];
      if (typeof conversationId !== "string" || conversationId === "") continue;
      if (!Array.isArray(keys)) continue;
      const found = new Set<string>();
      for (const key of keys) {
        if (typeof key !== "string") continue;
        if (key.startsWith("builtin:")) {
          const name = key.slice("builtin:".length);
          if ((CATEGORY_ORDER as string[]).includes(name)) found.add(key);
        } else if (key.startsWith("custom:")) {
          if (knownCustom.has(key)) found.add(key);
        }
      }
      if (found.size > 0) assignments.set(conversationId, found);
    }
  }
  return { categories, assignments };
}

/**
 * One conversation's effective membership keys: the hub's
 * assignment when it has one, otherwise the single classifier
 * category (the phone's rule — a conversation with no explicit
 * assignment shows in its classifier tab). The returned set is a
 * fresh copy; mutating it never touches the synced state.
 */
export function resolveEffectiveCategoryKeys(
  conversationId: string,
  assignments: Map<string, Set<string>>,
  classified: MessageCategory,
): Set<string> {
  const assigned = assignments.get(conversationId);
  if (assigned !== undefined) return new Set(assigned);
  return new Set([builtinCategoryKey(classified)]);
}
