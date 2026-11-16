/**
 * node:test for the contact matching in `src/lib/contacts.ts` — the
 * `normalizePhone` port, the NANP suffix fallback, and the directory
 * (lookup, fan-out, prune, avatar-version comparison). Run with plain
 * node (no test framework in package.json):
 *
 *   node --test tests/contacts.test.ts
 *
 * The engine wiring (frames → directory → SQLite) and the avatar
 * transfer are device-verified, not covered here.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  ContactDirectory,
  nanpSuffix,
  normalizePhone,
  samePhoneNumber,
  type ContactRow,
} from "../src/lib/contacts.ts";

function row(
  number: string,
  displayName: string,
  overrides: Partial<ContactRow> = {},
): ContactRow {
  return {
    number,
    displayName,
    hasPhoto: false,
    photoUpdatedAt: null,
    avatarLocalPath: null,
    ...overrides,
  };
}

describe("normalizePhone (the phone's port, exact)", () => {
  test("keeps digits, strips spaces, dashes, parentheses, dots", () => {
    assert.equal(normalizePhone("+1 (555) 123-4567"), "+15551234567");
    assert.equal(normalizePhone("555.123.4567"), "5551234567");
    assert.equal(normalizePhone("(555) 123 4567"), "5551234567");
  });

  test("keeps a leading + only at index 0 (of the trimmed string)", () => {
    assert.equal(normalizePhone(" +15551234567 "), "+15551234567");
    // A + anywhere else is dropped.
    assert.equal(normalizePhone("555+1234567"), "5551234567");
    assert.equal(normalizePhone("++15551234567"), "+15551234567");
  });

  test("keeps *# codes", () => {
    assert.equal(normalizePhone("*#06#"), "*#06#");
  });

  test("alphanumeric senders fall back to the trimmed raw form", () => {
    assert.equal(normalizePhone("Free"), "Free");
    assert.equal(normalizePhone("  INFO  "), "INFO");
    assert.equal(normalizePhone("AMAZON"), "AMAZON");
  });

  test("empty stays empty", () => {
    assert.equal(normalizePhone(""), "");
    assert.equal(normalizePhone("   "), "");
  });
});

describe("nanpSuffix", () => {
  test("+1, bare 11-digit, and 10-digit forms share one suffix", () => {
    assert.equal(nanpSuffix("+15551234567"), "5551234567");
    assert.equal(nanpSuffix("15551234567"), "5551234567");
    assert.equal(nanpSuffix("5551234567"), "5551234567");
  });

  test("international numbers never take the fallback", () => {
    assert.equal(nanpSuffix("+442071234567"), null);
    assert.equal(nanpSuffix("442071234567"), null);
  });

  test("short codes, alphanumeric senders, and *# codes return null", () => {
    assert.equal(nanpSuffix("12345"), null);
    assert.equal(nanpSuffix("Free"), null);
    assert.equal(nanpSuffix("*#06#"), null);
  });

  test("11 digits not starting with 1 return null", () => {
    assert.equal(nanpSuffix("25551234567"), null);
  });
});

describe("ContactDirectory lookup", () => {
  test("exact match, formatted queries included", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    assert.equal(dir.lookup("+15551234567")?.displayName, "Marie");
    assert.equal(dir.lookup("+1 (555) 123-4567")?.displayName, "Marie");
    assert.equal(dir.lookupNumber("+1 (555) 123-4567"), "+15551234567");
  });

  test("+1 vs no-+1 is the same person, both directions", () => {
    const storedWithPlus = new ContactDirectory();
    storedWithPlus.load([row("+15551234567", "Marie")]);
    assert.equal(storedWithPlus.lookup("5551234567")?.displayName, "Marie");
    assert.equal(storedWithPlus.lookup("15551234567")?.displayName, "Marie");

    const storedBare = new ContactDirectory();
    storedBare.load([row("5551234567", "Marie")]);
    assert.equal(storedBare.lookup("+15551234567")?.displayName, "Marie");
    assert.equal(storedBare.lookup("15551234567")?.displayName, "Marie");
  });

  test("international numbers match exactly only", () => {
    const dir = new ContactDirectory();
    dir.load([row("+442071234567", "London")]);
    assert.equal(dir.lookup("+442071234567")?.displayName, "London");
    assert.equal(dir.lookup("442071234567"), null);
    assert.equal(dir.lookup("2071234567"), null);
  });

  test("short codes, alphanumeric senders, and *# codes never match", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    assert.equal(dir.lookup("12345"), null);
    assert.equal(dir.lookup("80012"), null);
    assert.equal(dir.lookup("Free"), null);
    assert.equal(dir.lookup("INFO"), null);
    assert.equal(dir.lookup("*#06#"), null);
  });

  test("unknown numbers return null", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    assert.equal(dir.lookup("+15559999999"), null);
    assert.equal(dir.lookupNumber("+15559999999"), null);
  });

  test("a multi-number contact fans out — every number resolves", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie"),
      row("+15557654321", "Marie"),
    ]);
    assert.equal(dir.lookup("+15551234567")?.displayName, "Marie");
    assert.equal(dir.lookup("+15557654321")?.displayName, "Marie");
    assert.equal(dir.size, 2);
  });

  test("two contacts sharing one number: last write wins", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "First")]);
    dir.upsertRows([row("+15551234567", "Second")]);
    assert.equal(dir.lookup("+15551234567")?.displayName, "Second");
  });

  test("the suffix index rebuilds after a delete", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie"), row("5551234567", "Marie")]);
    dir.deleteNumbers(["+15551234567"]);
    // The bare row still answers the +1 query through the suffix.
    assert.equal(dir.lookup("+15551234567")?.displayName, "Marie");
    assert.equal(dir.lookupNumber("+15551234567"), "5551234567");
    dir.deleteNumbers(["5551234567"]);
    assert.equal(dir.lookup("+15551234567"), null);
  });
});

describe("ContactDirectory.listAll (the group picker list)", () => {
  test("sorted by display name, ties broken by number", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15557654321", "Pat"),
      row("+15551234567", "Marie"),
      row("+15551111111", "Marie"),
      row("+15559999999", "anaïs"),
    ]);
    assert.deepEqual(
      dir.listAll().map((e) => `${e.displayName} ${e.number}`),
      [
        "anaïs +15559999999",
        "Marie +15551111111",
        "Marie +15551234567",
        "Pat +15557654321",
      ],
    );
  });

  test("one row per number — a multi-number contact fans out", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie"),
      row("+15557654321", "Marie"),
    ]);
    const entries = dir.listAll();
    assert.equal(entries.length, 2);
    assert.deepEqual(
      entries.map((e) => e.number),
      ["+15551234567", "+15557654321"],
    );
  });

  test("empty directory returns an empty list", () => {
    const dir = new ContactDirectory();
    assert.deepEqual(dir.listAll(), []);
    dir.load([row("+15551234567", "Marie")]);
    dir.clear();
    assert.deepEqual(dir.listAll(), []);
  });

  test("a fresh array of fresh rows — mutating it leaves the directory alone", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    const entries = dir.listAll();
    entries[0].displayName = "Changed";
    entries.push(row("+15559999999", "Pat"));
    assert.equal(dir.lookup("+15551234567")?.displayName, "Marie");
    assert.equal(dir.size, 1);
    assert.deepEqual(dir.listAll().map((e) => e.displayName), ["Marie"]);
  });

  test("reflects upserts and deletes", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie"), row("+15557654321", "Pat")]);
    dir.upsertRows([row("+15550000000", "Amy")]);
    dir.deleteNumbers(["+15557654321"]);
    assert.deepEqual(
      dir.listAll().map((e) => e.displayName),
      ["Amy", "Marie"],
    );
  });
});

describe("ContactDirectory.isContact", () => {
  test("true when every address resolves", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie"), row("+15557654321", "Pat")]);
    assert.equal(dir.isContact(["+15551234567"]), true);
    assert.equal(dir.isContact(["+15551234567", "5557654321"]), true);
  });

  test("false when any address is unknown, or there are none", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    assert.equal(dir.isContact(["+15551234567", "+15559999999"]), false);
    assert.equal(dir.isContact(["+15559999999"]), false);
    assert.equal(dir.isContact([]), false);
  });
});

describe("ContactDirectory avatar versions", () => {
  const PHOTO = "avatars/hub/abc.jpg";

  test("an unchanged photo version keeps the stored path", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
        avatarLocalPath: PHOTO,
      }),
    ]);
    const stale = dir.upsertRows([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
      }),
    ]);
    assert.deepEqual(stale, []);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, PHOTO);
  });

  test("a newer photo version returns the stale path and clears it", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
        avatarLocalPath: PHOTO,
      }),
    ]);
    const stale = dir.upsertRows([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 200,
      }),
    ]);
    assert.deepEqual(stale, [{ number: "+15551234567", path: PHOTO }]);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, null);
  });

  test("has_photo flipping false returns the stale path", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
        avatarLocalPath: PHOTO,
      }),
    ]);
    const stale = dir.upsertRows([
      row("+15551234567", "Marie", { hasPhoto: false }),
    ]);
    assert.deepEqual(stale, [{ number: "+15551234567", path: PHOTO }]);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, null);
  });

  test("a name-only change with the same timestamp keeps the path", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
        avatarLocalPath: PHOTO,
      }),
    ]);
    const stale = dir.upsertRows([
      row("+15551234567", "Marie Smith", {
        hasPhoto: true,
        photoUpdatedAt: 100,
      }),
    ]);
    assert.deepEqual(stale, []);
    assert.equal(dir.get("+15551234567")?.displayName, "Marie Smith");
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, PHOTO);
  });

  test("setAvatarPath sets and clears", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", { hasPhoto: true, photoUpdatedAt: 100 }),
    ]);
    dir.setAvatarPath("+15551234567", PHOTO);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, PHOTO);
    dir.setAvatarPath("+15551234567", null);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, null);
    // Unknown numbers are no-ops, never a crash.
    dir.setAvatarPath("+15559999999", PHOTO);
  });
});

describe("ContactDirectory delete + prune + load + clear", () => {
  const PHOTO = "avatars/hub/abc.jpg";

  test("deleteNumbers returns avatar paths and lookups miss after", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
        avatarLocalPath: PHOTO,
      }),
      row("+15557654321", "Pat"),
    ]);
    const stale = dir.deleteNumbers(["+15551234567"]);
    assert.deepEqual(stale, [{ number: "+15551234567", path: PHOTO }]);
    assert.equal(dir.lookup("+15551234567"), null);
    assert.equal(dir.lookup("+15557654321")?.displayName, "Pat");
    assert.equal(dir.size, 1);
  });

  test("prune drops absent numbers and returns their avatar files", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
        avatarLocalPath: PHOTO,
      }),
      row("+15557654321", "Pat"),
    ]);
    const pruned = dir.prune(new Set(["+15557654321"]));
    assert.deepEqual(pruned.numbers, ["+15551234567"]);
    assert.deepEqual(pruned.avatars, [
      { number: "+15551234567", path: PHOTO },
    ]);
    assert.equal(dir.size, 1);
  });

  test("prune with an empty keep set drops everything", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie"), row("+15557654321", "Pat")]);
    const pruned = dir.prune(new Set());
    assert.deepEqual(pruned.numbers.sort(), [
      "+15551234567",
      "+15557654321",
    ]);
    assert.equal(dir.size, 0);
  });

  test("load replaces everything, paths included", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    dir.load([
      row("+15557654321", "Pat", {
        hasPhoto: true,
        photoUpdatedAt: 7,
        avatarLocalPath: PHOTO,
      }),
    ]);
    assert.equal(dir.lookup("+15551234567"), null);
    assert.equal(dir.get("+15557654321")?.avatarLocalPath, PHOTO);
    assert.equal(dir.size, 1);
  });

  test("clear empties the directory and the suffix index", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    dir.clear();
    assert.equal(dir.size, 0);
    assert.equal(dir.lookup("5551234567"), null);
  });
});

describe("samePhoneNumber", () => {
  test("+1 vs no-+1 is the same person, both directions", () => {
    assert.equal(samePhoneNumber("+15551234567", "5551234567"), true);
    assert.equal(samePhoneNumber("5551234567", "+15551234567"), true);
  });

  test("formatting is ignored", () => {
    assert.equal(samePhoneNumber("+1 (555) 123-4567", "5551234567"), true);
  });

  test("different numbers are not the same", () => {
    assert.equal(samePhoneNumber("+15551234567", "+15557654321"), false);
  });

  test("international numbers match exactly only", () => {
    assert.equal(samePhoneNumber("+442071234567", "+442071234567"), true);
    assert.equal(samePhoneNumber("+442071234567", "442071234567"), false);
  });
});

describe("ContactDirectory local avatar override (round 3, item 9)", () => {
  const LOCAL = "avatars/hub/abc.local.jpg";
  const PHONE = "avatars/hub/abc.jpg";

  test("setLocalAvatar reports a photo at the baseline version", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    dir.setLocalAvatar("+15551234567", LOCAL, null);
    const entry = dir.get("+15551234567");
    assert.equal(entry?.hasPhoto, true);
    assert.equal(entry?.photoUpdatedAt, null);
    assert.equal(entry?.avatarLocalPath, LOCAL);
    assert.equal(dir.hasLocalAvatar("+15551234567"), true);
  });

  test("setLocalAvatar is a no-op for an unknown number", () => {
    const dir = new ContactDirectory();
    dir.setLocalAvatar("+15559999999", LOCAL, null);
    assert.equal(dir.hasLocalAvatar("+15559999999"), false);
  });

  test("a re-sync with the same version keeps the local photo — even with has_photo false", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    dir.setLocalAvatar("+15551234567", LOCAL, null);
    // The phone hasn't applied the photo yet (or refused it): the
    // snapshot still says no photo. The local choice must stand.
    const stale = dir.upsertRows([row("+15551234567", "Marie")]);
    assert.deepEqual(stale, []);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, LOCAL);
    assert.equal(dir.get("+15551234567")?.hasPhoto, true);
    assert.equal(dir.hasLocalAvatar("+15551234567"), true);
  });

  test("a re-sync with the same version keeps the local photo over a phone photo", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
        avatarLocalPath: PHONE,
      }),
    ]);
    dir.setLocalAvatar("+15551234567", LOCAL, 100);
    const stale = dir.upsertRows([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
      }),
    ]);
    assert.deepEqual(stale, []);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, LOCAL);
  });

  test("a moved phone version replaces the local photo and stales the file", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    dir.setLocalAvatar("+15551234567", LOCAL, null);
    // The phone wrote the photo: the version moved, so the phone
    // wins — the local file goes stale and the entry takes the wire
    // row, so the phone's photo downloads next.
    const stale = dir.upsertRows([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 200,
      }),
    ]);
    assert.deepEqual(stale, [{ number: "+15551234567", path: LOCAL }]);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, null);
    assert.equal(dir.get("+15551234567")?.hasPhoto, true);
    assert.equal(dir.get("+15551234567")?.photoUpdatedAt, 200);
    assert.equal(dir.hasLocalAvatar("+15551234567"), false);
  });

  test("a photo removed on the phone replaces the local photo too", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 100,
        avatarLocalPath: PHONE,
      }),
    ]);
    dir.setLocalAvatar("+15551234567", LOCAL, 100);
    const stale = dir.upsertRows([
      row("+15551234567", "Marie", { hasPhoto: false }),
    ]);
    assert.deepEqual(stale, [{ number: "+15551234567", path: LOCAL }]);
    assert.equal(dir.get("+15551234567")?.hasPhoto, false);
    assert.equal(dir.hasLocalAvatar("+15551234567"), false);
  });

  test("the display name still updates while the local photo stands", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    dir.setLocalAvatar("+15551234567", LOCAL, null);
    dir.upsertRows([row("+15551234567", "Marie Smith")]);
    assert.equal(dir.get("+15551234567")?.displayName, "Marie Smith");
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, LOCAL);
  });

  test("load restores a persisted override (restart)", () => {
    const dir = new ContactDirectory();
    dir.load([
      row("+15551234567", "Marie", {
        avatarLocalPath: LOCAL,
        localAvatar: true,
        localAvatarBaseline: null,
      }),
    ]);
    assert.equal(dir.get("+15551234567")?.hasPhoto, true);
    assert.equal(dir.get("+15551234567")?.avatarLocalPath, LOCAL);
    assert.equal(dir.hasLocalAvatar("+15551234567"), true);
    // And the restored override still obeys the version rule.
    const stale = dir.upsertRows([
      row("+15551234567", "Marie", {
        hasPhoto: true,
        photoUpdatedAt: 300,
      }),
    ]);
    assert.deepEqual(stale, [{ number: "+15551234567", path: LOCAL }]);
  });

  test("a delete drops the override with the number", () => {
    const dir = new ContactDirectory();
    dir.load([row("+15551234567", "Marie")]);
    dir.setLocalAvatar("+15551234567", LOCAL, null);
    const stale = dir.deleteNumbers(["+15551234567"]);
    assert.deepEqual(stale, [{ number: "+15551234567", path: LOCAL }]);
    assert.equal(dir.hasLocalAvatar("+15551234567"), false);
  });
});
