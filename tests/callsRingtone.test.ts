/**
 * node:test for the call ringtone trigger in `src/lib/calls.ts`:
 * the state machine starts the synthesized ring on entering
 * `incoming` and stops it on every exit, exactly once per call.
 * Outgoing dials ring nothing — the phone's own dialing tone
 * comes through over Bluetooth, and the desktop's ringback
 * didn't match it. The Rust side (`src-tauri/src/ringtone.rs` —
 * tone synthesis + the rodio player) is device-verified; here
 * the stubbed `invoke` (see `tests/stubs/tauri-api-core.mjs`)
 * records the `start_ringtone` / `stop_ringtone` commands the
 * store fires. The stub rejects by default, and the trigger
 * swallows the rejection — no unhandled rejection, no bridge
 * needed. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/callsRingtone.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  acceptCall,
  callStore,
  connectCall,
  declineCall,
  hangupCall,
  remoteEndCall,
  resetCall,
  startIncomingCall,
  startOutgoingCall,
  toggleCallMic,
  type CallParty,
} from "../src/lib/calls.ts";
import {
  getInvokeCalls,
  resetInvokeCalls,
} from "./stubs/tauri-api-core.mjs";

const MAYA: CallParty = {
  conversationId: "conv-maya",
  displayName: "Maya Chen",
  phoneNumber: "5550142343",
  avatar: null,
};

const JORDAN: CallParty = {
  conversationId: null,
  displayName: "Jordan Lee",
  phoneNumber: "+442079460958",
  avatar: null,
};

/** The ringtone commands fired so far, as `start` / `stop`. */
function ringtoneCalls(): string[] {
  return getInvokeCalls()
    .filter(
      (call) =>
        call.cmd === "start_ringtone" || call.cmd === "stop_ringtone",
    )
    .map((call) => (call.cmd === "start_ringtone" ? "start" : "stop"));
}

describe("call ringtone trigger", () => {
  beforeEach(() => {
    resetInvokeCalls();
  });

  // Every test leaves the shared store idle: decline covers
  // incoming, hangup covers outgoing/active, reset covers ended
  // (same shape as calls.test.ts).
  afterEach(() => {
    declineCall();
    hangupCall();
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
  });

  test("incoming starts the incoming ring", () => {
    startIncomingCall(MAYA);
    assert.equal(callStore.getSnapshot().state, "incoming");
    assert.deepEqual(ringtoneCalls(), ["start"]);
  });

  test("outgoing starts no ringtone — the phone's dialing tone plays instead", () => {
    startOutgoingCall(MAYA);
    assert.equal(callStore.getSnapshot().state, "outgoing");
    assert.deepEqual(ringtoneCalls(), []);
  });

  test("answer stops the ring", () => {
    startIncomingCall(MAYA);
    acceptCall();
    assert.equal(callStore.getSnapshot().state, "active");
    assert.deepEqual(ringtoneCalls(), ["start", "stop"]);
  });

  test("connect from outgoing fires no ringtone command", () => {
    startOutgoingCall(MAYA);
    connectCall();
    assert.equal(callStore.getSnapshot().state, "active");
    assert.deepEqual(ringtoneCalls(), []);
  });

  test("decline stops the ring", () => {
    startIncomingCall(MAYA);
    declineCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.deepEqual(ringtoneCalls(), ["start", "stop"]);
  });

  test("hangup from outgoing fires no ringtone command", () => {
    // `dialCall` and `onDialResult` (sync.ts) both end a failed
    // dial with `hangupCall()` — nothing was ringing, so nothing
    // stops either.
    startOutgoingCall(MAYA);
    hangupCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.deepEqual(ringtoneCalls(), []);
  });

  test("a remote end stops the ring from incoming (caller hung up)", () => {
    startIncomingCall(MAYA);
    remoteEndCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.deepEqual(ringtoneCalls(), ["start", "stop"]);
  });

  test("a remote end from outgoing fires no ringtone command (phone-side end)", () => {
    startOutgoingCall(MAYA);
    remoteEndCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.deepEqual(ringtoneCalls(), []);
  });

  test("a repeat incoming frame does not re-trigger the ring", () => {
    startIncomingCall(MAYA);
    startIncomingCall(JORDAN); // The same call reported twice.
    assert.equal(callStore.getSnapshot().state, "incoming");
    assert.equal(callStore.getSnapshot().party, MAYA);
    assert.deepEqual(ringtoneCalls(), ["start"]);
  });

  test("a repeat outgoing frame starts no ringtone either", () => {
    startOutgoingCall(MAYA);
    startOutgoingCall(JORDAN);
    assert.equal(callStore.getSnapshot().state, "outgoing");
    assert.deepEqual(ringtoneCalls(), []);
  });

  test("duplicate connects and ends do not re-stop", () => {
    startIncomingCall(MAYA);
    acceptCall();
    connectCall(); // The second source saying the same thing.
    assert.deepEqual(ringtoneCalls(), ["start", "stop"]);
    remoteEndCall();
    remoteEndCall();
    assert.deepEqual(ringtoneCalls(), ["start", "stop"]);
  });

  test("a new call after the previous ended starts again", () => {
    startIncomingCall(MAYA);
    declineCall();
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
    startIncomingCall(JORDAN);
    assert.deepEqual(ringtoneCalls(), ["start", "stop", "start"]);
  });

  test("a new call starting from ended (before the auto-reset) rings too", () => {
    startIncomingCall(MAYA);
    declineCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    startIncomingCall(JORDAN);
    assert.deepEqual(ringtoneCalls(), ["start", "stop", "start"]);
  });

  test("mute toggles neither start nor stop the ring", () => {
    // Mute toggles only apply to a live call — incoming ignores
    // them — so accept first: the ring already stopped, and the
    // toggle fires no ringtone command.
    startIncomingCall(MAYA);
    acceptCall();
    toggleCallMic();
    assert.equal(callStore.getSnapshot().micMuted, true);
    assert.deepEqual(ringtoneCalls(), ["start", "stop"]);
  });

  test("the ended → idle reset fires no ringtone command", () => {
    startIncomingCall(MAYA);
    declineCall();
    assert.deepEqual(ringtoneCalls(), ["start", "stop"]);
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
    assert.deepEqual(ringtoneCalls(), ["start", "stop"]);
  });
});
