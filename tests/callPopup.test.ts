/**
 * node:test for the call popup's message-button rule in
 * `src/lib/calls.ts`: the button disables only when the party's
 * 1:1 thread is already open in the thread pane. The popups render
 * from this and are device-verified. Run with plain node (no test
 * framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/callPopup.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  isPartyThreadOpen,
  type CallParty,
} from "../src/lib/calls.ts";

const MAYA: CallParty = {
  conversationId: "conv-maya",
  displayName: "Maya Chen",
  phoneNumber: "5550142343",
  avatar: null,
};

// A contact picked with no conversation yet — the message button
// creates a fresh 1:1, so it must stay enabled.
const JORDAN: CallParty = {
  conversationId: null,
  displayName: "Jordan Lee",
  phoneNumber: "5550149876",
  avatar: null,
};

describe("isPartyThreadOpen", () => {
  test("true when the party's thread is the open conversation", () => {
    assert.equal(isPartyThreadOpen(MAYA, "conv-maya"), true);
  });

  test("false when a different thread is open", () => {
    assert.equal(isPartyThreadOpen(MAYA, "conv-other"), false);
  });

  test("false when no conversation is open", () => {
    assert.equal(isPartyThreadOpen(MAYA, null), false);
  });

  test("false when the party has no thread yet (button opens a fresh 1:1)", () => {
    assert.equal(isPartyThreadOpen(JORDAN, "conv-maya"), false);
    assert.equal(isPartyThreadOpen(JORDAN, null), false);
  });

  test("false when there is no party (idle)", () => {
    assert.equal(isPartyThreadOpen(null, "conv-maya"), false);
    assert.equal(isPartyThreadOpen(null, null), false);
  });
});
