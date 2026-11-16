/**
 * node:test for the New message picker's search in
 * `src/lib/contactSearch.ts` (pure logic — the dialog itself needs
 * React and is device-verified). Run with plain node (no test
 * framework in package.json) — the resolve hooks retry the
 * extensionless `./contacts` import with a `.ts` extension, which
 * node's type-stripping can't do on its own:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/contactSearch.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  directNumberFor,
  filterContacts,
  foldForSearch,
} from "../src/lib/contactSearch.ts";
import type { ContactRow } from "../src/lib/contacts.ts";

function row(number: string, displayName: string): ContactRow {
  return {
    number,
    displayName,
    hasPhoto: false,
    photoUpdatedAt: null,
    avatarLocalPath: null,
  };
}

const CONTACTS: ContactRow[] = [
  row("+15551234567", "Maïté Dupont"),
  row("+442071234567", "Alice Smith"),
  row("5551234567", "Bob Martin"),
];

describe("foldForSearch", () => {
  test("strips accents and lowercases", () => {
    assert.equal(foldForSearch("Maïté"), "maite");
    assert.equal(foldForSearch("ÉLÉONORE"), "eleonore");
  });
});

describe("filterContacts", () => {
  test("an empty query returns every contact", () => {
    assert.deepEqual(filterContacts(CONTACTS, ""), CONTACTS);
    assert.deepEqual(filterContacts(CONTACTS, "   "), CONTACTS);
  });

  test("matches names case- and accent-insensitively", () => {
    assert.deepEqual(
      filterContacts(CONTACTS, "maite").map((c) => c.displayName),
      ["Maïté Dupont"],
    );
    assert.deepEqual(
      filterContacts(CONTACTS, "ALICE").map((c) => c.displayName),
      ["Alice Smith"],
    );
  });

  test("matches digit substrings of the number", () => {
    // "5551234" is inside both +15551234567 and 5551234567.
    assert.deepEqual(
      filterContacts(CONTACTS, "5551234").map((c) => c.displayName),
      ["Maïté Dupont", "Bob Martin"],
    );
    // Dashes in the query don't matter — digits only.
    assert.deepEqual(
      filterContacts(CONTACTS, "555-1234").map((c) => c.displayName),
      ["Maïté Dupont", "Bob Martin"],
    );
  });

  test("returns nothing when nothing matches", () => {
    assert.deepEqual(filterContacts(CONTACTS, "zzz"), []);
    assert.deepEqual(filterContacts(CONTACTS, "9999999"), []);
  });
});

describe("directNumberFor", () => {
  test("normalizes a formatted number", () => {
    assert.equal(
      directNumberFor("+1 (555) 987-6543", CONTACTS),
      "+15559876543",
    );
    assert.equal(directNumberFor("555-987-6543", CONTACTS), "5559876543");
  });

  test("accepts an international number", () => {
    assert.equal(
      directNumberFor("+33 6 12 34 56 78", CONTACTS),
      "+33612345678",
    );
  });

  test("accepts a 7-digit local number", () => {
    assert.equal(directNumberFor("5551234", CONTACTS), "5551234");
  });

  test("rejects names and short digit strings", () => {
    assert.equal(directNumberFor("Alice", CONTACTS), null);
    assert.equal(directNumberFor("555", CONTACTS), null);
    assert.equal(directNumberFor("", CONTACTS), null);
    // Letters disqualify the query even with enough digits.
    assert.equal(directNumberFor("call 5551234567", CONTACTS), null);
  });

  test("returns null when the number is already a contact", () => {
    assert.equal(directNumberFor("+15551234567", CONTACTS), null);
    assert.equal(directNumberFor("5551234567", CONTACTS), null);
  });

  test("returns null for a contact's number without its +1 (NANP suffix)", () => {
    // Maïté is stored with +1; typing the bare 10 digits is the same
    // person, so no duplicate direct row beside her contact row.
    const onlyMaite = [row("+15551234567", "Maïté Dupont")];
    assert.equal(directNumberFor("5551234567", onlyMaite), null);
  });
});
