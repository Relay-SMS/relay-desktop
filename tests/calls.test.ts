/**
 * node:test for the call state machine in `src/lib/calls.ts` (pure
 * reducer + status text + the module store). The popups render from
 * this and are device-verified. Run with plain node (no test
 * framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/calls.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  INITIAL_CALL_SNAPSHOT,
  acceptCall,
  callReducer,
  callStatusText,
  callStore,
  closingPopupKind,
  connectCall,
  declineCall,
  dismissCall,
  dismissedPopupKind,
  hangupCall,
  remoteEndCall,
  requestEndCallViaSync,
  resetCall,
  resolveEndCallResult,
  startIncomingCall,
  startOutgoingCall,
  toggleCallMic,
  toggleCallSpeaker,
  type CallParty,
  type CallSnapshot,
} from "../src/lib/calls.ts";
const coreStub = await import("./stubs/tauri-api-core.mjs");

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

/** One reducer step from the initial snapshot. */
function step(state: CallSnapshot, action: Parameters<typeof callReducer>[1]) {
  return callReducer(state, action);
}

describe("callReducer", () => {
  test("starts idle with no party and no mutes", () => {
    assert.equal(INITIAL_CALL_SNAPSHOT.state, "idle");
    assert.equal(INITIAL_CALL_SNAPSHOT.party, null);
    assert.equal(INITIAL_CALL_SNAPSHOT.direction, null);
    assert.equal(INITIAL_CALL_SNAPSHOT.micMuted, false);
    assert.equal(INITIAL_CALL_SNAPSHOT.speakerMuted, false);
    assert.equal(INITIAL_CALL_SNAPSHOT.dismissed, false);
  });

  test("incoming from idle sets the party", () => {
    const next = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(next.state, "incoming");
    assert.equal(next.party, MAYA);
    assert.equal(next.micMuted, false);
    assert.equal(next.speakerMuted, false);
  });

  test("outgoing from idle sets the party", () => {
    const next = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(next.state, "outgoing");
    assert.equal(next.party, MAYA);
  });

  test("a new call while one is live is dropped (no call waiting)", () => {
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    assert.equal(active.state, "active");
    assert.equal(
      step(active, { type: "incoming", party: JORDAN }),
      active,
    );
    assert.equal(
      step(active, { type: "outgoing", party: JORDAN }),
      active,
    );
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(
      step(incoming, { type: "outgoing", party: JORDAN }),
      incoming,
    );
  });

  test("a new call from ended is allowed (before the auto-reset)", () => {
    const ended = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
      { type: "hangup" },
    );
    assert.equal(ended.state, "ended");
    const next = step(ended, { type: "incoming", party: JORDAN });
    assert.equal(next.state, "incoming");
    assert.equal(next.party, JORDAN);
  });

  test("accept moves incoming to active and keeps the party", () => {
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    const next = step(incoming, { type: "accept" });
    assert.equal(next.state, "active");
    assert.equal(next.party, MAYA);
  });

  test("accept outside incoming is a no-op", () => {
    assert.equal(step(INITIAL_CALL_SNAPSHOT, { type: "accept" }),
      INITIAL_CALL_SNAPSHOT);
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(step(outgoing, { type: "accept" }), outgoing);
  });

  test("connected moves incoming or outgoing to active", () => {
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    const fromIncoming = step(incoming, { type: "connected" });
    assert.equal(fromIncoming.state, "active");
    assert.equal(fromIncoming.party, MAYA);
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(step(outgoing, { type: "connected" }).state, "active");
  });

  test("connected outside a live call is a no-op (duplicate-safe)", () => {
    assert.equal(step(INITIAL_CALL_SNAPSHOT, { type: "connected" }),
      INITIAL_CALL_SNAPSHOT);
    // Already active: the second confirmation (Wi-Fi + HFP agree)
    // changes nothing — same reference, no re-render.
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    assert.equal(step(active, { type: "connected" }), active);
    const ended = step(active, { type: "hangup" });
    assert.equal(step(ended, { type: "connected" }), ended);
  });

  test("remote-end ends a call from any live state", () => {
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(step(incoming, { type: "remote-end" }).state, "ended");
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(step(outgoing, { type: "remote-end" }).state, "ended");
    const active = step(incoming, { type: "accept" });
    assert.equal(step(active, { type: "remote-end" }).state, "ended");
  });

  test("remote-end outside a live call is a no-op (duplicate-safe)", () => {
    assert.equal(step(INITIAL_CALL_SNAPSHOT, { type: "remote-end" }),
      INITIAL_CALL_SNAPSHOT);
    const ended = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
      { type: "hangup" },
    );
    assert.equal(step(ended, { type: "remote-end" }), ended);
  });

  test("decline moves incoming to ended", () => {
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    const next = step(incoming, { type: "decline" });
    assert.equal(next.state, "ended");
    assert.equal(next.party, MAYA);
  });

  test("decline outside incoming is a no-op", () => {
    assert.equal(step(INITIAL_CALL_SNAPSHOT, { type: "decline" }),
      INITIAL_CALL_SNAPSHOT);
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(step(outgoing, { type: "decline" }), outgoing);
  });

  test("hangup ends an outgoing or active call", () => {
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(step(outgoing, { type: "hangup" }).state, "ended");
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    assert.equal(step(active, { type: "hangup" }).state, "ended");
  });

  test("hangup from idle or incoming is a no-op", () => {
    assert.equal(step(INITIAL_CALL_SNAPSHOT, { type: "hangup" }),
      INITIAL_CALL_SNAPSHOT);
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(step(incoming, { type: "hangup" }), incoming);
  });

  test("toggle-mic flips only while outgoing or active", () => {
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(step(outgoing, { type: "toggle-mic" }).micMuted, true);
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    const muted = step(active, { type: "toggle-mic" });
    assert.equal(muted.micMuted, true);
    assert.equal(step(muted, { type: "toggle-mic" }).micMuted, false);
    assert.equal(step(INITIAL_CALL_SNAPSHOT, { type: "toggle-mic" }),
      INITIAL_CALL_SNAPSHOT);
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(step(incoming, { type: "toggle-mic" }), incoming);
  });

  test("toggle-speaker flips only while outgoing or active", () => {
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    assert.equal(
      step(active, { type: "toggle-speaker" }).speakerMuted,
      true,
    );
    assert.equal(
      step(INITIAL_CALL_SNAPSHOT, { type: "toggle-speaker" }),
      INITIAL_CALL_SNAPSHOT,
    );
  });

  test("reset returns ended to idle and clears party and mutes", () => {
    const muted = step(
      step(
        step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
        { type: "accept" },
      ),
      { type: "toggle-mic" },
    );
    const ended = step(muted, { type: "hangup" });
    assert.equal(ended.micMuted, true);
    const next = step(ended, { type: "reset" });
    assert.equal(next, INITIAL_CALL_SNAPSHOT);
    assert.equal(next.state, "idle");
    assert.equal(next.party, null);
    assert.equal(next.micMuted, false);
  });

  test("reset outside ended is a no-op", () => {
    assert.equal(step(INITIAL_CALL_SNAPSHOT, { type: "reset" }),
      INITIAL_CALL_SNAPSHOT);
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    assert.equal(step(active, { type: "reset" }), active);
  });

  test("a new call starts unmuted even after a muted one", () => {
    const ended = step(
      step(
        step(
          step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
          { type: "accept" },
        ),
        { type: "toggle-mic" },
      ),
      { type: "hangup" },
    );
    const next = step(ended, { type: "outgoing", party: JORDAN });
    assert.equal(next.micMuted, false);
    assert.equal(next.speakerMuted, false);
  });

  test("dismiss hides the popup from each live state, call untouched", () => {
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    const dismissedIncoming = step(incoming, { type: "dismiss" });
    assert.equal(dismissedIncoming.state, "incoming");
    assert.equal(dismissedIncoming.party, MAYA);
    assert.equal(dismissedIncoming.dismissed, true);
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    const dismissedOutgoing = step(outgoing, { type: "dismiss" });
    assert.equal(dismissedOutgoing.state, "outgoing");
    assert.equal(dismissedOutgoing.dismissed, true);
    const active = step(incoming, { type: "accept" });
    const dismissedActive = step(active, { type: "dismiss" });
    assert.equal(dismissedActive.state, "active");
    assert.equal(dismissedActive.dismissed, true);
  });

  test("dismiss outside a live call is a no-op, and a repeat dismiss is too", () => {
    assert.equal(step(INITIAL_CALL_SNAPSHOT, { type: "dismiss" }),
      INITIAL_CALL_SNAPSHOT);
    const ended = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
      { type: "hangup" },
    );
    assert.equal(step(ended, { type: "dismiss" }), ended);
    const dismissed = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
      { type: "dismiss" },
    );
    assert.equal(step(dismissed, { type: "dismiss" }), dismissed);
  });

  test("undismiss brings a dismissed call's popup back, call untouched", () => {
    const dismissedIncoming = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "dismiss" },
    );
    const shownIncoming = step(dismissedIncoming, { type: "undismiss" });
    assert.equal(shownIncoming.state, "incoming");
    assert.equal(shownIncoming.party, MAYA);
    assert.equal(shownIncoming.dismissed, false);
    const dismissedActive = step(
      step(
        step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
        { type: "connected" },
      ),
      { type: "dismiss" },
    );
    const shownActive = step(dismissedActive, { type: "undismiss" });
    assert.equal(shownActive.state, "active");
    assert.equal(shownActive.dismissed, false);
  });

  test("undismiss outside a dismissed live call is a no-op, and a repeat is too", () => {
    assert.equal(
      step(INITIAL_CALL_SNAPSHOT, { type: "undismiss" }),
      INITIAL_CALL_SNAPSHOT,
    );
    const live = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(step(live, { type: "undismiss" }), live);
    const ended = step(live, { type: "hangup" });
    assert.equal(step(ended, { type: "undismiss" }), ended);
    const dismissed = step(live, { type: "dismiss" });
    const shown = step(dismissed, { type: "undismiss" });
    assert.equal(step(shown, { type: "undismiss" }), shown);
  });

  test("dismiss survives accept and connected (the whole call stays hidden)", () => {
    const dismissedIncoming = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "dismiss" },
    );
    const accepted = step(dismissedIncoming, { type: "accept" });
    assert.equal(accepted.state, "active");
    assert.equal(accepted.dismissed, true);
    const dismissedOutgoing = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
      { type: "dismiss" },
    );
    const connected = step(dismissedOutgoing, { type: "connected" });
    assert.equal(connected.state, "active");
    assert.equal(connected.dismissed, true);
  });

  test("a dismissed call still ends normally, and reset clears dismissed", () => {
    const dismissed = step(
      step(
        step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
        { type: "accept" },
      ),
      { type: "dismiss" },
    );
    const ended = step(dismissed, { type: "hangup" });
    assert.equal(ended.state, "ended");
    assert.equal(step(ended, { type: "reset" }), INITIAL_CALL_SNAPSHOT);
  });

  test("a new call after a dismissed one shows its popup again", () => {
    const ended = step(
      step(
        step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
        { type: "dismiss" },
      ),
      { type: "hangup" },
    );
    assert.equal(ended.dismissed, true);
    const next = step(ended, { type: "incoming", party: JORDAN });
    assert.equal(next.state, "incoming");
    assert.equal(next.dismissed, false);
  });
});

describe("callStatusText", () => {
  test("idle has no status line", () => {
    assert.equal(callStatusText(INITIAL_CALL_SNAPSHOT), "");
  });

  test("incoming shows 'Incoming call'", () => {
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(callStatusText(incoming), "Incoming call");
  });

  test("outgoing shows 'Calling' with the formatted number", () => {
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(callStatusText(outgoing), "Calling (555) 014-2343");
  });

  test("active shows 'Connected' with the same number", () => {
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    assert.equal(callStatusText(active), "Connected (555) 014-2343");
  });

  test("a non-NANP number shows as typed", () => {
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: JORDAN,
    });
    assert.equal(callStatusText(outgoing), "Calling +442079460958");
  });

  test("ended shows 'Call ended'", () => {
    const ended = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "outgoing", party: MAYA }),
      { type: "hangup" },
    );
    assert.equal(callStatusText(ended), "Call ended");
  });
});

describe("closingPopupKind", () => {
  test("the incoming popup slides out on accept and on decline", () => {
    assert.equal(closingPopupKind("incoming", "active"), "incoming");
    assert.equal(closingPopupKind("incoming", "ended"), "incoming");
    assert.equal(closingPopupKind("incoming", "idle"), "incoming");
  });

  test("the large popup slides out when its call ends", () => {
    assert.equal(closingPopupKind("outgoing", "ended"), "active");
    assert.equal(closingPopupKind("active", "ended"), "active");
    assert.equal(closingPopupKind("active", "idle"), "active");
  });

  test("outgoing connecting to active closes nothing", () => {
    assert.equal(closingPopupKind("outgoing", "active"), null);
  });

  test("same-state repeats and idle transitions close nothing", () => {
    assert.equal(closingPopupKind("incoming", "incoming"), null);
    assert.equal(closingPopupKind("active", "active"), null);
    assert.equal(closingPopupKind("idle", "incoming"), null);
    assert.equal(closingPopupKind("idle", "outgoing"), null);
    assert.equal(closingPopupKind("ended", "idle"), null);
    assert.equal(closingPopupKind("ended", "incoming"), null);
  });
});

describe("dismissedPopupKind", () => {
  test("a dismiss flip slides the matching popup out", () => {
    const incoming = step(INITIAL_CALL_SNAPSHOT, {
      type: "incoming",
      party: MAYA,
    });
    assert.equal(
      dismissedPopupKind(incoming, step(incoming, { type: "dismiss" })),
      "incoming",
    );
    const outgoing = step(INITIAL_CALL_SNAPSHOT, {
      type: "outgoing",
      party: MAYA,
    });
    assert.equal(
      dismissedPopupKind(outgoing, step(outgoing, { type: "dismiss" })),
      "active",
    );
    const active = step(incoming, { type: "accept" });
    assert.equal(
      dismissedPopupKind(active, step(active, { type: "dismiss" })),
      "active",
    );
  });

  test("no flip, or a flip outside a live state, closes nothing", () => {
    const active = step(
      step(INITIAL_CALL_SNAPSHOT, { type: "incoming", party: MAYA }),
      { type: "accept" },
    );
    // Same snapshot twice: no flip.
    assert.equal(dismissedPopupKind(active, active), null);
    // Already dismissed: the repeat is a no-op, no second exit.
    const dismissed = step(active, { type: "dismiss" });
    assert.equal(dismissedPopupKind(dismissed, dismissed), null);
    // A flip on idle/ended is not a popup (the reducer never makes
    // one, but the helper must not invent an exit either).
    assert.equal(
      dismissedPopupKind(INITIAL_CALL_SNAPSHOT, {
        ...INITIAL_CALL_SNAPSHOT,
        dismissed: true,
      }),
      null,
    );
  });
});

describe("callStore", () => {
  // Every test leaves the shared store idle: decline covers
  // incoming, hangup covers outgoing/active, reset covers ended.
  afterEach(() => {
    declineCall();
    hangupCall();
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
  });

  test("starts idle", () => {
    assert.equal(callStore.getSnapshot().state, "idle");
    assert.equal(callStore.getSnapshot().party, null);
  });

  test("startOutgoingCall updates the snapshot and notifies", () => {
    let notified = 0;
    const unsubscribe = callStore.subscribe(() => {
      notified++;
    });
    try {
      startOutgoingCall(MAYA);
      const snapshot = callStore.getSnapshot();
      assert.equal(snapshot.state, "outgoing");
      assert.equal(snapshot.party, MAYA);
      assert.equal(notified, 1);
    } finally {
      unsubscribe();
    }
  });

  test("a no-op dispatch does not notify", () => {
    let notified = 0;
    const unsubscribe = callStore.subscribe(() => {
      notified++;
    });
    try {
      acceptCall(); // Nothing to accept from idle.
      assert.equal(notified, 0);
      assert.equal(callStore.getSnapshot().state, "idle");
    } finally {
      unsubscribe();
    }
  });

  test("unsubscribe stops notifications", () => {
    let notified = 0;
    const unsubscribe = callStore.subscribe(() => {
      notified++;
    });
    unsubscribe();
    startOutgoingCall(MAYA);
    assert.equal(notified, 0);
  });

  test("full incoming flow: incoming → accept → hangup → reset", () => {
    startIncomingCall(MAYA);
    assert.equal(callStore.getSnapshot().state, "incoming");
    assert.equal(
      callStatusText(callStore.getSnapshot()),
      "Incoming call",
    );
    acceptCall();
    assert.equal(callStore.getSnapshot().state, "active");
    assert.equal(
      callStatusText(callStore.getSnapshot()),
      "Connected (555) 014-2343",
    );
    toggleCallMic();
    assert.equal(callStore.getSnapshot().micMuted, true);
    hangupCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
    assert.equal(callStore.getSnapshot().party, null);
    assert.equal(callStore.getSnapshot().micMuted, false);
  });

  test("decline ends an incoming call", () => {
    startIncomingCall(MAYA);
    declineCall();
    assert.equal(callStore.getSnapshot().state, "ended");
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
  });

  test("a second incoming call while active is dropped", () => {
    startIncomingCall(MAYA);
    acceptCall();
    startIncomingCall(JORDAN);
    assert.equal(callStore.getSnapshot().state, "active");
    assert.equal(callStore.getSnapshot().party, MAYA);
  });

  test("toggle-speaker flips through the store", () => {
    startOutgoingCall(MAYA);
    toggleCallSpeaker();
    assert.equal(callStore.getSnapshot().speakerMuted, true);
    toggleCallSpeaker();
    assert.equal(callStore.getSnapshot().speakerMuted, false);
  });

  test("connectCall connects an outgoing call (the other side picked up)", () => {
    startOutgoingCall(MAYA);
    connectCall();
    assert.equal(callStore.getSnapshot().state, "active");
    assert.equal(
      callStatusText(callStore.getSnapshot()),
      "Connected (555) 014-2343",
    );
  });

  test("duplicate connects and ends do not notify", () => {
    let notified = 0;
    const unsubscribe = callStore.subscribe(() => {
      notified++;
    });
    try {
      startOutgoingCall(MAYA);
      connectCall();
      assert.equal(notified, 2);
      connectCall(); // The second source saying the same thing.
      assert.equal(notified, 2);
      remoteEndCall();
      assert.equal(callStore.getSnapshot().state, "ended");
      assert.equal(notified, 3);
      remoteEndCall();
      assert.equal(notified, 3);
    } finally {
      unsubscribe();
    }
  });

  test("remoteEndCall ends an incoming call (the caller hung up)", () => {
    startIncomingCall(MAYA);
    remoteEndCall();
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("dismissCall hides the popup through the store, call stays live", () => {
    let notified = 0;
    const unsubscribe = callStore.subscribe(() => {
      notified++;
    });
    try {
      startOutgoingCall(MAYA);
      dismissCall();
      const snapshot = callStore.getSnapshot();
      assert.equal(snapshot.state, "outgoing");
      assert.equal(snapshot.party, MAYA);
      assert.equal(snapshot.dismissed, true);
      assert.equal(notified, 2);
      // A repeat dismiss is a no-op — no second notify, no
      // re-triggered exit slide.
      dismissCall();
      assert.equal(notified, 2);
      // The call still connects and ends normally while dismissed.
      connectCall();
      assert.equal(callStore.getSnapshot().state, "active");
      assert.equal(callStore.getSnapshot().dismissed, true);
      hangupCall();
      assert.equal(callStore.getSnapshot().state, "ended");
      resetCall();
      assert.equal(callStore.getSnapshot().state, "idle");
      assert.equal(callStore.getSnapshot().dismissed, false);
    } finally {
      unsubscribe();
    }
  });
});

describe("sync hangup (requestEndCallViaSync / resolveEndCallResult)", () => {
  beforeEach(() => {
    // The link wrapper needs the bridge marker (`isTauri`), and
    // the send needs an invoke that answers instead of rejecting.
    globalThis.window = { __TAURI_INTERNALS__: {} };
    coreStub.setInvokeImpl(() => undefined);
    coreStub.resetInvokeCalls();
  });

  afterEach(() => {
    // A leftover pending request (a failed test) must not hold
    // its 10s timer — or its single-flight slot — into the next
    // test. A no-op when nothing is pending.
    resolveEndCallResult(false, "failed");
    coreStub.resetInvokeImpl();
    coreStub.resetInvokeCalls();
    delete globalThis.window;
  });

  test("sends end_call_request and resolves ended on ok", async () => {
    const pending = requestEndCallViaSync();
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "end_call_request", args: undefined },
    ]);
    assert.equal(resolveEndCallResult(true), true);
    assert.equal(await pending, "ended");
  });

  test("permission_denied maps to the permission outcome", async () => {
    const pending = requestEndCallViaSync();
    assert.equal(resolveEndCallResult(false, "permission_denied"), true);
    assert.equal(await pending, "permission_denied");
  });

  test("no_call maps to the no-call outcome", async () => {
    const pending = requestEndCallViaSync();
    assert.equal(resolveEndCallResult(false, "no_call"), true);
    assert.equal(await pending, "no_call");
  });

  test("any other refusal maps to failed", async () => {
    const pending = requestEndCallViaSync();
    assert.equal(resolveEndCallResult(false, "failed"), true);
    assert.equal(await pending, "failed");
    // And a refusal with no error code at all.
    const pending2 = requestEndCallViaSync();
    assert.equal(resolveEndCallResult(false), true);
    assert.equal(await pending2, "failed");
  });

  test("single-flight: a second request returns the same promise", async () => {
    const first = requestEndCallViaSync();
    const second = requestEndCallViaSync();
    assert.equal(second, first);
    assert.equal(coreStub.getInvokeCalls().length, 1);
    assert.equal(resolveEndCallResult(true), true);
    assert.equal(await first, "ended");
    assert.equal(await second, "ended");
    // Once resolved, a new request sends a fresh frame.
    const third = requestEndCallViaSync();
    assert.notEqual(third, first);
    assert.equal(coreStub.getInvokeCalls().length, 2);
    assert.equal(resolveEndCallResult(true), true);
    assert.equal(await third, "ended");
  });

  test("a failed send resolves failed at once (no answer is coming)", async () => {
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "end_call_request") throw new Error("not connected");
      return undefined;
    });
    const outcome = await requestEndCallViaSync();
    assert.equal(outcome, "failed");
    // And no request is left pending — a later result is ignored.
    assert.equal(resolveEndCallResult(true), false);
  });

  test("a missing answer times out as failed (short override)", async () => {
    const outcome = await requestEndCallViaSync(10);
    assert.equal(outcome, "failed");
  });

  test("a late result with no pending request is ignored", () => {
    assert.equal(resolveEndCallResult(true), false);
    assert.equal(resolveEndCallResult(false, "permission_denied"), false);
  });
});
