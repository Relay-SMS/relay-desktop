/**
 * node:test for the call audio devices in `src/lib/callDevices.ts`:
 * the `list_audio_devices` invoke wrapper, the dropdown options,
 * and the persisted mic/speaker selection store. The stubbed
 * `invoke` rejects (no bridge in node), but it records every call
 * first, so the tests assert on the recorded command name. Run with
 * plain node (no test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/callDevices.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AudioDevice } from "../src/lib/callDevices.ts";

const {
  audioDeviceOptions,
  callDeviceStore,
  listAudioDevices,
  migrateStoredSelection,
  resetCallDeviceSelectionCache,
  setSelectedMic,
  setSelectedSpeaker,
} = await import("../src/lib/callDevices.ts");
const coreStub = await import("./stubs/tauri-api-core.mjs");

const DEVICES: AudioDevice[] = [
  { id: "Built-in Microphone", name: "Built-in Microphone", isDefault: true },
  { id: "USB Headset Mic", name: "USB Headset Mic", isDefault: false },
];

/** In-memory localStorage, installed on a fake `window`. */
function installFakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  globalThis.window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    },
  };
  return store;
}

function removeFakeWindow() {
  delete (globalThis as { window?: unknown }).window;
}

describe("audioDeviceOptions", () => {
  test("an empty list offers only System default", () => {
    assert.deepEqual(audioDeviceOptions([], ""), [
      { value: "", label: "System default" },
    ]);
  });

  test("devices follow, with the OS default marked", () => {
    assert.deepEqual(audioDeviceOptions(DEVICES, ""), [
      { value: "", label: "System default" },
      {
        value: "Built-in Microphone",
        label: "Built-in Microphone (Default)",
      },
      { value: "USB Headset Mic", label: "USB Headset Mic" },
    ]);
  });

  test("a selected id that is listed adds no extra option", () => {
    const options = audioDeviceOptions(DEVICES, "USB Headset Mic");
    assert.equal(options.length, 3);
    assert.ok(
      options.some((option) => option.value === "USB Headset Mic"),
    );
  });

  test("a selected id that is missing stays as not connected", () => {
    const options = audioDeviceOptions(DEVICES, "Old USB Mic");
    assert.deepEqual(options[options.length - 1], {
      value: "Old USB Mic",
      label: "Selected device (not connected)",
    });
  });
});

describe("call device selection store", () => {
  beforeEach(() => {
    installFakeStorage();
    resetCallDeviceSelectionCache();
  });

  afterEach(() => {
    removeFakeWindow();
  });

  test("defaults to the system default on both sides", () => {
    assert.deepEqual(callDeviceStore.getSnapshot(), {
      micId: "",
      speakerId: "",
    });
  });

  test("setSelectedMic persists and is reflected in the snapshot", () => {
    const store = installFakeStorage();
    resetCallDeviceSelectionCache();
    setSelectedMic("USB Headset Mic");
    assert.equal(callDeviceStore.getSnapshot().micId, "USB Headset Mic");
    assert.equal(callDeviceStore.getSnapshot().speakerId, "");
    assert.equal(store.get("relay.call.micId"), '"USB Headset Mic"');
  });

  test("setSelectedSpeaker persists and is reflected in the snapshot", () => {
    const store = installFakeStorage();
    resetCallDeviceSelectionCache();
    setSelectedSpeaker("USB Headset");
    assert.equal(callDeviceStore.getSnapshot().speakerId, "USB Headset");
    assert.equal(store.get("relay.call.speakerId"), '"USB Headset"');
  });

  test("loads persisted ids from storage", () => {
    installFakeStorage({
      "relay.call.micId": '"USB Headset Mic"',
      "relay.call.speakerId": '"USB Headset"',
    });
    resetCallDeviceSelectionCache();
    assert.deepEqual(callDeviceStore.getSnapshot(), {
      micId: "USB Headset Mic",
      speakerId: "USB Headset",
    });
  });

  test("a corrupt stored value falls back to System default", () => {
    installFakeStorage({
      "relay.call.micId": "42",
      "relay.call.speakerId": "not-json",
    });
    resetCallDeviceSelectionCache();
    assert.deepEqual(callDeviceStore.getSnapshot(), {
      micId: "",
      speakerId: "",
    });
  });

  test("subscribers are notified on change, not on a same-value set", () => {
    let notified = 0;
    const unsubscribe = callDeviceStore.subscribe(() => {
      notified++;
    });
    try {
      setSelectedMic("USB Headset Mic");
      assert.equal(notified, 1);
      setSelectedMic("USB Headset Mic");
      assert.equal(notified, 1);
      setSelectedSpeaker("USB Headset");
      assert.equal(notified, 2);
    } finally {
      unsubscribe();
    }
  });

  test("unsubscribe stops notifications", () => {
    let notified = 0;
    const unsubscribe = callDeviceStore.subscribe(() => {
      notified++;
    });
    unsubscribe();
    setSelectedMic("USB Headset Mic");
    assert.equal(notified, 0);
  });
});

describe("listAudioDevices", () => {
  beforeEach(() => {
    coreStub.resetInvokeCalls();
  });

  afterEach(() => {
    removeFakeWindow();
  });

  test("without a Tauri bridge returns empty lists and never invokes", async () => {
    removeFakeWindow();
    assert.deepEqual(await listAudioDevices(), {
      inputs: [],
      outputs: [],
    });
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });

  test("with a bridge invokes list_audio_devices and fails soft on error", async () => {
    // The stubbed invoke rejects (no bridge in node) — the wrapper
    // must still return empty lists, not throw.
    globalThis.window = { __TAURI_INTERNALS__: {} };
    assert.deepEqual(await listAudioDevices(), {
      inputs: [],
      outputs: [],
    });
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "list_audio_devices", args: undefined },
    ]);
  });
});

describe("migrateStoredSelection", () => {
  const WEBMIC_NODE =
    "alsa_input.usb-JIAYZMicro_WebMic_HD_Pro_iAP_Interface-00.analog-stereo";
  const PIPEWIRE_LIST = {
    inputs: [
      {
        id: WEBMIC_NODE,
        name: "WebMic HD Pro Analog Stereo",
        isDefault: false,
      },
      {
        id: "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback",
        name: "USB Audio Device Mono",
        isDefault: true,
      },
    ],
    outputs: [
      {
        id: "alsa_output.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.analog-stereo",
        name: "USB Audio Device Analog Stereo",
        isDefault: true,
      },
    ],
  };

  /** Fake storage + the Tauri bridge marker (the resolve invoke
   * needs the bridge; plain `installFakeStorage` has none). */
  function installBridgeStorage(initial: Record<string, string> = {}) {
    const store = installFakeStorage(initial);
    (globalThis.window as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    return store;
  }

  beforeEach(() => {
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    resetCallDeviceSelectionCache();
  });

  afterEach(() => {
    coreStub.resetInvokeImpl();
    removeFakeWindow();
  });

  test("adopts the resolved node for a stored cpal pick not in the list", async () => {
    const store = installBridgeStorage({
      "relay.call.micId": '"WebMic HD Pro"',
    });
    resetCallDeviceSelectionCache();
    coreStub.setInvokeImpl(() => WEBMIC_NODE);
    await migrateStoredSelection(PIPEWIRE_LIST);
    assert.equal(callDeviceStore.getSnapshot().micId, WEBMIC_NODE);
    assert.equal(store.get("relay.call.micId"), `"${WEBMIC_NODE}"`);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "resolve_audio_pick",
        args: { name: "WebMic HD Pro", input: true },
      },
    ]);
  });

  test("leaves an unresolvable pick alone", async () => {
    installBridgeStorage({ "relay.call.micId": '"Gone Mic"' });
    resetCallDeviceSelectionCache();
    coreStub.setInvokeImpl(() => null);
    await migrateStoredSelection(PIPEWIRE_LIST);
    assert.equal(callDeviceStore.getSnapshot().micId, "Gone Mic");
  });

  test("never resolves a pick that is already in the list", async () => {
    installBridgeStorage({ "relay.call.micId": `"${WEBMIC_NODE}"` });
    resetCallDeviceSelectionCache();
    await migrateStoredSelection(PIPEWIRE_LIST);
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });

  test("migrates the speaker side with input:false", async () => {
    installBridgeStorage({ "relay.call.speakerId": '"USB Audio Device"' });
    resetCallDeviceSelectionCache();
    coreStub.setInvokeImpl(
      () =>
        "alsa_output.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.analog-stereo",
    );
    await migrateStoredSelection(PIPEWIRE_LIST);
    assert.equal(
      callDeviceStore.getSnapshot().speakerId,
      "alsa_output.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.analog-stereo",
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "resolve_audio_pick",
        args: { name: "USB Audio Device", input: false },
      },
    ]);
  });
});
