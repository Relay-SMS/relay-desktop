/**
 * node:test for GAP 12-desktop — the Encryption-settings surface:
 *
 * - `parseEncryptionSettings` (`src/lib/sync.ts`): the phone's
 *   `encryption_settings` snapshot — all four toggles under their
 *   wire names, all JSON booleans, all REQUIRED. A missing or
 *   non-boolean flag is malformed and yields null (the caller drops
 *   it, keeping the last-known values — the hub skips the frame
 *   when its settings are unreadable, so a missing frame must never
 *   reset the desktop to defaults).
 * - The engine plumbing: a snapshot frame replaces the desktop's
 *   values wholesale and emits `onEncryptionSettingsChanged`; a
 *   malformed frame emits nothing and keeps the last-known values.
 * - The write-back (`SyncEngine.setEncryptionSetting`): the
 *   `set_encryption_setting` frame goes out through the link stub;
 *   a refused `action_result` (including `unknown_setting`) reverts
 *   through `onActionReverted` with the echoed setting; an
 *   accepted one reverts nothing (the hub re-sends the full frame
 *   as the confirmation); a frame that never leaves (invoke
 *   failure) reverts at once with `not_connected`.
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-e2e-hooks.mjs`, registered below — the shared hook
 * file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncEncryptionSettings.test.ts
 */
import { register } from "node:module";

register("./sync-e2e-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  isEncryptionSettingKey,
  parseEncryptionSettings,
  SyncEngine,
} = await import("../src/lib/sync.ts");
const dbStub = await import("./stubs/sync-e2e-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

function makeCallbacks(overrides = {}) {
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
    onE2eSafetyNumbers: noop,
    onE2eNotices: noop,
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
    onIncomingCall: noop,
    ...overrides,
  };
}

/** First connect + an empty sync run, leaving the engine `live`. */
async function driveToLive(engine, hubId = "hub-1") {
  await engine.handleConnection({ state: "connected", hub_id: hubId });
  await linkStub.emitSyncMessage({
    type: "sync_started",
    mode: "full",
    total_messages: 0,
    hub_is_default_sms: true,
  });
  await linkStub.emitSyncMessage({ type: "sync_complete" });
}

function settingsFrame(overrides: Record<string, unknown> = {}) {
  return {
    type: "encryption_settings",
    auto_discover_relay_contacts: false,
    typing_indicators: true,
    presence_indicators: true,
    read_receipts: true,
    ...overrides,
  };
}

describe("parseEncryptionSettings", () => {
  test("a full snapshot parses under the desktop names", () => {
    assert.deepEqual(
      parseEncryptionSettings(
        settingsFrame({
          auto_discover_relay_contacts: true,
          typing_indicators: false,
          presence_indicators: false,
          read_receipts: false,
        }),
      ),
      {
        autoDiscoverRelayContacts: true,
        typingIndicators: false,
        presenceIndicators: false,
        readReceipts: false,
      },
    );
  });

  test("a missing flag is malformed (null)", () => {
    const frame = settingsFrame() as Record<string, unknown>;
    delete frame.read_receipts;
    assert.equal(parseEncryptionSettings(frame), null);
  });

  test("a non-boolean flag is malformed (null)", () => {
    assert.equal(
      parseEncryptionSettings(settingsFrame({ typing_indicators: "yes" })),
      null,
    );
    assert.equal(
      parseEncryptionSettings(settingsFrame({ read_receipts: 1 })),
      null,
    );
  });
});

describe("isEncryptionSettingKey", () => {
  test("accepts the four snapshot field names, nothing else", () => {
    for (const key of [
      "auto_discover_relay_contacts",
      "typing_indicators",
      "presence_indicators",
      "read_receipts",
    ]) {
      assert.equal(isEncryptionSettingKey(key), true, key);
    }
    for (const key of ["", "auto_discover", "readReceipts", "unknown"]) {
      assert.equal(isEncryptionSettingKey(key), false, key);
    }
  });
});

describe("SyncEngine encryption settings", () => {
  beforeEach(() => {
    dbStub.resetSyncE2eDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a snapshot frame replaces wholesale + notifies", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onEncryptionSettingsChanged: (settings) =>
          received.push({ ...settings }),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(
      settingsFrame({ auto_discover_relay_contacts: true }),
    );
    await linkStub.emitSyncMessage(
      settingsFrame({ read_receipts: false, typing_indicators: false }),
    );
    assert.deepEqual(received, [
      {
        autoDiscoverRelayContacts: true,
        typingIndicators: true,
        presenceIndicators: true,
        readReceipts: true,
      },
      {
        autoDiscoverRelayContacts: false,
        typingIndicators: false,
        presenceIndicators: true,
        readReceipts: false,
      },
    ]);
  });

  test("a malformed frame emits nothing and keeps the last-known values", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onEncryptionSettingsChanged: (settings) =>
          received.push({ ...settings }),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(settingsFrame({ read_receipts: false }));
    const malformed = settingsFrame() as Record<string, unknown>;
    delete malformed.presence_indicators;
    await linkStub.emitSyncMessage(malformed);
    await linkStub.emitSyncMessage(
      settingsFrame({ typing_indicators: "yes" }),
    );
    // Only the one valid frame arrived — the malformed ones neither
    // emitted nor reset anything (the next valid frame still
    // replaces wholesale, it does not merge with stale state).
    assert.deepEqual(received, [
      {
        autoDiscoverRelayContacts: false,
        typingIndicators: true,
        presenceIndicators: true,
        readReceipts: false,
      },
    ]);
  });

  test("setEncryptionSetting sends through the link stub", async () => {
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await engine.setEncryptionSetting("read_receipts", false);
    await engine.setEncryptionSetting("auto_discover_relay_contacts", true);
    assert.deepEqual(linkStub.getSetEncryptionSettingCalls(), [
      { setting: "read_receipts", value: false },
      { setting: "auto_discover_relay_contacts", value: true },
    ]);
  });

  test("a refused set_encryption_setting reverts with the echoed setting", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_encryption_setting",
      setting: "read_receipts",
      ok: false,
      code: "unknown_setting",
      message: "Your phone couldn't apply this change.",
    });
    assert.deepEqual(reverted, [
      {
        action: "set_encryption_setting",
        setting: "read_receipts",
        code: "unknown_setting",
        message: "Your phone couldn't apply this change.",
      },
    ]);
  });

  test("an accepted set_encryption_setting reverts nothing", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_encryption_setting",
      setting: "typing_indicators",
      ok: true,
    });
    assert.deepEqual(reverted, []);
  });

  test("a frame that never leaves reverts at once with not_connected", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    linkStub.failNextE2eCommand();
    await engine.setEncryptionSetting("presence_indicators", false);
    assert.deepEqual(reverted, [
      {
        action: "set_encryption_setting",
        setting: "presence_indicators",
        code: "not_connected",
        message: "not connected",
      },
    ]);
  });
});
