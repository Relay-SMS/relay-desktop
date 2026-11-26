/**
 * node:test for the maps-provider sync in `src/lib/sync.ts` (round
 * 57): the phone's choice + write marker arrive in a
 * `maps_provider` frame (on connect and on every change), and the
 * desktop writes through with `set_maps_provider`. The rule is
 * last-write-wins, not phone-wins-always: the phone wins on first
 * sync and on a tie, otherwise the newer write wins — and a stale
 * value never clobbers a newer one. The parser must never throw —
 * a malformed frame must not kill the engine. The engine runs
 * against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/mapsProvider.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { parseMapsProviderFrame, resolveMapsProviderSync, SyncEngine } =
  await import("../src/lib/sync.ts");
const dbStub = await import("./stubs/sync-db.mjs");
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
    onMapsProvider: noop,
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

describe("parseMapsProviderFrame", () => {
  test("a full frame parses to provider + marker", () => {
    assert.deepEqual(
      parseMapsProviderFrame({
        type: "maps_provider",
        provider: "google",
        updated_at: 1795000000000,
      }),
      { provider: "google", updatedAt: 1795000000000 },
    );
  });

  test("the never-written default parses (marker 0)", () => {
    assert.deepEqual(
      parseMapsProviderFrame({
        type: "maps_provider",
        provider: "system",
        updated_at: 0,
      }),
      { provider: "system", updatedAt: 0 },
    );
  });

  test("every wire provider parses", () => {
    for (const provider of ["system", "google", "apple", "osm"]) {
      assert.deepEqual(
        parseMapsProviderFrame({ provider, updated_at: 7 }),
        { provider, updatedAt: 7 },
      );
    }
  });

  test("an unknown provider parses to null, never a default", () => {
    // A future provider name must never silently become "system"
    // on this desktop.
    assert.equal(
      parseMapsProviderFrame({ provider: "waze", updated_at: 7 }),
      null,
    );
    assert.equal(parseMapsProviderFrame({ updated_at: 7 }), null);
    assert.equal(parseMapsProviderFrame({ provider: 42, updated_at: 7 }), null);
  });

  test("a missing or non-numeric marker parses to null", () => {
    assert.equal(parseMapsProviderFrame({ provider: "google" }), null);
    assert.equal(
      parseMapsProviderFrame({ provider: "google", updated_at: "7" }),
      null,
    );
    assert.equal(
      parseMapsProviderFrame({ provider: "google", updated_at: -1 }),
      null,
    );
    assert.equal(
      parseMapsProviderFrame({ provider: "google", updated_at: Number.NaN }),
      null,
    );
  });

  test("a malformed frame parses to null, never a throw", () => {
    assert.equal(parseMapsProviderFrame({}), null);
  });
});

describe("resolveMapsProviderSync", () => {
  test("first sync: the phone wins (the desktop has no marker yet)", () => {
    assert.equal(
      resolveMapsProviderSync(
        { provider: "system", updatedAt: 0 },
        { provider: "google", updatedAt: 0 },
      ),
      "adopt",
    );
    assert.equal(
      resolveMapsProviderSync(
        { provider: "system", updatedAt: 0 },
        { provider: "google", updatedAt: 1795000000000 },
      ),
      "adopt",
    );
  });

  test("a newer phone write wins", () => {
    assert.equal(
      resolveMapsProviderSync(
        { provider: "google", updatedAt: 1000 },
        { provider: "osm", updatedAt: 2000 },
      ),
      "adopt",
    );
  });

  test("a newer desktop write pushes back instead of adopting the older value", () => {
    assert.equal(
      resolveMapsProviderSync(
        { provider: "osm", updatedAt: 2000 },
        { provider: "google", updatedAt: 1000 },
      ),
      "push",
    );
  });

  test("a tie with different values adopts the phone's (phone wins ties)", () => {
    assert.equal(
      resolveMapsProviderSync(
        { provider: "google", updatedAt: 1000 },
        { provider: "osm", updatedAt: 1000 },
      ),
      "adopt",
    );
  });

  test("a tie with the same value keeps (already converged)", () => {
    assert.equal(
      resolveMapsProviderSync(
        { provider: "google", updatedAt: 1000 },
        { provider: "google", updatedAt: 1000 },
      ),
      "keep",
    );
  });

  test("an older phone value never clobbers a newer desktop write", () => {
    // A snapshot taken before a phone-side change, or a write that
    // lost the race, must not overwrite the newer choice.
    assert.equal(
      resolveMapsProviderSync(
        { provider: "apple", updatedAt: 1795000000000 },
        { provider: "system", updatedAt: 0 },
      ),
      "push",
    );
  });
});

describe("maps_provider engine plumbing", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a maps_provider frame reaches onMapsProvider, parsed", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onMapsProvider: (state) => received.push(state) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "maps_provider",
      provider: "google",
      updated_at: 1795000000000,
    });
    assert.deepEqual(received, [
      { provider: "google", updatedAt: 1795000000000 },
    ]);
  });

  test("a malformed maps_provider frame is dropped, never a throw", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onMapsProvider: (state) => received.push(state) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "maps_provider",
      provider: "waze",
      updated_at: 1795000000000,
    });
    await linkStub.emitSyncMessage({ type: "maps_provider", provider: "google" });
    assert.deepEqual(received, []);
  });

  test("setMapsProvider sends the frame through the link stub", async () => {
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await engine.setMapsProvider("google", 1795000000000);
    await engine.setMapsProvider("osm", 1795000000001);
    assert.deepEqual(linkStub.getSetMapsProviderCalls(), [
      { provider: "google", updatedAt: 1795000000000 },
      { provider: "osm", updatedAt: 1795000000001 },
    ]);
  });

  test("a stale set_maps_provider reverts (silently on the engine's side)", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_maps_provider",
      ok: false,
      code: "stale",
      message: "Your phone already has a newer maps choice.",
    });
    assert.deepEqual(reverted, [
      {
        action: "set_maps_provider",
        code: "stale",
        message: "Your phone already has a newer maps choice.",
      },
    ]);
  });

  test("an accepted set_maps_provider reverts nothing", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_maps_provider",
      ok: true,
    });
    assert.deepEqual(reverted, []);
  });
});
