/**
 * node:test for the round-74 profile sync — the profile surface:
 *
 * - `parseOwnProfile` / `parsePeerProfiles` (`src/lib/sync.ts`):
 *   the phone's `own_profile` / `peer_profiles` snapshots under
 *   their wire names (`display_name`, `phone_number`,
 *   `avatar_base64`, `avatar_hash`, `updated_at`, plus
 *   `address` per peer). The name is capped at 50 chars and the
 *   avatar at 12,000 base64 chars; longer is malformed, never
 *   truncated. A missing or wrong-typed field is malformed and
 *   yields null (the caller drops it, keeping the last-known
 *   profile); a single bad peer entry is dropped, not fatal.
 * - The override rule (`src/lib/types.ts` — `resolvePeerProfile`):
 *   contact name > pushed name > number; contact photo > pushed
 *   avatar > null (the initial disc), each half independent.
 * - The engine plumbing: a snapshot frame replaces the desktop's
 *   profile / peer profiles wholesale and emits
 *   `onOwnProfileChanged` / `onPeerProfilesChanged`; a malformed
 *   frame emits nothing and keeps the last-known values.
 * - The write-back (`SyncEngine.setProfile`): the `set_profile`
 *   frame goes out through the link stub; a refused
 *   `action_result` reverts through `onActionReverted`; an
 *   accepted one reverts nothing (the hub re-sends the full
 *   `own_profile` frame as the confirmation); a frame that never
 *   leaves (invoke failure) reverts at once with `not_connected`.
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-e2e-hooks.mjs`, registered below — the shared hook
 * file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/profile.test.ts
 */
import { register } from "node:module";

register("./sync-e2e-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  parseOwnProfile,
  parsePeerProfiles,
  SyncEngine,
} = await import("../src/lib/sync.ts");
const {
  peerAvatarSrc,
  resolvePeerProfile,
} = await import("../src/lib/types.ts");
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

function profileFrame(overrides = {}) {
  return {
    type: "own_profile",
    display_name: "Kristin",
    phone_number: "+15551234567",
    avatar_base64: "aGVsbG8=",
    avatar_hash: "0123456789abcdef",
    updated_at: 1700000000000,
    ...overrides,
  };
}

function peerFrame(overrides = {}) {
  return {
    type: "peer_profiles",
    profiles: [
      {
        address: "33612345678",
        display_name: "Bob",
        avatar_base64: "aGVsbG8=",
        avatar_hash: "0123456789abcdef",
        updated_at: 1700000000000,
      },
    ],
    ...overrides,
  };
}

describe("parseOwnProfile", () => {
  test("a full snapshot parses under the desktop names", () => {
    assert.deepEqual(parseOwnProfile(profileFrame()), {
      displayName: "Kristin",
      phoneNumber: "+15551234567",
      avatarBase64: "aGVsbG8=",
      avatarHash: "0123456789abcdef",
      updatedAtMs: 1700000000000,
    });
  });

  test("nulls parse: a cleared name and no avatar", () => {
    assert.deepEqual(
      parseOwnProfile(
        profileFrame({
          display_name: null,
          avatar_base64: null,
          avatar_hash: null,
          phone_number: null,
        }),
      ),
      {
        displayName: null,
        phoneNumber: null,
        avatarBase64: null,
        avatarHash: null,
        updatedAtMs: 1700000000000,
      },
    );
  });

  test("a missing field is malformed (null)", () => {
    const frame = profileFrame();
    delete frame.display_name;
    assert.equal(parseOwnProfile(frame), null);
    const noTime = profileFrame();
    delete noTime.updated_at;
    assert.equal(parseOwnProfile(noTime), null);
  });

  test("a wrong-typed field is malformed (null)", () => {
    assert.equal(
      parseOwnProfile(profileFrame({ display_name: 42 })),
      null,
    );
    assert.equal(
      parseOwnProfile(profileFrame({ updated_at: "1700000000000" })),
      null,
    );
  });

  test("an over-long name is malformed, never truncated", () => {
    assert.equal(
      parseOwnProfile(profileFrame({ display_name: "A".repeat(51) })),
      null,
    );
    assert.notEqual(
      parseOwnProfile(profileFrame({ display_name: "A".repeat(50) })),
      null,
    );
  });

  test("an over-long avatar is malformed, never truncated", () => {
    assert.equal(
      parseOwnProfile(profileFrame({ avatar_base64: "A".repeat(12001) })),
      null,
    );
    assert.notEqual(
      parseOwnProfile(profileFrame({ avatar_base64: "A".repeat(12000) })),
      null,
    );
  });

  test("a malformed hash is malformed (null)", () => {
    assert.equal(
      parseOwnProfile(profileFrame({ avatar_hash: "xyz" })),
      null,
    );
    assert.equal(
      parseOwnProfile(profileFrame({ avatar_hash: "0123456789ABCDEF" })),
      null,
    );
  });
});

describe("parsePeerProfiles", () => {
  test("a full set parses, keyed by address", () => {
    assert.deepEqual(parsePeerProfiles(peerFrame()), [
      {
        address: "33612345678",
        displayName: "Bob",
        avatarBase64: "aGVsbG8=",
        avatarHash: "0123456789abcdef",
        updatedAtMs: 1700000000000,
      },
    ]);
  });

  test("an empty list parses as an empty list (a real state — it clears)", () => {
    assert.deepEqual(parsePeerProfiles(peerFrame({ profiles: [] })), []);
  });

  test("a missing profiles field is malformed (null)", () => {
    const frame = peerFrame();
    delete frame.profiles;
    assert.equal(parsePeerProfiles(frame), null);
  });

  test("one bad entry is dropped, not fatal", () => {
    const frame = peerFrame({
      profiles: [
        {
          address: "33612345678",
          display_name: "Bob",
          avatar_base64: null,
          avatar_hash: null,
          updated_at: 1700000000000,
        },
        {
          // No address: dropped.
          display_name: "Ghost",
          avatar_base64: null,
          avatar_hash: null,
          updated_at: 1,
        },
        {
          address: "33687654321",
          // Over-long name: dropped.
          display_name: "C".repeat(51),
          avatar_base64: null,
          avatar_hash: null,
          updated_at: 1,
        },
      ],
    });
    assert.deepEqual(parsePeerProfiles(frame), [
      {
        address: "33612345678",
        displayName: "Bob",
        avatarBase64: null,
        avatarHash: null,
        updatedAtMs: 1700000000000,
      },
    ]);
  });
});

describe("resolvePeerProfile", () => {
  const peer = {
    address: "33612345678",
    displayName: "Bob",
    avatarBase64: "aGVsbG8=",
    avatarHash: "0123456789abcdef",
    updatedAtMs: 1700000000000,
  };

  test("no contact and no pushed profile falls back to the number and no avatar", () => {
    assert.deepEqual(
      resolvePeerProfile(null, null, null, "+33612345678"),
      { displayName: "+33612345678", avatarSrc: null },
    );
  });

  test("a pushed profile supplies the name and the avatar data URL", () => {
    assert.deepEqual(
      resolvePeerProfile(null, null, peer, "+33612345678"),
      {
        displayName: "Bob",
        avatarSrc: "data:image/jpeg;base64,aGVsbG8=",
      },
    );
  });

  test("a contact name wins over the pushed name, the pushed avatar still shows", () => {
    assert.deepEqual(
      resolvePeerProfile("Robert", null, peer, "+33612345678"),
      {
        displayName: "Robert",
        avatarSrc: "data:image/jpeg;base64,aGVsbG8=",
      },
    );
  });

  test("a contact photo wins over the pushed avatar, the pushed name still shows", () => {
    assert.deepEqual(
      resolvePeerProfile(null, "asset://photo.jpg", peer, "+33612345678"),
      { displayName: "Bob", avatarSrc: "asset://photo.jpg" },
    );
  });

  test("a blank contact name counts as absent", () => {
    assert.equal(
      resolvePeerProfile("   ", null, peer, "+33612345678").displayName,
      "Bob",
    );
  });

  test("peerAvatarSrc is null without a thumbnail", () => {
    assert.equal(peerAvatarSrc(null), null);
    assert.equal(peerAvatarSrc({ ...peer, avatarBase64: null }), null);
  });
});

describe("SyncEngine profile sync", () => {
  beforeEach(() => {
    dbStub.resetSyncE2eDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("an own_profile frame replaces wholesale + notifies", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onOwnProfileChanged: (profile) => received.push({ ...profile }),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(profileFrame());
    await linkStub.emitSyncMessage(
      profileFrame({ display_name: "Kris", avatar_base64: null, avatar_hash: null }),
    );
    // Wholesale replace: the second frame clears the avatar (it
    // does not merge with the first frame's thumbnail).
    assert.deepEqual(received, [
      {
        displayName: "Kristin",
        phoneNumber: "+15551234567",
        avatarBase64: "aGVsbG8=",
        avatarHash: "0123456789abcdef",
        updatedAtMs: 1700000000000,
      },
      {
        displayName: "Kris",
        phoneNumber: "+15551234567",
        avatarBase64: null,
        avatarHash: null,
        updatedAtMs: 1700000000000,
      },
    ]);
  });

  test("a malformed own_profile frame emits nothing", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onOwnProfileChanged: (profile) => received.push({ ...profile }),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(profileFrame({ display_name: "A".repeat(51) }));
    const frame = profileFrame();
    delete frame.updated_at;
    await linkStub.emitSyncMessage(frame);
    assert.deepEqual(received, []);
  });

  test("a peer_profiles frame replaces wholesale + notifies, an empty list clears", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onPeerProfilesChanged: (profiles) =>
          received.push(profiles.map((p) => ({ ...p }))),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(peerFrame());
    await linkStub.emitSyncMessage(peerFrame({ profiles: [] }));
    assert.deepEqual(received, [
      [
        {
          address: "33612345678",
          displayName: "Bob",
          avatarBase64: "aGVsbG8=",
          avatarHash: "0123456789abcdef",
          updatedAtMs: 1700000000000,
        },
      ],
      [],
    ]);
  });

  test("a malformed peer_profiles frame emits nothing", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onPeerProfilesChanged: (profiles) => received.push(profiles),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({ type: "peer_profiles" });
    assert.deepEqual(received, []);
  });

  test("setProfile sends through the link stub", async () => {
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await engine.setProfile("Kristin", "aGVsbG8=");
    await engine.setProfile(null, null);
    assert.deepEqual(linkStub.getSetProfileCalls(), [
      { displayName: "Kristin", avatarBase64: "aGVsbG8=" },
      { displayName: null, avatarBase64: null },
    ]);
  });

  test("a refused set_profile reverts", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_profile",
      ok: false,
      code: "internal",
      message: "Your phone couldn't apply this change.",
    });
    assert.deepEqual(reverted, [
      {
        action: "set_profile",
        code: "internal",
        message: "Your phone couldn't apply this change.",
      },
    ]);
  });

  test("an accepted set_profile reverts nothing", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_profile",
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
    await engine.setProfile("Kristin", null);
    assert.deepEqual(reverted, [
      {
        action: "set_profile",
        code: "not_connected",
        message: "not connected",
      },
    ]);
  });
});
