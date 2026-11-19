/**
 * node:test for the call ringtone trigger in `src/lib/calls.ts`:
 * the state machine starts the synthesized ring on entering
 * `incoming` / `outgoing` and stops it on every exit, exactly
 * once per call. The Rust side (`src-tauri/src/ringtone.rs` —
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

/** The ringtone commands fired so far, as `start:incoming` / `stop`. */
function ringtoneCalls(): string[] {
  return getInvokeCalls()
    .filter(
      (call) =>
        call.cmd === "start_ringtone" || call.cmd === "stop_ringtone",
    )
    .map((call) =>
      call.cmd === "start_ringtone" ? `start:${call.args.kind}` : "stop",
    );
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
    assert.deepEqual(ringtoneCalls(), ["start:incoming"]);
  });

  test("outgoing starts the ringback", () => {
    startOutgoingCall(MAYA);
    assert.equal(callStore.getSnapshot().state, "outgoing");
    assert.deepEqual(ringtoneCalls(), ["start:outgoing"]);
  });

  test("answer stops the ring", () => {
    startIncomingCall(MAYA);
    acceptCall();
    assert.equal(callStore.getSnapshot().state, "active");
    assert.deepEqual(ringtoneCalls(), ["start:incoming", "stop"]);
  });

  test("connect stops the ringback (the other side picked up)", () => {
    startOutgoingCall(MAYA);
    connectCall();
    assert.equal(callStore.getSnapshot().state, "active");
    assert.deepEqual(ringtoneCalls(), ["start:outgoing", "stop"]);
  });

  test("decline stops the ring", () => {
    startIncomingCall(MAYA);
    declineCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.deepEqual(ringtoneCalls(), ["start:incoming", "stop"]);
  });

  test("hangup stops the ringback — the dial-failure path ends the same way", () => {
    // `dialCall` and `onDialResult` (sync.ts) both end a failed
    // dial with `hangupCall()`, so the ringback stops here too.
    startOutgoingCall(MAYA);
    hangupCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.deepEqual(ringtoneCalls(), ["start:outgoing", "stop"]);
  });

  test("a remote end stops the ring from incoming (caller hung up)", () => {
    startIncomingCall(MAYA);
    remoteEndCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.deepEqual(ringtoneCalls(), ["start:incoming", "stop"]);
  });

  test("a remote end stops the ringback from outgoing (phone-side end)", () => {
    startOutgoingCall(MAYA);
    remoteEndCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.deepEqual(ringtoneCalls(), ["start:outgoing", "stop"]);
  });

  test("a repeat incoming frame does not re-trigger the ring", () => {
    startIncomingCall(MAYA);
    startIncomingCall(JORDAN); // The same call reported twice.
    assert.equal(callStore.getSnapshot().state, "incoming");
    assert.equal(callStore.getSnapshot().party, MAYA);
    assert.deepEqual(ringtoneCalls(), ["start:incoming"]);
  });

  test("a repeat outgoing frame does not re-trigger the ringback", () => {
    startOutgoingCall(MAYA);
    startOutgoingCall(JORDAN);
    assert.equal(callStore.getSnapshot().state, "outgoing");
    assert.deepEqual(ringtoneCalls(), ["start:outgoing"]);
  });

  test("duplicate connects and ends do not re-stop", () => {
    startOutgoingCall(MAYA);
    connectCall();
    connectCall(); // The second source saying the same thing.
    assert.deepEqual(ringtoneCalls(), ["start:outgoing", "stop"]);
    remoteEndCall();
    remoteEndCall();
    assert.deepEqual(ringtoneCalls(), ["start:outgoing", "stop"]);
  });

  test("a new call after the previous ended starts again", () => {
    startIncomingCall(MAYA);
    declineCall();
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
    startOutgoingCall(JORDAN);
    assert.deepEqual(ringtoneCalls(), [
      "start:incoming",
      "stop",
      "start:outgoing",
    ]);
  });

  test("a new call starting from ended (before the auto-reset) rings too", () => {
    startIncomingCall(MAYA);
    declineCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    startIncomingCall(JORDAN);
    assert.deepEqual(ringtoneCalls(), [
      "start:incoming",
      "stop",
      "start:incoming",
    ]);
  });

  test("mute toggles neither start nor stop the ring", () => {
    startOutgoingCall(MAYA);
    toggleCallMic();
    assert.equal(callStore.getSnapshot().micMuted, true);
    assert.deepEqual(ringtoneCalls(), ["start:outgoing"]);
  });

  test("the ended → idle reset fires no ringtone command", () => {
    startIncomingCall(MAYA);
    declineCall();
    assert.deepEqual(ringtoneCalls(), ["start:incoming", "stop"]);
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
    assert.deepEqual(ringtoneCalls(), ["start:incoming", "stop"]);
  });
});
