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
  createNote,
  deleteNote,
  deleteNoteMessage,
  dialRequest,
  disconnectFromPhone,
  editNoteMessage,
  endCallRequest,
  forgetKnownHub,
  forgetPhone,
  formatLastSeen,
  hfpAnswer,
  hfpDial,
  hfpHangup,
  hfpSetAudioDevices,
  hfpSetMuted,
  hfpSetSpeakerMuted,
  hfpStatus,
  isKnownPhone,
  isTauri,
  LinkUnavailableError,
  listKnownHubs,
  noteAction,
  noteHubTunnelIp,
  renameNote,
  requestNoteMessages,
  saveNoteMessage,
  setCategoryMuted,
  setMapsProvider,
  startSync,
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

  test("forgetKnownHub invokes forget_known_hub with camelCase hubId", async () => {
    await assert.rejects(
      forgetKnownHub("hub-1"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "forget_known_hub", args: { hubId: "hub-1" } },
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

  test("end_call_request sends no arguments", async () => {
    await assert.rejects(endCallRequest(), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "end_call_request", args: undefined },
    ]);
  });

  test("set_category_muted sends the category and the flag", async () => {
    await assert.rejects(setCategoryMuted("otp", true), /not available/);
    await assert.rejects(setCategoryMuted("promotional", false), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "set_category_muted", args: { category: "otp", muted: true } },
      {
        cmd: "set_category_muted",
        args: { category: "promotional", muted: false },
      },
    ]);
  });

  test("without the bridge setCategoryMuted refuses instead of invoking", async () => {
    removeFakeBridge();
    await assert.rejects(
      setCategoryMuted("otp", true),
      (err) => err instanceof LinkUnavailableError,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });

  // Round 60 — `set_maps_provider` sent `updated_at` (snake_case),
  // so every desktop maps-provider pick died in the bridge with
  // "missing required key updatedAt" and the phone never saw it
  // (one-way sync, mobile→desktop only). The engine test stubs
  // this whole module, so it could never catch the wrong key.
  test("set_maps_provider sends camelCase updatedAt, never updated_at", async () => {
    await assert.rejects(
      setMapsProvider("osm", 1795000000001),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "set_maps_provider",
        args: { provider: "osm", updatedAt: 1795000000001 },
      },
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

  test("connect passes the tunnel address as camelCase tunnelIp", async () => {
    await assert.rejects(
      connectToPhone("192.168.1.5", 47831, "hub-1", "10.6.0.2"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "connect_to_phone",
        args: {
          host: "192.168.1.5",
          port: 47831,
          hubId: "hub-1",
          tunnelIp: "10.6.0.2",
        },
      },
    ]);
  });

  test("connect without a tunnel address omits the key entirely", async () => {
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

  test("a remote dial passes an empty host with the tunnel address", async () => {
    await assert.rejects(
      connectToPhone("", 47831, "hub-1", "10.6.0.2"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "connect_to_phone",
        args: { host: "", port: 47831, hubId: "hub-1", tunnelIp: "10.6.0.2" },
      },
    ]);
  });

  test("list_known_hubs sends no arguments", async () => {
    await assert.rejects(listKnownHubs(), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "list_known_hubs", args: undefined },
    ]);
  });

  test("note_hub_tunnel_ip sends camelCase hubId/tunnelIp", async () => {
    await assert.rejects(
      noteHubTunnelIp("hub-1", "10.6.0.2"),
      /not available/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "note_hub_tunnel_ip",
        args: { hubId: "hub-1", tunnelIp: "10.6.0.2" },
      },
    ]);
  });

  test("note_hub_tunnel_ip sends null explicitly (a backend no-op)", async () => {
    await assert.rejects(noteHubTunnelIp("hub-1", null), /not available/);
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "note_hub_tunnel_ip", args: { hubId: "hub-1", tunnelIp: null } },
    ]);
  });

  test("without the bridge the known-hub wrappers refuse instead of invoking", async () => {
    removeFakeBridge();
    await assert.rejects(
      listKnownHubs(),
      (err) => err instanceof LinkUnavailableError,
    );
    await assert.rejects(
      noteHubTunnelIp("hub-1", "10.6.0.2"),
      (err) => err instanceof LinkUnavailableError,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });

  // Round 36: the note commands — camelCase keys for the snake_case
  // Rust parameters, like every other wrapper above.
  test("start_sync carries the note cursor as camelCase sinceNoteMessageId", async () => {
    await assert.rejects(
      startSync("full", "5", "42"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "start_sync",
        args: {
          mode: "full",
          sinceMessageId: "5",
          sinceNoteMessageId: "42",
        },
      },
    ]);
  });

  test("create_note sends camelCase clientNoteId", async () => {
    await assert.rejects(
      createNote("client-1", "Groceries"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "create_note",
        args: { clientNoteId: "client-1", title: "Groceries" },
      },
    ]);
  });

  test("save_note_message sends camelCase clientMessageId/noteId and omits attachments when unset", async () => {
    await assert.rejects(
      saveNoteMessage("key-1", "1", "milk"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "save_note_message",
        args: { clientMessageId: "key-1", noteId: "1", body: "milk" },
      },
    ]);
  });

  test("edit_note_message sends camelCase noteId/messageId", async () => {
    await assert.rejects(
      editNoteMessage("1", "7", "edited"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "edit_note_message",
        args: { noteId: "1", messageId: "7", body: "edited" },
      },
    ]);
  });

  test("rename_note / delete_note / delete_note_message send camelCase ids", async () => {
    await assert.rejects(
      renameNote("1", "New name"),
      /not available in node tests/,
    );
    await assert.rejects(deleteNote("1"), /not available in node tests/);
    await assert.rejects(
      deleteNoteMessage("1", "7"),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      { cmd: "rename_note", args: { noteId: "1", title: "New name" } },
      { cmd: "delete_note", args: { noteId: "1" } },
      {
        cmd: "delete_note_message",
        args: { noteId: "1", messageId: "7" },
      },
    ]);
  });

  test("note_action sends the action name plus camelCase noteId", async () => {
    await assert.rejects(
      noteAction("set_note_pin", "1", true),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "note_action",
        args: { action: "set_note_pin", noteId: "1", value: true },
      },
    ]);
  });

  test("note_messages_request sends camelCase noteId/beforeId", async () => {
    await assert.rejects(
      requestNoteMessages("1", "10", 200),
      /not available in node tests/,
    );
    assert.deepEqual(coreStub.getInvokeCalls(), [
      {
        cmd: "note_messages_request",
        args: { noteId: "1", beforeId: "10", limit: 200 },
      },
    ]);
  });

  test("without the bridge the note wrappers refuse instead of invoking", async () => {
    removeFakeBridge();
    const unavailable = (err: unknown) =>
      err instanceof LinkUnavailableError;
    await assert.rejects(createNote("client-1", "Groceries"), unavailable);
    await assert.rejects(saveNoteMessage("key-1", "1", "milk"), unavailable);
    await assert.rejects(editNoteMessage("1", "7", "edited"), unavailable);
    await assert.rejects(renameNote("1", "New"), unavailable);
    await assert.rejects(deleteNote("1"), unavailable);
    await assert.rejects(deleteNoteMessage("1", "7"), unavailable);
    await assert.rejects(noteAction("set_note_pin", "1", true), unavailable);
    await assert.rejects(requestNoteMessages("1", "0"), unavailable);
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });
});

describe("formatLastSeen", () => {
  const NOW = Date.UTC(2026, 10, 18, 12, 0, 0);

  test("under a minute is Just now", () => {
    assert.equal(formatLastSeen(NOW / 1000 - 30, NOW), "Just now");
    assert.equal(formatLastSeen(NOW / 1000, NOW), "Just now");
  });

  test("minutes and hours round down", () => {
    assert.equal(formatLastSeen(NOW / 1000 - 5 * 60, NOW), "5 min ago");
    assert.equal(formatLastSeen(NOW / 1000 - 59 * 60, NOW), "59 min ago");
    assert.equal(formatLastSeen(NOW / 1000 - 3 * 3600, NOW), "3 h ago");
    assert.equal(formatLastSeen(NOW / 1000 - 23 * 3600, NOW), "23 h ago");
  });

  test("days round down, up to a week", () => {
    assert.equal(formatLastSeen(NOW / 1000 - 2 * 86400, NOW), "2 d ago");
    assert.equal(formatLastSeen(NOW / 1000 - 6 * 86400, NOW), "6 d ago");
  });

  test("a future timestamp is Just now, never negative", () => {
    assert.equal(formatLastSeen(NOW / 1000 + 3600, NOW), "Just now");
  });
});

describe("isKnownPhone", () => {
  const sightedOnly = {
    hub_id: "hub-7",
    name: "Pixel 7",
    lan_host: "192.168.1.192",
    last_working: null,
    last_seen: 1794710000,
  };
  const connected = {
    hub_id: "hub-8",
    name: "Pixel 8",
    tunnel_ip: "10.6.0.2",
    lan_host: "192.168.1.194",
    last_working: "tunnel",
    last_seen: 1794710000,
  };

  test("a connected hub is known, whatever the linked id", () => {
    assert.equal(isKnownPhone(connected, null), true);
    assert.equal(isKnownPhone(connected, "hub-other"), true);
  });

  test("a merely sighted hub is not known", () => {
    assert.equal(isKnownPhone(sightedOnly, null), false);
    assert.equal(isKnownPhone(sightedOnly, "hub-other"), false);
  });

  test("the linked phone is known even without a recorded connect", () => {
    assert.equal(isKnownPhone(sightedOnly, "hub-7"), true);
  });

  test("an empty linked id never matches", () => {
    assert.equal(isKnownPhone(sightedOnly, ""), false);
  });
});
