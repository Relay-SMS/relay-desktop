/**
 * node:test for the NANP display formatter in `src/lib/phoneFormat.ts`
 * — a direct port of the phone's `String.formatPhoneNumberForDisplay()`
 * (core StringExt), so the desktop formats numbers exactly the way
 * the phone does. Run with plain node (no test framework in
 * package.json):
 *
 *   node --test tests/phoneFormat.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { formatPhoneNumberForDisplay, isNumberLike } from "../src/lib/phoneFormat.ts";

describe("formatPhoneNumberForDisplay", () => {
  test("a +1 number formats with the country code", () => {
    assert.equal(
      formatPhoneNumberForDisplay("+12672674197"),
      "+1 (267) 267-4197",
    );
  });

  test("a 10-digit number formats without a country code", () => {
    assert.equal(
      formatPhoneNumberForDisplay("2672674197"),
      "(267) 267-4197",
    );
  });

  test("an 11-digit number starting with 1 formats with a bare 1", () => {
    assert.equal(
      formatPhoneNumberForDisplay("12672674197"),
      "1 (267) 267-4197",
    );
  });

  test("an already-formatted number is unchanged (idempotent)", () => {
    assert.equal(
      formatPhoneNumberForDisplay("+1 (267) 267-4197"),
      "+1 (267) 267-4197",
    );
    assert.equal(
      formatPhoneNumberForDisplay("(267) 267-4197"),
      "(267) 267-4197",
    );
  });

  test("separators are stripped before formatting", () => {
    assert.equal(
      formatPhoneNumberForDisplay("267-267-4197"),
      "(267) 267-4197",
    );
    assert.equal(
      formatPhoneNumberForDisplay("+1 267 267 4197"),
      "+1 (267) 267-4197",
    );
  });

  test("surrounding whitespace is trimmed", () => {
    assert.equal(
      formatPhoneNumberForDisplay("  +12672674197  "),
      "+1 (267) 267-4197",
    );
  });

  test("a non-NANP international number is untouched", () => {
    assert.equal(
      formatPhoneNumberForDisplay("+442071234567"),
      "+442071234567",
    );
    assert.equal(formatPhoneNumberForDisplay("+33617332729"), "+33617332729");
  });

  test("a 10-digit number starting with 0 or 1 is untouched (not NANP)", () => {
    assert.equal(formatPhoneNumberForDisplay("0617332729"), "0617332729");
    assert.equal(formatPhoneNumberForDisplay("1123456789"), "1123456789");
  });

  test("an 11-digit number whose area code starts with 0 or 1 is untouched", () => {
    assert.equal(formatPhoneNumberForDisplay("11234567890"), "11234567890");
    assert.equal(formatPhoneNumberForDisplay("10123456789"), "10123456789");
  });

  test("a short code or partial number is untouched", () => {
    assert.equal(formatPhoneNumberForDisplay("5551234"), "5551234");
    assert.equal(formatPhoneNumberForDisplay("911"), "911");
  });

  test("a name or label is untouched", () => {
    assert.equal(formatPhoneNumberForDisplay("Maya Chen"), "Maya Chen");
    assert.equal(formatPhoneNumberForDisplay("Free"), "Free");
  });

  test("an empty string stays empty", () => {
    assert.equal(formatPhoneNumberForDisplay(""), "");
    assert.equal(formatPhoneNumberForDisplay("   "), "");
  });
});

describe("isNumberLike", () => {
  test("international and NANP numbers are number-like", () => {
    assert.equal(isNumberLike("+61412345678"), true);
    assert.equal(isNumberLike("+1 (267) 267-4197"), true);
    assert.equal(isNumberLike("267-267-4197"), true);
    assert.equal(isNumberLike("267.267.4197"), true);
    assert.equal(isNumberLike("911"), true);
  });

  test("names and labels are not number-like", () => {
    assert.equal(isNumberLike("Maya Chen"), false);
    assert.equal(isNumberLike("Apt 4"), false);
    assert.equal(isNumberLike("Free"), false);
    assert.equal(isNumberLike(""), false);
    assert.equal(isNumberLike("---"), false);
  });
});
