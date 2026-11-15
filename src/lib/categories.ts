/**
 * Conversation categories — a TypeScript port of the mobile app's
 * MessageClassifier + OtpCodeDetector (domain/categories,
 * domain/otp), English keyword lists. Same priority, first match wins:
 *
 * 1. OTP — a login code in the latest message.
 * 2. Transactions — bank / payment / delivery / appointment content.
 * 3. Promotional — marketing, deals, or (from a stranger) political
 *    content and cold sales pitches; short-code or alphanumeric senders.
 * 4. Personal — a contact, a group, or a regular phone number.
 * 5. Other — nothing else matched.
 *
 * Matching is word-boundary aware: the body is folded (lowercase,
 * accents stripped) and every non-letter/digit becomes a single space.
 * The mobile lists also cover FR/DE/ES/IT — only the English lists are
 * ported here; the other locales are a follow-up when real (non-mock)
 * messages arrive with phone sync.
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
  "stop to end", "limited time",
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
  "election", "ballot", "vote for",
  "vote now", "your vote", "voting day", "candidate", "campaign",
  "donate", "donation",
];

/** Cold-pitch offer markers and home-service nouns (EN). */
const COLD_PITCH_OFFER_MARKERS = [
  "no cost",
  "free",
  "complimentary",
  "offering",
  "reaching out",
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
const COLD_PITCH_CLOSERS = ["interested"];

/** Business self-introduction: "it's Maria with Roofing Pros". */
const BUSINESS_INTRO_REGEX =
  / (?:it s|this is) [a-z]+ with (?!the |my |a |an |our |your |his |her |me |us |them |him )[a-z]+ /;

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

function isStrangerOnlyPromo(
  paddedBody: string,
  isContact: boolean,
  isGroup: boolean,
): boolean {
  if (isContact || isGroup) return false;
  return (
    containsAny(paddedBody, POLITICAL_KEYWORDS) ||
    isPoliticalVote(paddedBody) ||
    isColdSalesPitch(paddedBody)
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

function isShortCode(digits: string | null): boolean {
  return digits !== null && digits.length <= SHORT_CODE_MAX_DIGITS;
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
    isStrangerOnlyPromo(paddedBody, isContact, isGroup) ||
    isShortCode(digits) ||
    isAlphanumericSender(sender)
  ) {
    return "promotional";
  }
  if (isContact || isGroup || isRegularNumber(digits)) return "personal";
  return "other";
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
 */
export function classifyConversation(conversation: Conversation): MessageCategory {
  const sender = conversation.isGroup ? null : (conversation.phoneNumber ?? null);
  return classifyMessage(
    conversation.lastMessage,
    sender,
    conversation.isContact ?? false,
    conversation.isGroup,
  );
}
