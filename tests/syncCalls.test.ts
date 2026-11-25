/**
 * node:test for the live-calling frames in `src/lib/sync.ts`: the
 * `incoming_call` / `call_state` / `dial_result` /
 * `end_call_result` frames drive the call store, `onIncomingCall`
 * fires exactly once per incoming call (the OS-notification hook),
 * and `dialCall` dials over Wi-Fi first with the HFP fallback.
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched), and the HFP side is driven through the
 * test-only status setter + the stubbed `invoke`. Run with plain
 * node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncCalls.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { SyncEngine } = await import("../src/lib/sync.ts");
const {
  callStore,
  declineCall,
  hangupCall,
  requestEndCallViaSync,
  resetCall,
  resolveEndCallResult,
  startIncomingCall,
  startOutgoingCall,
} = await import("../src/lib/calls.ts");
const { setHfpStatusForTests } = await import("../src/lib/hfp.ts");
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const coreStub = await import("./stubs/tauri-api-core.mjs");

const HUB_ID = "hub-1";
const HUB_B = "hub-b";
const MAYA_NUMBER = "+15550142343";
const JORDAN_NUMBER = "+442079460958";

const MAYA_PARTY = {
  conversationId: "conv-maya",
  displayName: "Maya Chen",
  phoneNumber: MAYA_NUMBER,
  avatar: null,
};

function makeCallbacks(dialFailures, incomingCalls) {
  const noop = () => {};
  return {
    onSyncUi: noop,
    onConversations: noop,
    onMessages: noop,
    onThreadMessages: noop,
    onConversationUpsert: noop,
    onConversationDeleted: noop,
    onConversationCreated: noop,
    onConversationCreateFailed: noop,
    onMessageNew: noop,
    onMessageUpdated: noop,
    onConversationRead: noop,
    onOptimisticMessage: noop,
    onSendReconciled: noop,
    onSendFailed: noop,
    onActionReverted: noop,
    onCategoryMutes: noop,
    onScheduleConfirmed: noop,
    onScheduleFailed: noop,
    onScheduleFired: noop,
    onScheduleCancelled: noop,
    onScheduleCancelFailed: noop,
    onAttachmentReady: noop,
    onAttachmentProgress: noop,
    onAttachmentFailed: noop,
    onAttachmentEmpty: noop,
    onContactsChanged: noop,
    onContactPhotoFailed: noop,
    onContactPhotoSaved: noop,
    onIncomingCall: (party) => incomingCalls.push(party),
    onCallDialFailed: (info) => dialFailures.push(info),
  };
}

/** First connect + an empty sync run, leaving the engine `live`. */
async function driveToLive(engine, hubId = HUB_ID) {
  await engine.handleConnection({ state: "connected", hub_id: hubId });
  await linkStub.emitSyncMessage({
    type: "sync_started",
    mode: "full",
    total_messages: 0,
    hub_is_default_sms: true,
  });
  await linkStub.emitSyncMessage({ type: "sync_complete" });
}

/** Seed one contact (Maya Chen) via a `contacts` snapshot frame. */
async function seedMayaContact() {
  await linkStub.emitSyncMessage({
    type: "contacts",
    contacts: [
      {
        display_name: "Maya Chen",
        phones: [MAYA_NUMBER],
        has_photo: false,
      },
    ],
    has_more: false,
  });
}

/** Leave the shared call store idle (same shape as calls.test.ts). */
function resetCallStore() {
  declineCall();
  hangupCall();
  resetCall();
  assert.equal(callStore.getSnapshot().state, "idle");
}

describe("call frames", () => {
  let engine;
  let dialFailures;
  let incomingCalls;

  beforeEach(async () => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    resetCallStore();
    setHfpStatusForTests({ available: false, connected: false, aec: false });
    // The HFP fallback needs the bridge marker (`isTauri`); the
    // engine paths under test never touch the bridge themselves.
    globalThis.window = { __TAURI_INTERNALS__: {} };
    dialFailures = [];
    incomingCalls = [];
    engine = new SyncEngine(makeCallbacks(dialFailures, incomingCalls));
    await engine.init();
    await driveToLive(engine);
  });

  afterEach(() => {
    engine.dispose();
    resetCallStore();
    // A leftover pending sync hangup (a failed test) must not
    // hold its single-flight slot into the next test. A no-op
    // when nothing is pending.
    resolveEndCallResult(false, "failed");
    delete globalThis.window;
    coreStub.resetInvokeImpl();
  });

  test("incoming_call shows the popup with the contact name", async () => {
    await seedMayaContact();
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    const snapshot = callStore.getSnapshot();
    assert.equal(snapshot.state, "incoming");
    assert.equal(snapshot.party.displayName, "Maya Chen");
    assert.equal(snapshot.party.phoneNumber, MAYA_NUMBER);
    assert.equal(snapshot.party.conversationId, null);
  });

  test("incoming_call for an unknown number shows the formatted number", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    const snapshot = callStore.getSnapshot();
    assert.equal(snapshot.state, "incoming");
    assert.equal(snapshot.party.displayName, "+1 (555) 014-2343");
  });

  test("incoming_call with no number is ignored", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: "",
      timestamp: Date.now(),
    });
    assert.equal(callStore.getSnapshot().state, "idle");
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      timestamp: Date.now(),
    });
    assert.equal(callStore.getSnapshot().state, "idle");
  });

  test("a second incoming call while one is live is dropped", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: JORDAN_NUMBER,
      timestamp: Date.now(),
    });
    assert.equal(callStore.getSnapshot().state, "incoming");
    assert.equal(callStore.getSnapshot().party.phoneNumber, MAYA_NUMBER);
  });

  test("incoming_call fires onIncomingCall once with the resolved party", async () => {
    await seedMayaContact();
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    assert.equal(incomingCalls.length, 1);
    assert.equal(incomingCalls[0].displayName, "Maya Chen");
    assert.equal(incomingCalls[0].phoneNumber, MAYA_NUMBER);
    assert.equal(incomingCalls[0].conversationId, null);
  });

  test("a repeat incoming_call frame does not fire onIncomingCall again", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    assert.equal(incomingCalls.length, 1);
  });

  test("a second incoming call while one is live does not fire onIncomingCall", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: JORDAN_NUMBER,
      timestamp: Date.now(),
    });
    assert.equal(incomingCalls.length, 1);
    assert.equal(incomingCalls[0].phoneNumber, MAYA_NUMBER);
  });

  test("incoming_call with no number does not fire onIncomingCall", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: "",
      timestamp: Date.now(),
    });
    assert.equal(incomingCalls.length, 0);
  });

  test("a new call after the first ends fires onIncomingCall again", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "ended",
      number: MAYA_NUMBER,
    });
    assert.equal(callStore.getSnapshot().state, "ended");
    resetCall();
    assert.equal(callStore.getSnapshot().state, "idle");
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: JORDAN_NUMBER,
      timestamp: Date.now(),
    });
    assert.equal(incomingCalls.length, 2);
    assert.equal(incomingCalls[1].phoneNumber, JORDAN_NUMBER);
  });

  test("call_state active connects the incoming call", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "active",
      number: MAYA_NUMBER,
    });
    assert.equal(callStore.getSnapshot().state, "active");
  });

  test("call_state ended ends the call", async () => {
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "ended",
      number: MAYA_NUMBER,
    });
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("call_state ringing changes nothing", async () => {
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "ringing",
      number: MAYA_NUMBER,
    });
    assert.equal(callStore.getSnapshot().state, "outgoing");
  });

  test("call_state dialing changes nothing while Bluetooth is connected", async () => {
    // The phone went off-hook on our dial — but with Bluetooth the
    // true answer comes from the HFP `active` event, so the popup
    // stays "Calling" until the person picks up.
    setHfpStatusForTests({ available: true, connected: true, aec: false });
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "dialing",
      number: "",
    });
    assert.equal(callStore.getSnapshot().state, "outgoing");
  });

  test("call_state dialing leaves the outgoing call on Calling without Bluetooth", async () => {
    // No answer signal exists without Bluetooth — the popup stays
    // "Calling" until the call ends rather than claiming
    // "Connected" for a call that may still be ringing.
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "dialing",
      number: "",
    });
    assert.equal(callStore.getSnapshot().state, "outgoing");
  });

  test("call_state dialing is ignored for an incoming call", async () => {
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "dialing",
      number: MAYA_NUMBER,
    });
    assert.equal(callStore.getSnapshot().state, "incoming");
  });

  test("call_state for another number is ignored (stale frame)", async () => {
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "ended",
      number: JORDAN_NUMBER,
    });
    assert.equal(callStore.getSnapshot().state, "outgoing");
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "active",
      number: JORDAN_NUMBER,
    });
    assert.equal(callStore.getSnapshot().state, "outgoing");
  });

  test("call_state matches across number formats (normalized)", async () => {
    // The desktop dialed the bare NANP digits; the phone reports
    // the same number with the country code.
    startOutgoingCall({ ...MAYA_PARTY, phoneNumber: "5550142343" });
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "active",
      number: MAYA_NUMBER,
    });
    assert.equal(callStore.getSnapshot().state, "active");
  });

  test("call_state with no number connects the outgoing call", async () => {
    // The phone reports no number for outgoing calls, so the
    // `call_state` frames for a dialed call carry "" — they still
    // belong to the call on screen.
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "active",
      number: "",
    });
    assert.equal(callStore.getSnapshot().state, "active");
  });

  test("call_state with no number ends the outgoing call", async () => {
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "ended",
      number: "",
    });
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("call_state with no number is ignored for an incoming call", async () => {
    // The on-screen call has a number, so an empty-number frame
    // can't be about it — the stale-frame protection holds.
    await linkStub.emitSyncMessage({
      type: "incoming_call",
      number: MAYA_NUMBER,
      timestamp: Date.now(),
    });
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "ended",
      number: "",
    });
    assert.equal(callStore.getSnapshot().state, "incoming");
    await linkStub.emitSyncMessage({
      type: "call_state",
      state: "active",
      number: "",
    });
    assert.equal(callStore.getSnapshot().state, "incoming");
  });

  test("duplicate call_state frames do not re-notify", async () => {
    startOutgoingCall(MAYA_PARTY);
    let notified = 0;
    const unsubscribe = callStore.subscribe(() => {
      notified++;
    });
    try {
      await linkStub.emitSyncMessage({
        type: "call_state",
        state: "active",
        number: MAYA_NUMBER,
      });
      assert.equal(notified, 1);
      await linkStub.emitSyncMessage({
        type: "call_state",
        state: "active",
        number: MAYA_NUMBER,
      });
      assert.equal(notified, 1);
      await linkStub.emitSyncMessage({
        type: "call_state",
        state: "ended",
        number: MAYA_NUMBER,
      });
      assert.equal(notified, 2);
      await linkStub.emitSyncMessage({
        type: "call_state",
        state: "ended",
        number: MAYA_NUMBER,
      });
      assert.equal(notified, 2);
    } finally {
      unsubscribe();
    }
  });

  test("dial_result ok=false ends the outgoing UI with a failure", async () => {
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({
      type: "dial_result",
      ok: false,
      error: "no_service",
    });
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.equal(dialFailures.length, 1);
    assert.match(dialFailures[0].message, /Couldn't place the call/);
  });

  test("dial_result ok=true leaves the outgoing call ringing", async () => {
    startOutgoingCall(MAYA_PARTY);
    await linkStub.emitSyncMessage({ type: "dial_result", ok: true });
    assert.equal(callStore.getSnapshot().state, "outgoing");
    assert.equal(dialFailures.length, 0);
  });

  test("a late dial_result for a hung-up call is ignored", async () => {
    await linkStub.emitSyncMessage({
      type: "dial_result",
      ok: false,
      error: "no_service",
    });
    assert.equal(callStore.getSnapshot().state, "idle");
    assert.equal(dialFailures.length, 0);
  });

  test("end_call_result ok=true resolves the pending hangup as ended", async () => {
    // The sync hangup sends over the real link wrapper (the
    // engine's `./link` stub is only for `sync.ts` itself), so
    // the invoke needs an answering impl instead of the default
    // reject — otherwise the send fails at once.
    coreStub.setInvokeImpl(() => undefined);
    const pending = requestEndCallViaSync();
    await linkStub.emitSyncMessage({ type: "end_call_result", ok: true });
    assert.equal(await pending, "ended");
  });

  test("end_call_result permission_denied resolves the pending hangup", async () => {
    coreStub.setInvokeImpl(() => undefined);
    const pending = requestEndCallViaSync();
    await linkStub.emitSyncMessage({
      type: "end_call_result",
      ok: false,
      error: "permission_denied",
    });
    assert.equal(await pending, "permission_denied");
  });

  test("end_call_result no_call resolves the pending hangup", async () => {
    coreStub.setInvokeImpl(() => undefined);
    const pending = requestEndCallViaSync();
    await linkStub.emitSyncMessage({
      type: "end_call_result",
      ok: false,
      error: "no_call",
    });
    assert.equal(await pending, "no_call");
  });

  test("end_call_result ok=false without an error code resolves failed", async () => {
    coreStub.setInvokeImpl(() => undefined);
    const pending = requestEndCallViaSync();
    await linkStub.emitSyncMessage({ type: "end_call_result", ok: false });
    assert.equal(await pending, "failed");
  });

  test("a late end_call_result with no pending hangup is ignored", async () => {
    await linkStub.emitSyncMessage({ type: "end_call_result", ok: true });
    await linkStub.emitSyncMessage({
      type: "end_call_result",
      ok: false,
      error: "permission_denied",
    });
    assert.equal(callStore.getSnapshot().state, "idle");
  });

  test("dialCall sends dial_request over Wi-Fi and stays ringing", async () => {
    await engine.dialCall(MAYA_PARTY);
    assert.deepEqual(linkStub.getDialRequestCalls(), [
      { number: MAYA_NUMBER },
    ]);
    // Entering `outgoing` rings nothing — the phone's dialing
    // tone plays over Bluetooth.
    assert.deepEqual(coreStub.getInvokeCalls(), []);
    assert.equal(callStore.getSnapshot().state, "outgoing");
    assert.equal(dialFailures.length, 0);
  });

  test("dialCall falls back to hfp_dial when Wi-Fi fails and HFP is up", async () => {
    setHfpStatusForTests({ available: true, connected: true, aec: false });
    coreStub.setInvokeImpl(() => undefined);
    linkStub.failNextDialRequest();
    await engine.dialCall(MAYA_PARTY);
    assert.deepEqual(linkStub.getDialRequestCalls(), [
      { number: MAYA_NUMBER },
    ]);
    // Entering `outgoing` rings nothing; the HFP dial follows.
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "hfp_dial", args: { number: MAYA_NUMBER } },
    ]);
    assert.equal(callStore.getSnapshot().state, "outgoing");
    assert.equal(dialFailures.length, 0);
  });

  test("dialCall fails when Wi-Fi fails and HFP is down", async () => {
    linkStub.failNextDialRequest();
    await engine.dialCall(MAYA_PARTY);
    // The dial rings nothing (outgoing) and fails (ended), so no
    // ringtone commands fire at all.
    assert.deepEqual(coreStub.getInvokeCalls(), []);
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.equal(dialFailures.length, 1);
    assert.match(dialFailures[0].message, /Couldn't place the call/);
  });

  test("dialCall fails when both Wi-Fi and the HFP dial fail", async () => {
    setHfpStatusForTests({ available: true, connected: true, aec: false });
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "hfp_dial") throw new Error("no hfp session");
      return undefined;
    });
    linkStub.failNextDialRequest();
    await engine.dialCall(MAYA_PARTY);
    assert.equal(callStore.getSnapshot().state, "ended");
    assert.equal(dialFailures.length, 1);
  });

  test("dialCall while a call is live is a no-op", async () => {
    startIncomingCall(MAYA_PARTY);
    await engine.dialCall({
      conversationId: null,
      displayName: "Jordan Lee",
      phoneNumber: JORDAN_NUMBER,
      avatar: null,
    });
    assert.deepEqual(linkStub.getDialRequestCalls(), []);
    assert.equal(callStore.getSnapshot().state, "incoming");
    assert.equal(callStore.getSnapshot().party.phoneNumber, MAYA_NUMBER);
  });

  test("a hub change ends a live call", async () => {
    startIncomingCall(MAYA_PARTY);
    await engine.handleConnection({ state: "connected", hub_id: HUB_B });
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("a disconnect does NOT end the call (HFP may still control it)", async () => {
    startIncomingCall(MAYA_PARTY);
    await engine.handleConnection({ state: "disconnected" });
    assert.equal(callStore.getSnapshot().state, "incoming");
  });
});
