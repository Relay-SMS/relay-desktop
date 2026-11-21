/**
 * node:test for the reconnect catch-up in `src/lib/sync.ts`: a return
 * home must resume the delta from the stored cursor — even from the
 * `live` phase, where a drop leaves it — and the sync dialog must
 * show for a delta only once there is real work or a moment has
 * passed. The engine runs against in-memory `./db` / `./link` stubs
 * (see `tests/sync-reconnect-hooks.mjs`, registered below — the
 * shared hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncReconnect.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { SyncEngine, shouldShowSyncDialog, DELTA_SYNC_DIALOG_DELAY_MS } =
  await import("../src/lib/sync.ts");
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

const HUB_ID = "hub-1";
const HUB_A = "hub-a";
const HUB_B = "hub-b";

function makeCallbacks(uiStates) {
  const noop = () => {};
  return {
    onSyncUi: (state) => uiStates.push(state),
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
    onIncomingCall: noop,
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

function lastPhase(uiStates) {
  return uiStates.at(-1).phase;
}

function lastSyncing(uiStates) {
  return uiStates.filter((s) => s.phase === "syncing").at(-1);
}

describe("reconnect catch-up", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("reconnect from live resumes the delta with the stored cursor", async () => {
    dbStub.setStoredSyncState({
      hubId: HUB_ID,
      mode: "full",
      globalLastMessageId: "5",
      initialSyncDone: true,
      lastSyncAt: null,
    });
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    assert.equal(linkStub.getStartSyncCalls().length, 1);
    assert.equal(lastPhase(uiStates), "live");

    // The phone leaves (drop) and comes back: the socket reconnects
    // while the phase is still `live` — the delta must still run,
    // or the messages received while away never arrive.
    await engine.handleConnection({ state: "disconnected" });
    assert.equal(lastPhase(uiStates), "live");
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });

    const calls = linkStub.getStartSyncCalls();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { mode: "full", sinceMessageId: "5" });
    // The resumed run is a delta, so its dialog waits for real work.
    const resumed = lastSyncing(uiStates);
    assert.equal(resumed.isDelta, true);
    assert.deepEqual(resumed.progress, { imported: 0, total: 0 });
    assert.equal(shouldShowSyncDialog(resumed, false), false);
    engine.dispose();
  });

  test("a duplicate connected event while connected does not re-sync", async () => {
    dbStub.setStoredSyncState({
      hubId: HUB_ID,
      mode: "full",
      globalLastMessageId: "5",
      initialSyncDone: true,
      lastSyncAt: null,
    });
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    // No disconnect in between: already connected, already live.
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    assert.equal(linkStub.getStartSyncCalls().length, 1);
    assert.equal(lastPhase(uiStates), "live");
    engine.dispose();
  });

  test("reconnect from error resumes the delta", async () => {
    dbStub.setStoredSyncState({
      hubId: HUB_ID,
      mode: "full",
      globalLastMessageId: "5",
      initialSyncDone: true,
      lastSyncAt: null,
    });
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    // The first reconnect's sync request fails (session dropped
    // between the event and the request) — the engine reports the
    // error instead of hanging.
    await engine.handleConnection({ state: "disconnected" });
    linkStub.failNextStartSync();
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    assert.equal(lastPhase(uiStates), "error");
    // The next reconnect retries from the same stored cursor.
    await engine.handleConnection({ state: "disconnected" });
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    assert.equal(linkStub.getStartSyncCalls().length, 3);
    assert.equal(lastPhase(uiStates), "syncing");
    engine.dispose();
  });

  test("first connect prompts, and the first sync is not a delta", async () => {
    // No stored state: the db stub starts empty.
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await engine.handleConnection({ state: "connected", hub_id: "hub-9" });
    assert.equal(lastPhase(uiStates), "prompting");
    await engine.chooseMode("full");
    const calls = linkStub.getStartSyncCalls();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { mode: "full", sinceMessageId: "0" });
    const syncing = lastSyncing(uiStates);
    assert.equal(syncing.isDelta, false);
    // A first sync shows its dialog at once, even with no work
    // announced yet.
    assert.equal(shouldShowSyncDialog(syncing, false), true);
    engine.dispose();
  });

  test("a reconnect delta shows its dialog once work is announced", async () => {
    dbStub.setStoredSyncState({
      hubId: HUB_ID,
      mode: "full",
      globalLastMessageId: "5",
      initialSyncDone: true,
      lastSyncAt: null,
    });
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await engine.handleConnection({ state: "disconnected" });
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    // No work announced yet: hidden.
    assert.equal(shouldShowSyncDialog(lastSyncing(uiStates), false), false);
    await linkStub.emitSyncMessage({
      type: "sync_started",
      mode: "full",
      total_messages: 3,
      hub_is_default_sms: true,
    });
    const announced = lastSyncing(uiStates);
    assert.equal(announced.progress.total, 3);
    assert.equal(shouldShowSyncDialog(announced, false), true);
    engine.dispose();
  });
});

describe("shouldShowSyncDialog", () => {
  const ui = (overrides) => ({
    phase: "syncing",
    progress: { imported: 0, total: 0 },
    error: null,
    hubId: HUB_ID,
    isDefaultSms: null,
    contactsAvailable: true,
    contactsError: null,
    isDelta: false,
    ...overrides,
  });

  test("a first sync shows at once", () => {
    assert.equal(shouldShowSyncDialog(ui({}), false), true);
  });

  test("a delta hides until a moment passes", () => {
    assert.equal(shouldShowSyncDialog(ui({ isDelta: true }), false), false);
    assert.equal(shouldShowSyncDialog(ui({ isDelta: true }), true), true);
  });

  test("a delta with announced work shows at once", () => {
    assert.equal(
      shouldShowSyncDialog(
        ui({ isDelta: true, progress: { imported: 0, total: 3 } }),
        false,
      ),
      true,
    );
  });

  test("non-syncing phases never show", () => {
    for (const phase of ["idle", "prompting", "live", "error"]) {
      assert.equal(
        shouldShowSyncDialog(ui({ phase, isDelta: false }), true),
        false,
      );
    }
  });

  test("a syncing run without progress never shows", () => {
    assert.equal(
      shouldShowSyncDialog(ui({ progress: null, isDelta: false }), true),
      false,
    );
  });

  test("the delta delay is one second", () => {
    assert.equal(DELTA_SYNC_DIALOG_DELAY_MS, 1000);
  });
});

describe("first-connect avatar cache", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  const NUMBER = "+15551234567";
  const AVATAR_PATH = "cache/hub-1/avatar-5551234567.jpg";

  function seedContact(photoUpdatedAt = 100) {
    dbStub.setContactPhones([
      {
        number: NUMBER,
        displayName: "Test Contact",
        hasPhoto: true,
        photoUpdatedAt,
        avatarLocalPath: AVATAR_PATH,
      },
    ]);
  }

  function seedKnownHub() {
    dbStub.setStoredSyncState({
      hubId: HUB_ID,
      mode: "full",
      globalLastMessageId: "0",
      initialSyncDone: true,
    });
  }

  async function makeEngine() {
    const engine = new SyncEngine(makeCallbacks([]));
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    return engine;
  }

  function contactsFrame(photoUpdatedAt) {
    return {
      type: "contacts",
      contacts: [
        {
          display_name: "Test Contact",
          phones: [NUMBER],
          has_photo: true,
          photo_updated_at: photoUpdatedAt,
        },
      ],
      has_more: false,
    };
  }

  test("first connect to a known hub keeps cached avatar paths", async () => {
    seedKnownHub();
    seedContact();
    const engine = await makeEngine();
    assert.equal(engine.avatarFor(NUMBER)?.path, AVATAR_PATH);
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    assert.equal(engine.avatarFor(NUMBER)?.path, AVATAR_PATH);
    // The snapshot (same photo version) upserts over the cached
    // entry and preserves the stored path.
    await linkStub.emitSyncMessage(contactsFrame(100));
    assert.equal(engine.avatarFor(NUMBER)?.path, AVATAR_PATH);
  });

  test("first connect to an unknown hub clears cached avatar paths", async () => {
    seedContact();
    const engine = await makeEngine();
    assert.equal(engine.avatarFor(NUMBER)?.path, AVATAR_PATH);
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    assert.equal(engine.avatarFor(NUMBER), null);
  });

  test("a moved photo version drops the cached path on snapshot", async () => {
    seedKnownHub();
    seedContact(100);
    const engine = await makeEngine();
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    assert.equal(engine.avatarFor(NUMBER)?.path, AVATAR_PATH);
    await linkStub.emitSyncMessage(contactsFrame(200));
    assert.equal(engine.avatarFor(NUMBER), null);
  });
});

describe("hub change wipes the cache", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  function syncStateFor(hubId, lastId = "5") {
    return {
      hubId,
      mode: "full",
      globalLastMessageId: lastId,
      initialSyncDone: true,
      lastSyncAt: null,
    };
  }

  test("switching hubs mid-session wipes and re-prompts", async () => {
    // Both hubs synced before: without the wipe, B's delta would
    // resume straight into A's cached rows (ids collide — both hubs'
    // Room ids start at 1).
    dbStub.setStoredSyncState(syncStateFor(HUB_A));
    dbStub.setStoredSyncState(syncStateFor(HUB_B));
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine, HUB_A);
    assert.equal(lastPhase(uiStates), "live");
    assert.deepEqual(dbStub.getWipeCacheCalls(), []);

    await engine.handleConnection({ state: "connected", hub_id: HUB_B });

    // The cache went, with B's sync state — so B re-prompts for the
    // mode instead of delta-resuming into an empty cache. No sync
    // request went out for B.
    assert.deepEqual(dbStub.getWipeCacheCalls(), [HUB_B]);
    assert.equal(lastPhase(uiStates), "prompting");
    assert.equal(linkStub.getStartSyncCalls().length, 1);
    assert.equal(await dbStub.getSyncState(HUB_B), null);
    // A's sync state survives: switching back can delta-resume (after
    // its own wipe) instead of re-prompting.
    assert.notEqual(await dbStub.getSyncState(HUB_A), null);
    // The record says the cache is empty now.
    assert.equal(cacheHubStub.getCacheHubId(), "");
    engine.dispose();
  });

  test("a restart connecting to another hub wipes (recorded owner)", async () => {
    dbStub.setStoredSyncState(syncStateFor(HUB_A));
    dbStub.setStoredSyncState(syncStateFor(HUB_B));
    cacheHubStub.setCacheHubId(HUB_A);
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);

    // Fresh engine (a restart): the cache holds A's rows, B connects.
    await engine.handleConnection({ state: "connected", hub_id: HUB_B });

    assert.deepEqual(dbStub.getWipeCacheCalls(), [HUB_B]);
    assert.equal(lastPhase(uiStates), "prompting");
    assert.equal(linkStub.getStartSyncCalls().length, 0);
    engine.dispose();
  });

  test("a restart connecting to the same hub does not wipe", async () => {
    dbStub.setStoredSyncState(syncStateFor(HUB_A));
    cacheHubStub.setCacheHubId(HUB_A);
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);

    await engine.handleConnection({ state: "connected", hub_id: HUB_A });

    assert.deepEqual(dbStub.getWipeCacheCalls(), []);
    // The delta resumes from the stored cursor — the normal return.
    assert.equal(linkStub.getStartSyncCalls().length, 1);
    assert.deepEqual(linkStub.getStartSyncCalls()[0], {
      mode: "full",
      sinceMessageId: "5",
    });
    engine.dispose();
  });

  test("an unknown owner with no sync state wipes", async () => {
    // No record (an install from before the record existed) and the
    // hub never synced: the cache cannot be this hub's.
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);

    await engine.handleConnection({ state: "connected", hub_id: HUB_B });

    assert.deepEqual(dbStub.getWipeCacheCalls(), [HUB_B]);
    assert.equal(lastPhase(uiStates), "prompting");
    engine.dispose();
  });

  test("an unknown owner with sync state adopts the cache", async () => {
    // No record, but the hub synced before: the cache is (almost
    // certainly) this hub's — the upgrade case. Wiping here would
    // force every existing install into a full re-sync.
    dbStub.setStoredSyncState(syncStateFor(HUB_A));
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);

    await engine.handleConnection({ state: "connected", hub_id: HUB_A });

    assert.deepEqual(dbStub.getWipeCacheCalls(), []);
    assert.equal(linkStub.getStartSyncCalls().length, 1);
    engine.dispose();
  });

  test("a sync request records the cache owner", async () => {
    dbStub.setStoredSyncState(syncStateFor(HUB_A));
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    assert.equal(cacheHubStub.getCacheHubId(), null);

    await engine.handleConnection({ state: "connected", hub_id: HUB_A });

    assert.equal(cacheHubStub.getCacheHubId(), HUB_A);
    engine.dispose();
  });

  test("forget wipes the cache and drops the hub", async () => {
    dbStub.setStoredSyncState(syncStateFor(HUB_A));
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine, HUB_A);
    assert.equal(lastPhase(uiStates), "live");

    await engine.forgetHub();

    assert.deepEqual(dbStub.getWipeCacheCalls(), [HUB_A]);
    assert.equal(await dbStub.getSyncState(HUB_A), null);
    assert.equal(cacheHubStub.getCacheHubId(), "");
    assert.equal(lastPhase(uiStates), "idle");
    // The hub is dropped: connecting again re-prompts (first connect,
    // no state) instead of delta-resuming.
    await engine.handleConnection({ state: "connected", hub_id: HUB_A });
    assert.equal(lastPhase(uiStates), "prompting");
    engine.dispose();
  });

  test("re-sync still wipes and re-prompts, keeping the hub", async () => {
    dbStub.setStoredSyncState(syncStateFor(HUB_A));
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine, HUB_A);

    await engine.resync();

    assert.deepEqual(dbStub.getWipeCacheCalls(), [HUB_A]);
    assert.equal(cacheHubStub.getCacheHubId(), "");
    assert.equal(lastPhase(uiStates), "prompting");
    // The hub is kept: picking a mode syncs from scratch.
    await engine.chooseMode("full");
    const calls = linkStub.getStartSyncCalls();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { mode: "full", sinceMessageId: "0" });
    engine.dispose();
  });
});

describe("tunnel address reporting (sync_started / hub_status)", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("sync_started reports the tunnel address for this hub", async () => {
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    await linkStub.emitSyncMessage({
      type: "sync_started",
      mode: "full",
      total_messages: 0,
      hub_is_default_sms: true,
      hub_tunnel_ip: "10.6.0.2",
    });
    assert.deepEqual(linkStub.getNoteHubTunnelIpCalls(), [
      { hubId: HUB_ID, tunnelIp: "10.6.0.2" },
    ]);
    engine.dispose();
  });

  test("sync_started without the field reports nothing", async () => {
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    assert.deepEqual(linkStub.getNoteHubTunnelIpCalls(), []);
    engine.dispose();
  });

  test("hub_status reports a mid-session tunnel address", async () => {
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "hub_status",
      is_default_sms: true,
      tunnel_ip: "10.6.0.2",
    });
    assert.deepEqual(linkStub.getNoteHubTunnelIpCalls(), [
      { hubId: HUB_ID, tunnelIp: "10.6.0.2" },
    ]);
    engine.dispose();
  });

  test("hub_status with only a tunnel address still reports it", async () => {
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    // No `is_default_sms` on the frame at all: the tunnel report is
    // independent of the default-SMS field.
    await linkStub.emitSyncMessage({
      type: "hub_status",
      tunnel_ip: "10.6.0.2",
    });
    assert.deepEqual(linkStub.getNoteHubTunnelIpCalls(), [
      { hubId: HUB_ID, tunnelIp: "10.6.0.2" },
    ]);
    engine.dispose();
  });

  test("hub_status without a tunnel address reports nothing", async () => {
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "hub_status",
      is_default_sms: false,
    });
    assert.deepEqual(linkStub.getNoteHubTunnelIpCalls(), []);
    engine.dispose();
  });

  test("no report before a hub is known", async () => {
    const uiStates = [];
    const engine = new SyncEngine(makeCallbacks(uiStates));
    assert.equal(await engine.init(), true);
    // A frame arriving before any connection: there is no hub id to
    // key the report by, so nothing is reported.
    await linkStub.emitSyncMessage({
      type: "sync_started",
      mode: "full",
      total_messages: 0,
      hub_tunnel_ip: "10.6.0.2",
    });
    assert.deepEqual(linkStub.getNoteHubTunnelIpCalls(), []);
    engine.dispose();
  });
});
