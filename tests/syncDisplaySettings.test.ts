/**
 * node:test for the round-73 display-settings sync — the
 * Display-settings surface:
 *
 * - `parseDisplaySettings` (`src/lib/sync.ts`): the phone's
 *   `display_settings` snapshot — the three display values under
 *   their wire names (`show_avatars`, `show_categories`,
 *   `preview_lines`). The two toggles are JSON booleans and
 *   `preview_lines` is `1 | 2`; all three are REQUIRED. A missing
 *   or wrong-typed field is malformed and yields null (the caller
 *   drops it, keeping the last-known values — the hub skips the
 *   frame when its settings are unreadable, so a missing frame must
 *   never reset the desktop to defaults).
 * - The engine plumbing: a snapshot frame replaces the desktop's
 *   values wholesale and emits `onDisplaySettingsChanged` (the
 *   snapshot is what overwrites the desktop's local cache — the
 *   app shell writes the snapshot into state and the save effects
 *   persist it); a malformed frame emits nothing and keeps the
 *   last-known values.
 * - The write-back (`SyncEngine.setDisplaySetting`): the
 *   `set_display_setting` frame goes out through the link stub;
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
 *   node --test --import ./tests/register-hooks.mjs tests/syncDisplaySettings.test.ts
 */
import { register } from "node:module";

register("./sync-e2e-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  isDisplaySettingKey,
  parseDisplaySettings,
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
    type: "display_settings",
    show_avatars: true,
    show_categories: true,
    preview_lines: 2,
    ...overrides,
  };
}

describe("parseDisplaySettings", () => {
  test("a full snapshot parses under the desktop names", () => {
    assert.deepEqual(
      parseDisplaySettings(
        settingsFrame({
          show_avatars: false,
          show_categories: false,
          preview_lines: 1,
        }),
      ),
      {
        showAvatars: false,
        showCategories: false,
        previewLines: 1,
        useAddressBookPhotos: true,
      },
    );
  });

  test("a missing field is malformed (null)", () => {
    const frame = settingsFrame() as Record<string, unknown>;
    delete frame.preview_lines;
    assert.equal(parseDisplaySettings(frame), null);
    const noAvatars = settingsFrame() as Record<string, unknown>;
    delete noAvatars.show_avatars;
    assert.equal(parseDisplaySettings(noAvatars), null);
  });

  test("a non-boolean toggle is malformed (null)", () => {
    assert.equal(
      parseDisplaySettings(settingsFrame({ show_avatars: "yes" })),
      null,
    );
    assert.equal(
      parseDisplaySettings(settingsFrame({ show_categories: 1 })),
      null,
    );
  });

  test("a preview_lines outside 1 | 2 is malformed (null)", () => {
    assert.equal(parseDisplaySettings(settingsFrame({ preview_lines: 0 })), null);
    assert.equal(parseDisplaySettings(settingsFrame({ preview_lines: 3 })), null);
    assert.equal(
      parseDisplaySettings(settingsFrame({ preview_lines: "2" })),
      null,
    );
  });
});

describe("isDisplaySettingKey", () => {
  test("accepts the three snapshot field names, nothing else", () => {
    for (const key of ["show_avatars", "show_categories", "preview_lines"]) {
      assert.equal(isDisplaySettingKey(key), true, key);
    }
    for (const key of ["", "showAvatars", "previewLines", "unknown"]) {
      assert.equal(isDisplaySettingKey(key), false, key);
    }
  });
});

describe("SyncEngine display settings", () => {
  beforeEach(() => {
    dbStub.resetSyncE2eDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a snapshot frame replaces wholesale + notifies", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onDisplaySettingsChanged: (settings) =>
          received.push({ ...settings }),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(
      settingsFrame({ show_avatars: false, preview_lines: 1 }),
    );
    await linkStub.emitSyncMessage(
      settingsFrame({ show_categories: false, preview_lines: 2 }),
    );
    // Wholesale replace: the second frame restores show_avatars
    // (it does not merge with the first frame's false) — the
    // snapshot overwrites the desktop's local values outright.
    assert.deepEqual(received, [
      {
        showAvatars: false,
        showCategories: true,
        previewLines: 1,
        useAddressBookPhotos: true,
      },
      {
        showAvatars: true,
        showCategories: false,
        previewLines: 2,
        useAddressBookPhotos: true,
      },
    ]);
  });

  test("a malformed frame emits nothing and keeps the last-known values", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onDisplaySettingsChanged: (settings) =>
          received.push({ ...settings }),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(settingsFrame({ preview_lines: 1 }));
    const malformed = settingsFrame() as Record<string, unknown>;
    delete malformed.show_categories;
    await linkStub.emitSyncMessage(malformed);
    await linkStub.emitSyncMessage(
      settingsFrame({ preview_lines: 3 }),
    );
    // Only the one valid frame arrived — the malformed ones neither
    // emitted nor reset anything (the next valid frame still
    // replaces wholesale, it does not merge with stale state).
    assert.deepEqual(received, [
      {
        showAvatars: true,
        showCategories: true,
        previewLines: 1,
        useAddressBookPhotos: true,
      },
    ]);
  });

  test("setDisplaySetting sends through the link stub", async () => {
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await engine.setDisplaySetting("show_avatars", false);
    await engine.setDisplaySetting("preview_lines", 1);
    await engine.setDisplaySetting("show_categories", false);
    assert.deepEqual(linkStub.getSetDisplaySettingCalls(), [
      { setting: "show_avatars", value: false },
      { setting: "preview_lines", value: 1 },
      { setting: "show_categories", value: false },
    ]);
  });

  test("a refused set_display_setting reverts with the echoed setting", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_display_setting",
      setting: "preview_lines",
      ok: false,
      code: "unknown_setting",
      message: "Your phone couldn't apply this change.",
    });
    assert.deepEqual(reverted, [
      {
        action: "set_display_setting",
        setting: "preview_lines",
        code: "unknown_setting",
        message: "Your phone couldn't apply this change.",
      },
    ]);
  });

  test("an accepted set_display_setting reverts nothing", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_display_setting",
      setting: "show_avatars",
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
    await engine.setDisplaySetting("show_categories", false);
    assert.deepEqual(reverted, [
      {
        action: "set_display_setting",
        setting: "show_categories",
        code: "not_connected",
        message: "not connected",
      },
    ]);
  });
});
