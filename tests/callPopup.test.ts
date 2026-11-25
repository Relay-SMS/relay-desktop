/**
 * node:test for the call popups' rules in `src/lib/calls.ts`: the
 * message button disables only when the party's 1:1 thread is
 * already open in the thread pane, and the large popup's close
 * button shows only after a failed hangup (hangup works without
 * Bluetooth now, so the no-Bluetooth case no longer shows it) —
 * never on the incoming popup. There is no DOM harness in this
 * repo, so these test the pure rules the popups render from; the
 * rendering itself is device-verified. Run with plain node (no
 * test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/callPopup.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  INITIAL_CALL_SNAPSHOT,
  callCloseButtonVisible,
  callReducer,
  isPartyThreadOpen,
  type CallParty,
  type CallSnapshot,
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

/** One reducer step from the initial snapshot. */
function step(state: CallSnapshot, action: Parameters<typeof callReducer>[1]) {
  return callReducer(state, action);
}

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

describe("callCloseButtonVisible", () => {
  test("absent while the hangup hasn't failed (hangup works without Bluetooth now)", () => {
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(callCloseButtonVisible(outgoing), false);
    assert.equal(callCloseButtonVisible(outgoing, false), false);
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    assert.equal(callCloseButtonVisible(active), false);
    assert.equal(callCloseButtonVisible(active, false), false);
  });

  test("present after a failed hangup, on outgoing and active alike", () => {
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(callCloseButtonVisible(outgoing, true), true);
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    assert.equal(callCloseButtonVisible(active, true), true);
    // Still absent on the incoming popup and once dismissed.
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(callCloseButtonVisible(incoming, true), false);
    const dismissed = step(outgoing, { type: "dismiss" });
    assert.equal(callCloseButtonVisible(dismissed, true), false);
  });

  test("absent from the incoming popup entirely, even after a failed hangup", () => {
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(callCloseButtonVisible(incoming, false), false);
    assert.equal(callCloseButtonVisible(incoming, true), false);
  });

  test("absent when idle, ended, or already dismissed", () => {
    assert.equal(callCloseButtonVisible(INITIAL_CALL_SNAPSHOT, true), false);
    const ended = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
      { type: "hangup" },
    );
    assert.equal(callCloseButtonVisible(ended, true), false);
    const dismissed = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
      { type: "dismiss" },
    );
    assert.equal(callCloseButtonVisible(dismissed, true), false);
  });
});
