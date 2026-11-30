/**
 * node:test for the Bluetooth HFP bridge in `src/lib/hfp.ts`: the
 * session status store, the `hfp-call-state` /
 * `hfp-status-changed` event wiring, the answer / decline / hangup
 * / mute actions (invoke first, store second), and the audio-device
 * routing. The stubbed `invoke` answers via `setInvokeImpl` (the
 * HFP commands resolve; `hfp_status` returns the canned session
 * state), and the stubbed `listen` delivers events via
 * `emitTauriEvent`. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/hfp.test.ts
 */
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  HFP_DISCONNECTED,
  answerIncomingCall,
  applyCallAudioDevices,
  declineIncomingCall,
  getHfpStatus,
  hangupActiveCall,
  initHfp,
  refreshHfpStatus,
  setHfpStatusForTests,
  shouldShowHeadsetNote,
  toggleCallMicRemote,
  toggleCallSpeakerRemote,
} = await import("../src/lib/hfp.ts");
const {
  callStore,
  connectCall,
  declineCall,
  hangupCall,
  resetCall,
  resolveEndCallResult,
  startIncomingCall,
  startOutgoingCall,
} = await import("../src/lib/calls.ts");
const {
  resetCallDeviceSelectionCache,
  setSelectedMic,
  setSelectedSpeaker,
} = await import("../src/lib/callDevices.ts");
const { setDiagnosticsEnabled } = await import("../src/lib/diag.ts");
const coreStub = await import("./stubs/tauri-api-core.mjs");
const eventStub = await import("./stubs/tauri-api-event.mjs");

const MAYA = {
  conversationId: "conv-maya",
  displayName: "Maya Chen",
  phoneNumber: "5550142343",
  avatar: null,
};

const CONNECTED = { available: true, connected: true, aec: false };

/** The canned `hfp_status` answer, per test. */
let cannedStatus = { ...HFP_DISCONNECTED };

/**
 * Fake a connected session: the canned `hfp_status` answer AND the
 * store. Both matter — opening a call UI re-queries the status, so
 * a canned disconnected answer would flip the store back down
 * mid-test.
 */
function connectHfp() {
  cannedStatus = { ...CONNECTED };
  setHfpStatusForTests({ ...CONNECTED });
}

/**
 * Invoke calls minus the diagnostics traffic: the HFP action tests
 * assert on the commands sent, and `refreshHfpStatus` logs every
 * query to `log_diag` (see `hfp.ts`), which would otherwise pollute
 * the exact-match assertions.
 */
function hfpInvokeCalls() {
  return coreStub
    .getInvokeCalls()
    .filter((call) => call.cmd !== "log_diag");
}

/** In-memory localStorage + the Tauri bridge marker, on a fake window. */
function installFakeWindow() {
  const store = new Map();
  globalThis.window = {
    __TAURI_INTERNALS__: {},
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, String(value));
      },
      removeItem: (key) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    },
  };
  return store;
}

/** Leave the shared call store idle (same shape as calls.test.ts). */
function resetCallStore() {
  declineCall();
  hangupCall();
  resetCall();
  assert.equal(callStore.getSnapshot().state, "idle");
}

describe("hfp bridge", () => {
  let teardownHfp = null;

  before(async () => {
    installFakeWindow();
    // Diagnostics default OFF since 1.0.0 — these tests exercise
    // the logging paths, so opt in explicitly.
    setDiagnosticsEnabled(true);
    cannedStatus = { ...CONNECTED };
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "hfp_status") return { ...cannedStatus };
      return undefined;
    });
    teardownHfp = await initHfp();
  });

  after(() => {
    teardownHfp?.();
    coreStub.resetInvokeImpl();
    coreStub.resetInvokeCalls();
    eventStub.resetTauriEventListeners();
    delete globalThis.window;
  });

  beforeEach(() => {
    coreStub.resetInvokeCalls();
    resetCallStore();
    resetCallDeviceSelectionCache();
    setSelectedMic("");
    setSelectedSpeaker("");
    coreStub.resetInvokeCalls();
    setHfpStatusForTests({ ...HFP_DISCONNECTED });
    cannedStatus = { ...HFP_DISCONNECTED };
  });

  afterEach(() => {
    resetCallStore();
    // A leftover pending sync hangup (a failed test) must not
    // hold its single-flight slot into the next test. A no-op
    // when nothing is pending.
    resolveEndCallResult(false, "failed");
  });

  test("init queries hfp_status and adopts the answer", () => {
    // initHfp ran in before() with the canned connected status —
    // beforeEach reset it to disconnected, so re-query here.
    cannedStatus = { ...CONNECTED };
    return refreshHfpStatus().then(() => {
      assert.deepEqual(getHfpStatus(), CONNECTED);
    });
  });

  test("a failed hfp_status query reads as disconnected", async () => {
    setHfpStatusForTests({ ...CONNECTED });
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "hfp_status") throw new Error("no hfp backend");
      return undefined;
    });
    try {
      await refreshHfpStatus();
      assert.deepEqual(getHfpStatus(), HFP_DISCONNECTED);
    } finally {
      coreStub.setInvokeImpl((cmd) => {
        if (cmd === "hfp_status") return { ...cannedStatus };
        return undefined;
      });
    }
  });

  test("refreshHfpStatus logs the queried status to diagnostics", async () => {
    cannedStatus = { ...CONNECTED };
    await refreshHfpStatus();
    const logged = coreStub
      .getInvokeCalls()
      .filter((call) => call.cmd === "log_diag");
    assert.equal(logged.length, 1);
    assert.equal(logged[0].args.level, "info");
    assert.match(logged[0].args.message, /available=true connected=true/);
  });

  test("a failed hfp_status query logs the failure to diagnostics", async () => {
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "hfp_status") throw new Error("no hfp backend");
      return undefined;
    });
    try {
      await refreshHfpStatus();
      const logged = coreStub
        .getInvokeCalls()
        .filter((call) => call.cmd === "log_diag");
      assert.equal(logged.length, 1);
      assert.equal(logged[0].args.level, "error");
      assert.match(logged[0].args.message, /hfp status query failed/);
    } finally {
      coreStub.setInvokeImpl((cmd) => {
        if (cmd === "hfp_status") return { ...cannedStatus };
        return undefined;
      });
    }
  });

  test("hfp-status-changed updates the store", () => {
    eventStub.emitTauriEvent("hfp-status-changed", { ...CONNECTED });
    assert.deepEqual(getHfpStatus(), CONNECTED);
    eventStub.emitTauriEvent("hfp-status-changed", {
      available: true,
      connected: false,
    });
    assert.deepEqual(getHfpStatus(), {
      available: true,
      connected: false,
      aec: false,
    });
  });

  test("hfp-status-changed with aec updates the store", () => {
    eventStub.emitTauriEvent("hfp-status-changed", {
      ...CONNECTED,
      aec: true,
    });
    assert.deepEqual(getHfpStatus(), { ...CONNECTED, aec: true });
    // An aec-only change still lands — the comparison must cover
    // aec, or the UI would never learn cancellation engaged.
    eventStub.emitTauriEvent("hfp-status-changed", { ...CONNECTED });
    assert.deepEqual(getHfpStatus(), CONNECTED);
  });

  test("a status answer without aec reads as no cancellation", async () => {
    cannedStatus = { available: true, connected: true };
    await refreshHfpStatus();
    assert.deepEqual(getHfpStatus(), CONNECTED);
  });

  test("the headset note shows only for a live call without AEC", () => {
    assert.equal(shouldShowHeadsetNote("active", true, false), true);
    assert.equal(shouldShowHeadsetNote("active", true, true), false);
    assert.equal(shouldShowHeadsetNote("active", false, false), false);
    assert.equal(shouldShowHeadsetNote("outgoing", true, false), false);
    assert.equal(shouldShowHeadsetNote("incoming", true, false), false);
    assert.equal(shouldShowHeadsetNote("idle", true, false), false);
    assert.equal(shouldShowHeadsetNote("ended", true, false), false);
  });

  test("a malformed status event reads as disconnected, never a crash", () => {
    setHfpStatusForTests({ ...CONNECTED });
    eventStub.emitTauriEvent("hfp-status-changed", "garbage");
    assert.deepEqual(getHfpStatus(), HFP_DISCONNECTED);
    eventStub.emitTauriEvent("hfp-status-changed", null);
    assert.deepEqual(getHfpStatus(), HFP_DISCONNECTED);
  });

  test("hfp-call-state active connects the call on screen", () => {
    startOutgoingCall(MAYA);
    eventStub.emitTauriEvent("hfp-call-state", { state: "active" });
    assert.equal(callStore.getSnapshot().state, "active");
  });

  test("hfp-call-state ended ends the call on screen", () => {
    startIncomingCall(MAYA);
    eventStub.emitTauriEvent("hfp-call-state", { state: "ended" });
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("hfp-call-state ringing alone shows nothing (no number attached)", () => {
    eventStub.emitTauriEvent("hfp-call-state", { state: "ringing" });
    assert.equal(callStore.getSnapshot().state, "idle");
    startIncomingCall(MAYA);
    eventStub.emitTauriEvent("hfp-call-state", { state: "ringing" });
    assert.equal(callStore.getSnapshot().state, "incoming");
  });

  test("duplicate hfp-call-state events are harmless", () => {
    startOutgoingCall(MAYA);
    let notified = 0;
    const unsubscribe = callStore.subscribe(() => {
      notified++;
    });
    try {
      eventStub.emitTauriEvent("hfp-call-state", { state: "active" });
      assert.equal(notified, 1);
      eventStub.emitTauriEvent("hfp-call-state", { state: "active" });
      assert.equal(notified, 1);
      eventStub.emitTauriEvent("hfp-call-state", { state: "ended" });
      assert.equal(notified, 2);
      eventStub.emitTauriEvent("hfp-call-state", { state: "ended" });
      assert.equal(notified, 2);
    } finally {
      unsubscribe();
    }
  });

  test("answer: connected invokes hfp_answer and goes active", async () => {
    connectHfp();
    startIncomingCall(MAYA);
    coreStub.resetInvokeCalls();
    assert.equal(await answerIncomingCall(), true);
    // Answering connects the call, stops the incoming ring, and the
    // call-active transition routes the (default) audio devices.
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "hfp_answer", args: undefined },
      { cmd: "stop_ringtone", args: undefined },
      {
        cmd: "hfp_set_audio_devices",
        args: { micId: null, speakerId: null },
      },
    ]);
    assert.equal(callStore.getSnapshot().state, "active");
  });

  test("answer: not connected does not attempt and stays incoming", async () => {
    startIncomingCall(MAYA);
    coreStub.resetInvokeCalls();
    assert.equal(await answerIncomingCall(), false);
    assert.deepEqual(hfpInvokeCalls(), []);
    assert.equal(callStore.getSnapshot().state, "incoming");
  });

  test("answer: a failed hfp_answer leaves the popup up for a retry", async () => {
    connectHfp();
    startIncomingCall(MAYA);
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "hfp_answer") throw new Error("at error");
      if (cmd === "hfp_status") return { ...cannedStatus };
      return undefined;
    });
    try {
      coreStub.resetInvokeCalls();
      assert.equal(await answerIncomingCall(), false);
      assert.equal(callStore.getSnapshot().state, "incoming");
    } finally {
      coreStub.setInvokeImpl((cmd) => {
        if (cmd === "hfp_status") return { ...cannedStatus };
        return undefined;
      });
    }
  });

  test("decline: connected invokes hfp_hangup and ends the call", async () => {
    connectHfp();
    startIncomingCall(MAYA);
    coreStub.resetInvokeCalls();
    assert.equal(await declineIncomingCall(), "ended");
    // Declining ends the call, which stops the incoming ring.
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "hfp_hangup", args: undefined },
      { cmd: "stop_ringtone", args: undefined },
    ]);
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("decline: a failed hfp_hangup leaves the call up", async () => {
    connectHfp();
    startIncomingCall(MAYA);
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "hfp_hangup") throw new Error("at error");
      if (cmd === "hfp_status") return { ...cannedStatus };
      return undefined;
    });
    try {
      coreStub.resetInvokeCalls();
      assert.equal(await declineIncomingCall(), "failed");
      assert.equal(callStore.getSnapshot().state, "incoming");
    } finally {
      coreStub.setInvokeImpl((cmd) => {
        if (cmd === "hfp_status") return { ...cannedStatus };
        return undefined;
      });
    }
  });

  test("decline: not connected falls back to the sync frame and ends the call", async () => {
    startIncomingCall(MAYA);
    coreStub.resetInvokeCalls();
    const declining = declineIncomingCall();
    // The frame left before the answer arrived — no HFP command.
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "end_call_request", args: undefined },
    ]);
    assert.equal(resolveEndCallResult(true), true);
    assert.equal(await declining, "ended");
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("decline: a refused sync decline leaves the call up", async () => {
    startIncomingCall(MAYA);
    const declining = declineIncomingCall();
    assert.equal(resolveEndCallResult(false, "failed"), true);
    assert.equal(await declining, "failed");
    assert.equal(callStore.getSnapshot().state, "incoming");
  });

  test("decline: a permission refusal reports permission_denied", async () => {
    startIncomingCall(MAYA);
    const declining = declineIncomingCall();
    assert.equal(resolveEndCallResult(false, "permission_denied"), true);
    assert.equal(await declining, "permission_denied");
    assert.equal(callStore.getSnapshot().state, "incoming");
  });

  test("decline: no_call ends the popup (nothing left to end)", async () => {
    startIncomingCall(MAYA);
    const declining = declineIncomingCall();
    assert.equal(resolveEndCallResult(false, "no_call"), true);
    assert.equal(await declining, "ended");
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("decline: a failed sync send reports failed and leaves the call up", async () => {
    startIncomingCall(MAYA);
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "end_call_request") throw new Error("not connected");
      if (cmd === "hfp_status") return { ...cannedStatus };
      return undefined;
    });
    try {
      coreStub.resetInvokeCalls();
      assert.equal(await declineIncomingCall(), "failed");
      assert.equal(callStore.getSnapshot().state, "incoming");
    } finally {
      coreStub.setInvokeImpl((cmd) => {
        if (cmd === "hfp_status") return { ...cannedStatus };
        return undefined;
      });
    }
  });

  test("hangup: connected invokes hfp_hangup and ends the call", async () => {
    connectHfp();
    startOutgoingCall(MAYA);
    connectCall();
    coreStub.resetInvokeCalls();
    assert.equal(await hangupActiveCall(), "ended");
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "hfp_hangup", args: undefined },
    ]);
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("hangup: dialing (not yet active) still invokes hfp_hangup", async () => {
    connectHfp();
    startOutgoingCall(MAYA);
    coreStub.resetInvokeCalls();
    assert.equal(await hangupActiveCall(), "ended");
    // Hanging up while dialing ends the call (outgoing dials ring
    // nothing, so no stop_ringtone here).
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "hfp_hangup", args: undefined },
    ]);
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("hangup: not connected falls back to the sync frame and ends the call", async () => {
    startOutgoingCall(MAYA);
    connectCall();
    coreStub.resetInvokeCalls();
    const hangingUp = hangupActiveCall();
    // The frame left before the answer arrived — no HFP command.
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "end_call_request", args: undefined },
    ]);
    assert.equal(resolveEndCallResult(true), true);
    assert.equal(await hangingUp, "ended");
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("hangup: a refused sync hangup leaves the call up", async () => {
    startOutgoingCall(MAYA);
    connectCall();
    const hangingUp = hangupActiveCall();
    assert.equal(resolveEndCallResult(false, "failed"), true);
    assert.equal(await hangingUp, "failed");
    assert.equal(callStore.getSnapshot().state, "active");
  });

  test("hangup: a permission refusal reports permission_denied", async () => {
    startOutgoingCall(MAYA);
    connectCall();
    const hangingUp = hangupActiveCall();
    assert.equal(resolveEndCallResult(false, "permission_denied"), true);
    assert.equal(await hangingUp, "permission_denied");
    assert.equal(callStore.getSnapshot().state, "active");
  });

  test("hangup: no_call ends the popup (nothing left to end)", async () => {
    startOutgoingCall(MAYA);
    connectCall();
    const hangingUp = hangupActiveCall();
    assert.equal(resolveEndCallResult(false, "no_call"), true);
    assert.equal(await hangingUp, "ended");
    assert.equal(callStore.getSnapshot().state, "ended");
  });

  test("hangup: a failed sync send reports failed and leaves the call up", async () => {
    startOutgoingCall(MAYA);
    connectCall();
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "end_call_request") throw new Error("not connected");
      if (cmd === "hfp_status") return { ...cannedStatus };
      return undefined;
    });
    try {
      coreStub.resetInvokeCalls();
      assert.equal(await hangupActiveCall(), "failed");
      assert.equal(callStore.getSnapshot().state, "active");
    } finally {
      coreStub.setInvokeImpl((cmd) => {
        if (cmd === "hfp_status") return { ...cannedStatus };
        return undefined;
      });
    }
  });

  test("hangup: a failed hfp_hangup leaves the call up", async () => {
    connectHfp();
    startOutgoingCall(MAYA);
    connectCall();
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "hfp_hangup") throw new Error("at error");
      if (cmd === "hfp_status") return { ...cannedStatus };
      return undefined;
    });
    try {
      coreStub.resetInvokeCalls();
      // The failure is reported ("failed"), not swallowed — the
      // popup shows a note so the user knows the tap registered.
      assert.equal(await hangupActiveCall(), "failed");
      assert.equal(callStore.getSnapshot().state, "active");
    } finally {
      coreStub.setInvokeImpl((cmd) => {
        if (cmd === "hfp_status") return { ...cannedStatus };
        return undefined;
      });
    }
  });

  test("mic mute: connected invokes hfp_set_muted and flips the store", async () => {
    connectHfp();
    startOutgoingCall(MAYA);
    coreStub.resetInvokeCalls();
    await toggleCallMicRemote();
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "hfp_set_muted", args: { muted: true } },
    ]);
    assert.equal(callStore.getSnapshot().micMuted, true);
    await toggleCallMicRemote();
    assert.equal(callStore.getSnapshot().micMuted, false);
    assert.deepEqual(hfpInvokeCalls()[1], {
      cmd: "hfp_set_muted",
      args: { muted: false },
    });
  });

  test("mic mute: not connected flips nothing and invokes nothing", async () => {
    startOutgoingCall(MAYA);
    coreStub.resetInvokeCalls();
    await toggleCallMicRemote();
    assert.deepEqual(hfpInvokeCalls(), []);
    assert.equal(callStore.getSnapshot().micMuted, false);
  });

  test("mic mute: a failed invoke leaves the store unflipped", async () => {
    connectHfp();
    startOutgoingCall(MAYA);
    coreStub.setInvokeImpl((cmd) => {
      if (cmd === "hfp_set_muted") throw new Error("at error");
      if (cmd === "hfp_status") return { ...cannedStatus };
      return undefined;
    });
    try {
      await toggleCallMicRemote();
      assert.equal(callStore.getSnapshot().micMuted, false);
    } finally {
      coreStub.setInvokeImpl((cmd) => {
        if (cmd === "hfp_status") return { ...cannedStatus };
        return undefined;
      });
    }
  });

  test("mic mute: a rapid double-tap serializes (no desync)", async () => {
    connectHfp();
    startOutgoingCall(MAYA);
    coreStub.resetInvokeCalls();
    await Promise.all([toggleCallMicRemote(), toggleCallMicRemote()]);
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "hfp_set_muted", args: { muted: true } },
      { cmd: "hfp_set_muted", args: { muted: false } },
    ]);
    assert.equal(callStore.getSnapshot().micMuted, false);
  });

  test("speaker mute: connected invokes hfp_set_speaker_muted", async () => {
    connectHfp();
    startOutgoingCall(MAYA);
    coreStub.resetInvokeCalls();
    await toggleCallSpeakerRemote();
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "hfp_set_speaker_muted", args: { muted: true } },
    ]);
    assert.equal(callStore.getSnapshot().speakerMuted, true);
  });

  test("a device pick routes to hfp_set_audio_devices (null = default)", async () => {
    connectHfp();
    coreStub.resetInvokeCalls();
    setSelectedMic("USB Headset Mic");
    // The selection subscription invokes synchronously on emit.
    assert.deepEqual(hfpInvokeCalls(), [
      {
        cmd: "hfp_set_audio_devices",
        args: { micId: "USB Headset Mic", speakerId: null },
      },
    ]);
    coreStub.resetInvokeCalls();
    setSelectedSpeaker("USB Headset");
    assert.deepEqual(hfpInvokeCalls(), [
      {
        cmd: "hfp_set_audio_devices",
        args: { micId: "USB Headset Mic", speakerId: "USB Headset" },
      },
    ]);
  });

  test("a device pick while disconnected routes nothing", () => {
    coreStub.resetInvokeCalls();
    setSelectedMic("USB Headset Mic");
    assert.deepEqual(hfpInvokeCalls(), []);
  });

  test("a call becoming active routes the current selection", () => {
    connectHfp();
    setSelectedMic("USB Headset Mic");
    startOutgoingCall(MAYA);
    coreStub.resetInvokeCalls();
    connectCall();
    // Connecting routes the devices (outgoing dials ring nothing —
    // no stop_ringtone here).
    assert.deepEqual(hfpInvokeCalls(), [
      {
        cmd: "hfp_set_audio_devices",
        args: { micId: "USB Headset Mic", speakerId: null },
      },
    ]);
  });

  test("HFP connecting mid-call routes the selection (made while down)", () => {
    // The pick happened while disconnected (routed nothing); the
    // session comes up while the call is active.
    setSelectedMic("USB Headset Mic");
    startOutgoingCall(MAYA);
    connectCall();
    coreStub.resetInvokeCalls();
    eventStub.emitTauriEvent("hfp-status-changed", { ...CONNECTED });
    assert.deepEqual(hfpInvokeCalls(), [
      {
        cmd: "hfp_set_audio_devices",
        args: { micId: "USB Headset Mic", speakerId: null },
      },
    ]);
  });

  test("HFP connecting with no call routes the stored selection", () => {
    // The pick happened while disconnected (routed nothing); the
    // session comes up with no call active. The Rust side must
    // hold the pick BEFORE the next call — routing only on the
    // call-active transition raced the AEC setup, and the engage
    // won with no pick stored.
    setSelectedMic("USB Headset Mic");
    coreStub.resetInvokeCalls();
    eventStub.emitTauriEvent("hfp-status-changed", { ...CONNECTED });
    assert.deepEqual(hfpInvokeCalls(), [
      {
        cmd: "hfp_set_audio_devices",
        args: { micId: "USB Headset Mic", speakerId: null },
      },
    ]);
  });

  test("a call UI opening re-queries hfp_status", () => {
    coreStub.resetInvokeCalls();
    startIncomingCall(MAYA);
    // The incoming transition starts the ring, then the UI re-queries status.
    assert.deepEqual(hfpInvokeCalls(), [
      { cmd: "start_ringtone", args: undefined },
      { cmd: "hfp_status", args: undefined },
    ]);
  });

  test("applyCallAudioDevices is a no-op without the bridge", async () => {
    delete globalThis.window;
    try {
      coreStub.resetInvokeCalls();
      await applyCallAudioDevices();
      assert.deepEqual(hfpInvokeCalls(), []);
      assert.equal(await answerIncomingCall(), false);
    } finally {
      installFakeWindow();
    }
  });
});
