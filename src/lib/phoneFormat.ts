/**
 * Display-only formatting of a phone number — a direct port of the
 * phone's `String.formatPhoneNumberForDisplay()` (core StringExt),
 * so the desktop formats numbers exactly the way the phone does:
 * `5551234567` -> `(555) 123-4567`, `15551234567` ->
 * `1 (555) 123-4567`, `+15551234567` -> `+1 (555) 123-4567`.
 *
 * NANP ONLY: only numbers that plausibly ARE North-American are
 * formatted — a 10-digit number must start with 2-9 (an area code
 * never starts with 0 or 1), so a French number like `0617332729`
 * or any other non-NANP number is left untouched, as are partial
 * numbers, names, and other international numbers. Display-only:
 * matching and normalization elsewhere stay digits-only.
 */
export function formatPhoneNumberForDisplay(value: string): string {
  const trimmed = value.trim();
  const digits = trimmed.replace(/\D/g, "");
  // Area code = the first 3 digits of the 10-digit national number.
  const areaStartsValid =
    digits.length === 10 && digits[0] >= "2" && digits[0] <= "9";
  const withCountryCode =
    digits.length === 11 &&
    digits.startsWith("1") &&
    digits[1] >= "2" &&
    digits[1] <= "9";
  // US number with the +1 country code: "+1" + 10 digits.
  if (trimmed.startsWith("+1") && withCountryCode) {
    return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  // Any other international number: leave untouched.
  if (trimmed.startsWith("+")) return trimmed;
  if (areaStartsValid) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  if (withCountryCode) {
    return `1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  return trimmed;
}

/**
 * Whether a string IS a phone number rather than a name: after
 * stripping the usual separators (spaces, parens, dots, dashes) and
 * one leading `+`, nothing is left but digits. The avatar guard: a
 * contact whose display name is just their number would otherwise
 * render digit initials ("+6") — the person glyph reads better.
 * A name with any letter in it ("Apt 4") is not number-like.
 */
export function isNumberLike(value: string): boolean {
  const normalized = value.replace(/[\s().-]/g, "");
  const withoutPlus = normalized.startsWith("+")
    ? normalized.slice(1)
    : normalized;
  return withoutPlus.length > 0 && /^\d+$/.test(withoutPlus);
}
