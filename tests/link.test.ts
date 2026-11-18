/**
 * node:test for the `src/lib/link.ts` command wrappers: the invoke
 * command names and argument keys are the shared contract with the
 * Rust side, and Tauri v2 wants camelCase keys for snake_case Rust
 * parameters — a wrong key fails instantly with "missing required
 * key" and the command never runs (seen on device 2026-11-13). The
 * stubbed `invoke` rejects (no bridge in node), but it records every
 * call first, so the tests assert on the recorded command + args.
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/link.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  connectToPhone,
  dialRequest,
  disconnectFromPhone,
  forgetPhone,
  hfpAnswer,
  hfpDial,
  hfpHangup,
  hfpSetAudioDevices,
  hfpSetMuted,
  hfpSetSpeakerMuted,
  hfpStatus,
  isTauri,
  LinkUnavailableError,
} = await import("../src/lib/link.ts");
const coreStub = await import("./stubs/tauri-api-core.mjs");

/** Fake the Tauri webview so `isTauri()` passes. */
function installFakeBridge() {
  globalThis.window = { __TAURI_INTERNALS__: {} };
}

function removeFakeBridge() {
  delete globalThis.window;
}

describe("link wrappers", () => {
  beforeEach(() => {
    coreStub.resetInvokeCalls();
    installFakeBridge();
  });

  afterEach(() => {
    removeFakeBridge();
  });

  test("connect passes the hub id as camelCase hubId", async () => {
    // The invoke itself rejects (no bridge) — the recorded call is
    // what matters: the backend keys the TLS pin by the hub id.
    await assert.rejects(
      connectToPhone("192.168.1.5", 47831, "hub-1"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "connect_to_phone",
        args: { host: "192.168.1.5", port: 47831, hubId: "hub-1" },
      },
    ]);
  });

  test("forget passes the hub id as camelCase hubId", async () => {
    await assert.rejects(
      forgetPhone("hub-1"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "forget_phone", args: { hubId: "hub-1" } },
    ]);
  });

  test("disconnect sends no arguments", async () => {
    await assert.rejects(
      disconnectFromPhone(),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "disconnect", args: undefined },
    ]);
  });

  test("without the bridge the wrappers refuse instead of invoking", async () => {
    removeFakeBridge();
    assert.equal(isTauri(), false);
    await assert.rejects(
      connectToPhone("192.168.1.5", 47831, "hub-1"),
      (err) => err instanceof LinkUnavailableError,
    );
    await assert.rejects(
      forgetPhone("hub-1"),
      (err) => err instanceof LinkUnavailableError,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });

  test("dial_request sends the number", async () => {
    await assert.rejects(dialRequest("+15550142343"), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "dial_request", args: { number: "+15550142343" } },
    ]);
  });

  test("hfp_status sends no arguments", async () => {
    await assert.rejects(hfpStatus(), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "hfp_status", args: undefined },
    ]);
  });

  test("hfp_answer and hfp_hangup send no arguments", async () => {
    await assert.rejects(hfpAnswer(), /not available/);
    await assert.rejects(hfpHangup(), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "hfp_answer", args: undefined },
      { cmd: "hfp_hangup", args: undefined },
    ]);
  });

  test("hfp_dial sends the number", async () => {
    await assert.rejects(hfpDial("+15550142343"), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "hfp_dial", args: { number: "+15550142343" } },
    ]);
  });

  test("hfp_set_muted and hfp_set_speaker_muted send the flag", async () => {
    await assert.rejects(hfpSetMuted(true), /not available/);
    await assert.rejects(hfpSetSpeakerMuted(false), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "hfp_set_muted", args: { muted: true } },
      { cmd: "hfp_set_speaker_muted", args: { muted: false } },
    ]);
  });

  test("hfp_set_audio_devices sends camelCase micId/speakerId (null = default)", async () => {
    await assert.rejects(
      hfpSetAudioDevices("USB Headset Mic", null),
      /not available/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "hfp_set_audio_devices",
        args: { micId: "USB Headset Mic", speakerId: null },
      },
    ]);
  });

  test("without the bridge the HFP wrappers refuse instead of invoking", async () => {
    removeFakeBridge();
    await assert.rejects(
      hfpStatus(),
      (err) => err instanceof LinkUnavailableError,
    );
    await assert.rejects(
      dialRequest("+15550142343"),
      (err) => err instanceof LinkUnavailableError,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });
});
