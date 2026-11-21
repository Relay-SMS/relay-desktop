/**
 * node:test for the avatar cache-first load in `src/lib/sync.ts`: a
 * contact photo already on disk must show without the phone, and the
 * list's mount-time requests (which land while still disconnected —
 * the desktop does not auto-connect on app open) must be re-asked
 * when the phone connects.
 *
 * Two gaps, both fixed in the engine:
 * - `requestAvatar` used to need the hub before doing anything, and
 *   the downloader's cache check returns silently for a cached file
 *   (no `onReady`, no display-URL resolve, no re-render) — so a
 *   cached avatar whose display URL was missing could never render
 *   until a fresh download landed. It now serves from the local file
 *   first, with no hub needed.
 * - The first connect of a session never flushed the remembered
 *   requests (only the same-hub reconnect path and the
 *   snapshot-final flush did), so an uncached avatar waited on the
 *   snapshot — or, when the snapshot never settled it, on a thread
 *   open to ask directly. The first connect flushes now, like a
 *   reconnect.
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncAvatarCache.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { SyncEngine } = await import("../src/lib/sync.ts");
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");
const { setFsRoot } = await import("./stubs/root.mjs");

// The downloader's stall timer uses `window.setTimeout` — in node the
// global object stands in (it has setTimeout/clearTimeout).
(globalThis as unknown as { window: unknown }).window = globalThis;

const HUB_ID = "hub-1";
const NUMBER = "+15551234567";
const UNKNOWN_NUMBER = "+15559998888";
const AVATAR_PATH = `avatars/${HUB_ID}/abc.jpg`;

/** Let a `void`-fired flush (or frame dispatch) finish. */
async function tick(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function makeCallbacks(contactsChanged: { count: number }) {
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
    onContactsChanged: () => {
      contactsChanged.count += 1;
    },
    onContactPhotoFailed: noop,
    onContactPhotoSaved: noop,
    onCallDialFailed: noop,
  };
}

/** A returning hub: stored state, so the first connect syncs at once. */
function seedReturningHub() {
  dbStub.setStoredSyncState({
    hubId: HUB_ID,
    mode: "full",
    globalLastMessageId: "5",
    initialSyncDone: true,
    lastSyncAt: null,
  });
}

function seedContact(avatarLocalPath: string | null) {
  dbStub.setContactPhones([
    {
      number: NUMBER,
      displayName: "Test Person",
      hasPhoto: true,
      photoUpdatedAt: 7,
      avatarLocalPath,
    },
  ]);
}

/** Disconnect (clears the downloader's stall timers) + dispose. */
async function shutDown(engine: { handleConnection: (s: unknown) => Promise<void>; dispose: () => void }) {
  await engine.handleConnection({ state: "disconnected" });
  engine.dispose();
}

describe("avatar cache-first load", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("first connect flushes pending avatar requests (uncached avatar)", async () => {
    seedReturningHub();
    seedContact(null);
    const contactsChanged = { count: 0 };
    const engine = new SyncEngine(makeCallbacks(contactsChanged));
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    // The list mounts disconnected: its request is remembered, and
    // nothing goes on the wire while there is no hub.
    await engine.requestAvatar(NUMBER);
    assert.deepEqual(linkStub.getRequestAvatarCalls(), []);
    // The phone connects for the first time this session: the
    // remembered request is re-asked at once — before the fix the
    // first-connect branch returned without flushing, so the avatar
    // waited on the snapshot-final flush (or a thread open).
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    await tick();
    assert.deepEqual(linkStub.getRequestAvatarCalls(), [
      { number: NUMBER },
    ]);
    await shutDown(engine);
  });

  test("a cached avatar never goes on the wire", async () => {
    // The photo is already on disk from a previous session.
    const dir = await mkdtemp(join(tmpdir(), "relay-avatar-cache-"));
    try {
      setFsRoot(dir);
      await mkdir(join(dir, "avatars", HUB_ID), { recursive: true });
      await writeFile(join(dir, AVATAR_PATH), new Uint8Array([0xff, 0xd8, 0xff]));
      seedReturningHub();
      seedContact(AVATAR_PATH);
      const contactsChanged = { count: 0 };
      const engine = new SyncEngine(makeCallbacks(contactsChanged));
      assert.equal(await engine.init(), true);
      await engine.loadCache();
      // Cached at open: a display URL with no phone involved.
      assert.notEqual(engine.avatarFor(NUMBER)?.src, null);
      // The list's mount-time request, still disconnected: served
      // from the local file, nothing on the wire.
      await engine.requestAvatar(NUMBER);
      assert.deepEqual(linkStub.getRequestAvatarCalls(), []);
      // Connecting must not re-download it either: the first-connect
      // flush serves the cached file instead of asking the phone.
      await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
      await tick();
      assert.deepEqual(linkStub.getRequestAvatarCalls(), []);
      assert.notEqual(engine.avatarFor(NUMBER)?.src, null);
      await shutDown(engine);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the snapshot-final flush still re-asks what connect could not resolve", async () => {
    seedReturningHub();
    seedContact(null);
    const contactsChanged = { count: 0 };
    const engine = new SyncEngine(makeCallbacks(contactsChanged));
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    // A request for a number the directory doesn't know yet (the
    // list mounts before the snapshot populates it): remembered.
    await engine.requestAvatar(UNKNOWN_NUMBER);
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    await tick();
    // The first-connect flush is non-final: still unresolvable, so
    // it stays pending — nothing asked yet.
    assert.deepEqual(linkStub.getRequestAvatarCalls(), []);
    // The snapshot completes the directory: the final flush re-asks
    // and the download starts.
    await linkStub.emitSyncMessage({
      type: "contacts",
      contacts: [
        {
          display_name: "New Person",
          phones: [UNKNOWN_NUMBER],
          has_photo: true,
          photo_updated_at: 3,
        },
      ],
      has_more: false,
    });
    await tick();
    assert.deepEqual(linkStub.getRequestAvatarCalls(), [
      { number: UNKNOWN_NUMBER },
    ]);
    await shutDown(engine);
  });

  test("concurrent requests for the same cached avatar both serve, no wire", async () => {
    // The detail pane and a list row can ask for the same photo at
    // once (a thread open while the list mounts). Both must see the
    // URL, nothing goes on the wire, and serving an already-resolved
    // avatar notifies nobody (no spurious re-render).
    //
    // NOTE: this pins the end state, not the resolve race itself.
    // In node the race can't trigger: loadCache pre-resolves the URL
    // here, and even without that, the first caller's whole resolve
    // chain is microtasks, which drain before the second caller's
    // stat callback runs — so the second caller always finds the URL
    // set. The race fix (`resolveAvatarUrl` awaiting an in-flight
    // resolve) is verified by inspection + the TEMP-DIAG strand line
    // in serveCachedAvatar on device.
    const dir = await mkdtemp(join(tmpdir(), "relay-avatar-cache-"));
    try {
      setFsRoot(dir);
      await mkdir(join(dir, "avatars", HUB_ID), { recursive: true });
      await writeFile(join(dir, AVATAR_PATH), new Uint8Array([0xff, 0xd8, 0xff]));
      seedReturningHub();
      seedContact(AVATAR_PATH);
      const contactsChanged = { count: 0 };
      const engine = new SyncEngine(makeCallbacks(contactsChanged));
      assert.equal(await engine.init(), true);
      await engine.loadCache();
      assert.notEqual(engine.avatarFor(NUMBER)?.src, null);
      const notified = contactsChanged.count;
      await Promise.all([
        engine.requestAvatar(NUMBER),
        engine.requestAvatar(NUMBER),
      ]);
      assert.notEqual(engine.avatarFor(NUMBER)?.src, null);
      assert.deepEqual(linkStub.getRequestAvatarCalls(), []);
      assert.equal(contactsChanged.count, notified);
      await shutDown(engine);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a stale cached path still falls through to a re-download", async () => {
    // The directory holds a path whose file is gone (deleted out
    // from under the cache): serveCachedAvatar reports no-file, and
    // the request must fall through to the download path — not get
    // remembered as a no-url miss. (This pins the branch the
    // no-url-remember restructure shares the code with.)
    const dir = await mkdtemp(join(tmpdir(), "relay-avatar-cache-"));
    try {
      setFsRoot(dir);
      // No file written: the stored path is stale.
      seedReturningHub();
      seedContact(AVATAR_PATH);
      const contactsChanged = { count: 0 };
      const engine = new SyncEngine(makeCallbacks(contactsChanged));
      assert.equal(await engine.init(), true);
      await engine.loadCache();
      // Disconnected: remembered, nothing on the wire.
      await engine.requestAvatar(NUMBER);
      assert.deepEqual(linkStub.getRequestAvatarCalls(), []);
      // Connect: the flush re-asks, the downloader clears the stale
      // path and starts a fresh download.
      await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
      await tick();
      assert.deepEqual(linkStub.getRequestAvatarCalls(), [
        { number: NUMBER },
      ]);
      // The stale path cleared (the avatar shows initials until the
      // fresh download lands).
      assert.equal(engine.avatarFor(NUMBER), null);
      await shutDown(engine);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed avatar download retries on the next render-time request", async () => {
    seedReturningHub();
    seedContact(null);
    const contactsChanged = { count: 0 };
    const engine = new SyncEngine(makeCallbacks(contactsChanged));
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
    await tick();
    // First request: the phone is asked.
    await engine.requestAvatar(NUMBER);
    await tick();
    assert.deepEqual(linkStub.getRequestAvatarCalls(), [
      { number: NUMBER },
    ]);
    // The phone refuses: the download fails, and the failure is
    // sticky in the downloader.
    await linkStub.emitSyncMessage({
      type: "attachment_error",
      attachment_id: `avatar:${NUMBER}`,
    });
    await tick();
    // A render-time re-request (a navigation back to the
    // conversation) retries: without the clearFailed, the
    // downloader would refuse the failed id and the avatar would
    // stay blank for the session — no flush would revive it either,
    // because the address left the pending set before the download.
    await engine.requestAvatar(NUMBER);
    await tick();
    assert.deepEqual(linkStub.getRequestAvatarCalls(), [
      { number: NUMBER },
      { number: NUMBER },
    ]);
    await shutDown(engine);
  });
});
