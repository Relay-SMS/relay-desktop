/**
 * node:test for the call audio test in `src/lib/audioTest.ts`: the
 * `test_speaker` / `start_mic_test` / `stop_mic_test` invoke
 * wrappers (camelCase keys, null for the system default), the
 * `mic-test-level` / `mic-test-ended` event wiring, the level
 * normalization + label, and the test device label. The stubbed
 * `invoke` rejects by default (no bridge in node) but records
 * every call first, so the wrapper tests assert on the recorded
 * command name + argument keys; `setInvokeImpl` answers the
 * invokes where a test needs a resolve. The stubbed `listen`
 * delivers events via `emitTauriEvent`. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/audioTest.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AudioDevice } from "../src/lib/callDevices.ts";

const {
  MIC_TEST_ENDED_EVENT,
  MIC_TEST_LEVEL_EVENT,
  SPEAKER_TEST_BEEP_MS,
  micLevelLabel,
  normalizeMicTestEndedEvent,
  normalizeMicTestLevelEvent,
  onMicTestEnded,
  onMicTestLevel,
  startMicTest,
  stopMicTest,
  testDeviceLabel,
  testSpeaker,
} = await import("../src/lib/audioTest.ts");
const coreStub = await import("./stubs/tauri-api-core.mjs");
const eventStub = await import("./stubs/tauri-api-event.mjs");

const DEVICES: AudioDevice[] = [
  { id: "Built-in Microphone", name: "Built-in Microphone", isDefault: true },
  { id: "USB Headset Mic", name: "USB Headset Mic", isDefault: false },
];

/** Fake the Tauri webview so `isTauri()` passes. */
function installFakeWindow() {
  globalThis.window = { __TAURI_INTERNALS__: {} };
}

function removeFakeWindow() {
  delete (globalThis as { window?: unknown }).window;
}

describe("audio test wrappers", () => {
  beforeEach(() => {
    installFakeWindow();
    coreStub.resetInvokeCalls();
    coreStub.setInvokeImpl(() => undefined);
  });

  afterEach(() => {
    coreStub.resetInvokeImpl();
    coreStub.resetInvokeCalls();
    eventStub.resetTauriEventListeners();
    removeFakeWindow();
  });

  test("testSpeaker sends the speaker id with the camelCase key", async () => {
    await testSpeaker("USB Headset");
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "test_speaker", args: { speakerId: "USB Headset" } },
    ]);
  });

  test("testSpeaker sends null for the system default", async () => {
    await testSpeaker("");
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "test_speaker", args: { speakerId: null } },
    ]);
  });

  test("startMicTest sends the mic id with the camelCase key", async () => {
    await startMicTest("USB Headset Mic");
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "start_mic_test", args: { micId: "USB Headset Mic" } },
    ]);
  });

  test("startMicTest sends null for the system default", async () => {
    await startMicTest("");
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "start_mic_test", args: { micId: null } },
    ]);
  });

  test("stopMicTest sends no arguments", async () => {
    await stopMicTest();
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "stop_mic_test", args: undefined },
    ]);
  });

  test("a rejected invoke surfaces to the caller", async () => {
    coreStub.resetInvokeImpl();
    await assert.rejects(
      startMicTest("USB Headset Mic"),
      /not available in node tests/,
    );
    await assert.rejects(testSpeaker("USB Headset"), /not available/);
  });

  test("outside the desktop app the wrappers invoke nothing", async () => {
    removeFakeWindow();
    await testSpeaker("USB Headset");
    await startMicTest("USB Headset Mic");
    await stopMicTest();
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });

  test("the beep length matches the Rust beep", () => {
    assert.equal(SPEAKER_TEST_BEEP_MS, 1000);
  });
});

describe("mic-test-level events", () => {
  beforeEach(() => {
    installFakeWindow();
    coreStub.resetInvokeCalls();
  });

  afterEach(() => {
    coreStub.resetInvokeCalls();
    eventStub.resetTauriEventListeners();
    removeFakeWindow();
  });

  test("a level event reaches the handler as a number", async () => {
    const seen: number[] = [];
    const unlisten = await onMicTestLevel((level) => seen.push(level));
    eventStub.emitTauriEvent(MIC_TEST_LEVEL_EVENT, { level: 0.42 });
    eventStub.emitTauriEvent(MIC_TEST_LEVEL_EVENT, { level: 0.87 });
    assert.deepEqual(seen, [0.42, 0.87]);
    unlisten();
    eventStub.emitTauriEvent(MIC_TEST_LEVEL_EVENT, { level: 0.1 });
    assert.deepEqual(seen, [0.42, 0.87]);
  });

  test("a malformed level event reads as silence", async () => {
    const seen: number[] = [];
    await onMicTestLevel((level) => seen.push(level));
    eventStub.emitTauriEvent(MIC_TEST_LEVEL_EVENT, { level: "loud" });
    eventStub.emitTauriEvent(MIC_TEST_LEVEL_EVENT, null);
    assert.deepEqual(seen, [0, 0]);
  });

  test("outside the desktop app subscribing is a no-op", async () => {
    removeFakeWindow();
    const seen: number[] = [];
    const unlisten = await onMicTestLevel((level) => seen.push(level));
    unlisten();
    eventStub.emitTauriEvent(MIC_TEST_LEVEL_EVENT, { level: 0.9 });
    assert.deepEqual(seen, []);
  });
});

describe("mic-test-ended events", () => {
  beforeEach(() => {
    installFakeWindow();
  });

  afterEach(() => {
    eventStub.resetTauriEventListeners();
    removeFakeWindow();
  });

  test("an ended event reaches the handler with its reason", async () => {
    const seen: string[] = [];
    const unlisten = await onMicTestEnded((reason) => seen.push(reason));
    eventStub.emitTauriEvent(MIC_TEST_ENDED_EVENT, {
      reason: "the microphone stopped responding",
    });
    assert.deepEqual(seen, ["the microphone stopped responding"]);
    unlisten();
    eventStub.emitTauriEvent(MIC_TEST_ENDED_EVENT, { reason: "again" });
    assert.deepEqual(seen, ["the microphone stopped responding"]);
  });

  test("a reason-less ended event gets the default sentence", async () => {
    const seen: string[] = [];
    await onMicTestEnded((reason) => seen.push(reason));
    eventStub.emitTauriEvent(MIC_TEST_ENDED_EVENT, {});
    assert.deepEqual(seen, ["The microphone test stopped."]);
  });
});

describe("normalizeMicTestLevelEvent", () => {
  test("a level in range passes through", () => {
    assert.equal(normalizeMicTestLevelEvent({ level: 0.5 }), 0.5);
    assert.equal(normalizeMicTestLevelEvent({ level: 0 }), 0);
    assert.equal(normalizeMicTestLevelEvent({ level: 1 }), 1);
  });

  test("a bare number is a level too", () => {
    assert.equal(normalizeMicTestLevelEvent(0.25), 0.25);
  });

  test("out-of-range levels clamp", () => {
    assert.equal(normalizeMicTestLevelEvent({ level: 1.4 }), 1);
    assert.equal(normalizeMicTestLevelEvent({ level: -0.2 }), 0);
  });

  test("a malformed payload reads as silence", () => {
    assert.equal(normalizeMicTestLevelEvent(null), 0);
    assert.equal(normalizeMicTestLevelEvent(undefined), 0);
    assert.equal(normalizeMicTestLevelEvent({}), 0);
    assert.equal(normalizeMicTestLevelEvent({ level: "loud" }), 0);
    assert.equal(normalizeMicTestLevelEvent({ level: Number.NaN }), 0);
  });
});

describe("normalizeMicTestEndedEvent", () => {
  test("a reason passes through", () => {
    assert.equal(
      normalizeMicTestEndedEvent({
        reason: "the microphone stopped responding",
      }),
      "the microphone stopped responding",
    );
  });

  test("a missing or empty reason gets the default sentence", () => {
    assert.equal(
      normalizeMicTestEndedEvent({}),
      "The microphone test stopped.",
    );
    assert.equal(
      normalizeMicTestEndedEvent({ reason: "" }),
      "The microphone test stopped.",
    );
    assert.equal(
      normalizeMicTestEndedEvent(null),
      "The microphone test stopped.",
    );
  });
});

describe("micLevelLabel", () => {
  test("silence below 0.05, quiet below 0.3", () => {
    assert.equal(micLevelLabel(0), "Silent");
    assert.equal(micLevelLabel(0.05), "Silent");
    assert.equal(micLevelLabel(0.06), "Quiet");
    assert.equal(micLevelLabel(0.29), "Quiet");
  });

  test("good below 0.75, loud at and above it", () => {
    assert.equal(micLevelLabel(0.3), "Good");
    assert.equal(micLevelLabel(0.63), "Good");
    assert.equal(micLevelLabel(0.74), "Good");
    assert.equal(micLevelLabel(0.75), "Loud");
    assert.equal(micLevelLabel(1), "Loud");
  });
});

describe("testDeviceLabel", () => {
  test("the default pick reads as System default", () => {
    assert.equal(testDeviceLabel(DEVICES, ""), "System default");
  });

  test("a listed pick reads as its name", () => {
    assert.equal(
      testDeviceLabel(DEVICES, "USB Headset Mic"),
      "USB Headset Mic",
    );
  });

  test("an unplugged pick reads as not connected", () => {
    assert.equal(
      testDeviceLabel(DEVICES, "Gone Microphone"),
      "Selected device (not connected)",
    );
  });
});
