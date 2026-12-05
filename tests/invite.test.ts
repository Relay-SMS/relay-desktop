/**
 * node:test for the invite + support strings in `src/lib/invite.ts`
 * (pure constants — the Settings rows that use them live in
 * SettingsView and are device-verified). Run with plain node (no test
 * framework in package.json):
 *
 *   node --test tests/invite.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  INVITE_TEXT,
  SUPPORT_EMAIL,
  SUPPORT_MAILTO,
} from "../src/lib/invite.ts";

describe("INVITE_TEXT", () => {
  test("is the exact approved invite wording with the Relay site", () => {
    assert.equal(
      INVITE_TEXT,
      "Join me on Relay for private SMS messaging across your devices. https://getrelaysms.com/download/",
    );
  });

  test("ends with the Relay website link", () => {
    assert.ok(INVITE_TEXT.endsWith("https://getrelaysms.com/download/"));
  });
});

describe("SUPPORT_EMAIL", () => {
  test("is the Relay support address", () => {
    assert.equal(SUPPORT_EMAIL, "support@getrelaysms.com");
  });
});

describe("SUPPORT_MAILTO", () => {
  test("opens the support address in the mail app", () => {
    assert.equal(SUPPORT_MAILTO, "mailto:support@getrelaysms.com");
  });
});
