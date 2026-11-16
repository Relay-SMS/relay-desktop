/**
 * Contact search for the New message picker (pure — covered by
 * `tests/contactSearch.test.ts`): the phone's accent-insensitive name
 * search, digit matching on numbers, and the typed-number row for
 * messaging someone who isn't in the contacts.
 *
 * The name fold mirrors the group picker's (NewGroupDialog keeps its
 * own local copy of the fold — this module is the tested seam for
 * the new-message flow).
 */
import type { ContactRow } from "./contacts";
import { nanpSuffix, normalizePhone } from "./contacts";

/**
 * The phone's `foldForSearch`: NFD decompose, strip the combining
 * marks (accents), lowercase — so "maite" finds "Maïté".
 */
export function foldForSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * The contacts matching `query`: case- and accent-insensitive on the
 * name, digit-substring on the number (typing "555" finds every
 * number containing 555). An empty query returns every contact.
 */
export function filterContacts(
  contacts: ContactRow[],
  query: string,
): ContactRow[] {
  const q = query.trim();
  if (q === "") return [...contacts];
  const needle = foldForSearch(q);
  const digits = q.replace(/\D/g, "");
  return contacts.filter(
    (contact) =>
      foldForSearch(contact.displayName).includes(needle) ||
      (digits !== "" &&
        contact.number.replace(/\D/g, "").includes(digits)),
  );
}

/** Characters a typed phone number may contain (no letters). */
const PHONE_CHARS = /^[+*#\d\s().-]+$/;

/** A typed number needs at least 7 digits to be offered as a target
 * (a 7-digit local number is the shortest callable number — shorter
 * digit strings stay a search, not a "message this number" row). */
const MIN_DIRECT_DIGITS = 7;

/**
 * The number to message directly for `query`, or null: the query is
 * a phone number (digits plus phone punctuation, 7+ digits),
 * normalized the phone's way ("+1 (555) 123-4567" →
 * "+15551234567"). Null when the query isn't a number, is too short,
 * or already belongs to a contact — exact match or the NANP
 * 10-digit-suffix fallback, so typing a contact's number without
 * its +1 doesn't offer a duplicate row beside the contact row.
 */
export function directNumberFor(
  query: string,
  contacts: ContactRow[],
): string | null {
  const trimmed = query.trim();
  if (trimmed === "" || !PHONE_CHARS.test(trimmed)) return null;
  const normalized = normalizePhone(trimmed);
  if (normalized.replace(/\D/g, "").length < MIN_DIRECT_DIGITS) return null;
  const suffix = nanpSuffix(normalized);
  for (const contact of contacts) {
    const stored = normalizePhone(contact.number);
    if (stored === normalized) return null;
    if (
      suffix !== null &&
      nanpSuffix(stored) !== null &&
      nanpSuffix(stored) === suffix
    ) {
      return null;
    }
  }
  return normalized;
}
