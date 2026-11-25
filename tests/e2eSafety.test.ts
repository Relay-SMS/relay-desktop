/**
 * node:test for the round-42 E2E safety numbers + in-thread
 * notices: the `e2e_safety_numbers` / `e2e_notices` frame parsers in
 * `src/lib/sync.ts`, the notice wordings in `src/lib/e2e.ts`, and
 * the engine plumbing (full-set replace, cache, verify/retry
 * commands, `action_result` reverts). The phone is the source of
 * truth for both sets, and the safety number is stored verbatim —
 * the desktop never derives or reformats it. The engine runs
 * against in-memory `./db` / `./link` stubs (see
 * `tests/sync-e2e-hooks.mjs`, registered below — the shared hook
 * file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/e2eSafety.test.ts
 */
import { register } from "node:module";

register("./sync-e2e-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { parseE2eSafetyNumbers, parseE2eNotices, SyncEngine } = await import(
  "../src/lib/sync.ts"
);
const { e2eNoticeName, e2eNoticeText, resolveE2ePeerAddress } = await import(
  "../src/lib/e2e.ts"
);
const dbStub = await import("./stubs/sync-e2e-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");

const NUMBER = "12345 67890 12345 67890 12345 67890 12345 67890 12345 67890 12345 67890";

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

describe("parseE2eSafetyNumbers", () => {
  test("a full set parses, sorted by address", () => {
    assert.deepEqual(
      parseE2eSafetyNumbers({
        type: "e2e_safety_numbers",
        peers: [
          {
            address: "+33622222222",
            state: "probing",
            safety_number: null,
            verified: false,
          },
          {
            address: "+33611111111",
            state: "encrypted",
            safety_number: NUMBER,
            verified: true,
          },
        ],
      }),
      [
        {
          address: "+33611111111",
          state: "encrypted",
          safetyNumber: NUMBER,
          verified: true,
        },
        {
          address: "+33622222222",
          state: "probing",
          safetyNumber: null,
          verified: false,
        },
      ],
    );
  });

  test("the safety number is stored verbatim — never reformatted", () => {
    const [peer] = parseE2eSafetyNumbers({
      type: "e2e_safety_numbers",
      peers: [
        {
          address: "+33611111111",
          state: "encrypted",
          safety_number: "  12345   67890  ",
          verified: false,
        },
      ],
    });
    // Whitespace and all: the desktop shows exactly what the phone
    // derived, so the two can never disagree.
    assert.equal(peer.safetyNumber, "  12345   67890  ");
  });

  test("an empty set parses to an empty list", () => {
    assert.deepEqual(
      parseE2eSafetyNumbers({ type: "e2e_safety_numbers", peers: [] }),
      [],
    );
  });

  test("a missing or non-array field parses to an empty list", () => {
    assert.deepEqual(parseE2eSafetyNumbers({ type: "e2e_safety_numbers" }), []);
    assert.deepEqual(parseE2eSafetyNumbers({}), []);
    assert.deepEqual(
      parseE2eSafetyNumbers({ type: "e2e_safety_numbers", peers: "nope" }),
      [],
    );
  });

  test("rows without an address are dropped", () => {
    assert.deepEqual(
      parseE2eSafetyNumbers({
        type: "e2e_safety_numbers",
        peers: [
          { state: "encrypted", safety_number: NUMBER, verified: true },
          { address: "", state: "encrypted", safety_number: NUMBER },
          { address: "+33611111111", state: "encrypted", safety_number: NUMBER },
        ],
      }),
      [
        {
          address: "+33611111111",
          state: "encrypted",
          safetyNumber: NUMBER,
          verified: false,
        },
      ],
    );
  });

  test("an unknown state reads as unknown", () => {
    const [peer] = parseE2eSafetyNumbers({
      type: "e2e_safety_numbers",
      peers: [
        {
          address: "+33611111111",
          state: "quantum",
          safety_number: null,
          verified: false,
        },
      ],
    });
    assert.equal(peer.state, "unknown");
  });

  test("a non-string safety number reads as null, verified defaults false", () => {
    const [peer] = parseE2eSafetyNumbers({
      type: "e2e_safety_numbers",
      peers: [
        { address: "+33611111111", state: "encrypted", safety_number: 42 },
      ],
    });
    assert.equal(peer.safetyNumber, null);
    assert.equal(peer.verified, false);
  });

  test("non-record rows are dropped, never a throw", () => {
    assert.deepEqual(
      parseE2eSafetyNumbers({
        type: "e2e_safety_numbers",
        peers: [null, 42, "x", { address: "+33611111111", state: "unknown" }],
      }),
      [
        {
          address: "+33611111111",
          state: "unknown",
          safetyNumber: null,
          verified: false,
        },
      ],
    );
  });
});

describe("parseE2eNotices", () => {
  test("a full set parses, sorted by date", () => {
    assert.deepEqual(
      parseE2eNotices({
        type: "e2e_notices",
        notices: [
          { id: "9", conversation_id: "7", kind: "key_changed", date: 2000 },
          { id: "3", conversation_id: "7", kind: "activated", date: 1000 },
        ],
      }),
      [
        { id: "3", conversationId: "7", kind: "activated", date: 1000 },
        { id: "9", conversationId: "7", kind: "key_changed", date: 2000 },
      ],
    );
  });

  test("an empty set parses to an empty list", () => {
    assert.deepEqual(parseE2eNotices({ type: "e2e_notices", notices: [] }), []);
    assert.deepEqual(parseE2eNotices({}), []);
  });

  test("rows without an id, conversation, or finite date are dropped", () => {
    assert.deepEqual(
      parseE2eNotices({
        type: "e2e_notices",
        notices: [
          { conversation_id: "7", kind: "activated", date: 1000 },
          { id: "4", kind: "activated", date: 1000 },
          { id: "5", conversation_id: "7", kind: "activated" },
          { id: "6", conversation_id: "7", kind: "activated", date: "1000" },
          { id: "7", conversation_id: "7", kind: "activated", date: NaN },
          { id: "8", conversation_id: "7", kind: "activated", date: 1000 },
        ],
      }),
      [{ id: "8", conversationId: "7", kind: "activated", date: 1000 }],
    );
  });

  test("an unknown kind reads as activated (mobile's fallback rule)", () => {
    const [notice] = parseE2eNotices({
      type: "e2e_notices",
      notices: [
        { id: "8", conversation_id: "7", kind: "rekeyed", date: 1000 },
      ],
    });
    assert.equal(notice.kind, "activated");
  });

  test("round 49: the group kinds parse, with their subject", () => {
    assert.deepEqual(
      parseE2eNotices({
        type: "e2e_notices",
        notices: [
          { id: "1", conversation_id: "7", kind: "group_activated", date: 1000 },
          {
            id: "2",
            conversation_id: "7",
            kind: "group_deactivated",
            date: 2000,
            subject: "6105551234",
          },
          {
            id: "3",
            conversation_id: "7",
            kind: "group_key_changed",
            date: 3000,
            subject: "6105555678",
          },
          {
            id: "4",
            conversation_id: "7",
            kind: "group_key_changed_verified",
            date: 4000,
            subject: "6105551234",
          },
        ],
      }),
      [
        { id: "1", conversationId: "7", kind: "group_activated", date: 1000 },
        {
          id: "2",
          conversationId: "7",
          kind: "group_deactivated",
          date: 2000,
          subject: "6105551234",
        },
        {
          id: "3",
          conversationId: "7",
          kind: "group_key_changed",
          date: 3000,
          subject: "6105555678",
        },
        {
          id: "4",
          conversationId: "7",
          kind: "group_key_changed_verified",
          date: 4000,
          subject: "6105551234",
        },
      ],
    );
  });

  test("round 49: a blank or non-string subject reads as absent", () => {
    const [blank, numeric] = parseE2eNotices({
      type: "e2e_notices",
      notices: [
        {
          id: "2",
          conversation_id: "7",
          kind: "group_deactivated",
          date: 2000,
          subject: "",
        },
        {
          id: "3",
          conversation_id: "7",
          kind: "group_deactivated",
          date: 3000,
          subject: 42,
        },
      ],
    });
    assert.equal(blank.subject, undefined);
    assert.equal(numeric.subject, undefined);
  });
});

describe("e2eNoticeText", () => {
  test("activated", () => {
    assert.equal(
      e2eNoticeText("activated", "Alice"),
      "Messages are now end-to-end encrypted.",
    );
  });

  test("key_changed", () => {
    assert.equal(
      e2eNoticeText("key_changed", "Alice"),
      "Alice's security code changed. Messages are still end-to-end encrypted.",
    );
  });

  test("key_changed_verified", () => {
    assert.equal(
      e2eNoticeText("key_changed_verified", "Alice"),
      "Alice's security code changed. Alice was verified — compare the safety number again to confirm it's still them.",
    );
  });

  test("deactivated", () => {
    assert.equal(
      e2eNoticeText("deactivated", "Alice"),
      "Encryption ended — Alice no longer uses Relay",
    );
  });

  test("group_activated names nobody", () => {
    assert.equal(
      e2eNoticeText("group_activated", "Alice"),
      "Messages in this group are now end-to-end encrypted.",
    );
    assert.equal(
      e2eNoticeText("group_activated", null),
      "Messages in this group are now end-to-end encrypted.",
    );
  });

  test("group_deactivated", () => {
    assert.equal(
      e2eNoticeText("group_deactivated", "Alice"),
      "Encryption ended in this group — Alice no longer uses Relay",
    );
  });

  test("group_deactivated without a subject reads subject-less", () => {
    assert.equal(
      e2eNoticeText("group_deactivated", null),
      "Encryption ended in this group.",
    );
  });

  test("group_key_changed", () => {
    assert.equal(
      e2eNoticeText("group_key_changed", "Alice"),
      "Alice's security code changed. Messages in this group are still end-to-end encrypted.",
    );
  });

  test("group_key_changed without a subject reads subject-less", () => {
    assert.equal(
      e2eNoticeText("group_key_changed", null),
      "A member's security code changed. Messages in this group are still end-to-end encrypted.",
    );
  });

  test("group_key_changed_verified", () => {
    assert.equal(
      e2eNoticeText("group_key_changed_verified", "Alice"),
      "Alice's security code changed. Alice was verified — compare the safety number again to confirm it's still them.",
    );
  });

  test("group_key_changed_verified without a subject reads subject-less", () => {
    assert.equal(
      e2eNoticeText("group_key_changed_verified", null),
      "A member's security code changed. They were verified — compare the safety number again to confirm it's still them.",
    );
  });

  test("an unknown kind renders as activated", () => {
    assert.equal(
      e2eNoticeText("rekeyed", "Alice"),
      "Messages are now end-to-end encrypted.",
    );
  });
});

describe("e2eNoticeName (round 49)", () => {
  const resolve = (address) =>
    address === "6105551234" ? "Alice" : null;

  test("a group notice names its subject member", () => {
    assert.equal(
      e2eNoticeName(
        { id: "2", conversationId: "7", kind: "group_deactivated", date: 2000, subject: "6105551234" },
        "Group title",
        resolve,
      ),
      "Alice",
    );
  });

  test("an unknown subject falls back to the formatted number", () => {
    assert.equal(
      e2eNoticeName(
        { id: "2", conversationId: "7", kind: "group_deactivated", date: 2000, subject: "6105555678" },
        "Group title",
        resolve,
      ),
      "(610) 555-5678",
    );
  });

  test("a group notice without a subject answers null (subject-less wording)", () => {
    assert.equal(
      e2eNoticeName(
        { id: "2", conversationId: "7", kind: "group_deactivated", date: 2000 },
        "Group title",
        resolve,
      ),
      null,
    );
  });

  test("a 1:1 notice uses the thread's contact name", () => {
    assert.equal(
      e2eNoticeName(
        { id: "2", conversationId: "7", kind: "deactivated", date: 2000 },
        "Alice",
        resolve,
      ),
      "Alice",
    );
  });
});

describe("resolveE2ePeerAddress (round 48)", () => {
  const keyed = (address) => ({
    address,
    state: "encrypted",
    safetyNumber: NUMBER,
    verified: true,
  });
  const keyless = (address) => ({
    address,
    state: "encrypted",
    safetyNumber: null,
    verified: false,
  });

  test("an exact key wins, as before", () => {
    assert.equal(
      resolveE2ePeerAddress("6108423232", {
        "6108423232": keyed("6108423232"),
        "+16108423232": keyless("+16108423232"),
      }),
      "6108423232",
    );
  });

  test("the fallback prefers the match WITH a safety number over the first match", () => {
    // The legacy +1 row sorts first in the phone's DAO order, so a
    // first-match fallback resolves the keyless row and shows "No
    // safety number yet" for an encrypted peer (device-proven
    // 2026-11-23). The keyed canonical row must win instead.
    assert.equal(
      resolveE2ePeerAddress("(610) 842-3232", {
        "+16108423232": keyless("+16108423232"),
        "6108423232": keyed("6108423232"),
      }),
      "6108423232",
    );
  });

  test("the fallback takes the first match when none holds a number", () => {
    assert.equal(
      resolveE2ePeerAddress("(610) 842-3232", {
        "+16108423232": keyless("+16108423232"),
        "6108423232": keyless("6108423232"),
      }),
      "+16108423232",
    );
  });

  test("no match answers null", () => {
    assert.equal(
      resolveE2ePeerAddress("6108423232", {
        "+33611111111": keyed("+33611111111"),
      }),
      null,
    );
  });
});

describe("e2e engine plumbing", () => {
  beforeEach(() => {
    dbStub.resetSyncE2eDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("an e2e_safety_numbers frame replaces the cache wholesale + notifies", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onE2eSafetyNumbers: (peers) => received.push(peers),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    // The first connect wiped the (foreign) cache and fired the
    // empty sets — clear them so only the frame's set is asserted.
    received.length = 0;
    // A stale peer the phone no longer lists must disappear.
    dbStub.setStoredE2ePeers([
      {
        address: "+33699999999",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
    ]);
    await linkStub.emitSyncMessage({
      type: "e2e_safety_numbers",
      peers: [
        {
          address: "+33611111111",
          state: "encrypted",
          safety_number: NUMBER,
          verified: true,
        },
      ],
    });
    assert.deepEqual(received, [
      [
        {
          address: "+33611111111",
          state: "encrypted",
          safetyNumber: NUMBER,
          verified: true,
        },
      ],
    ]);
    assert.deepEqual(dbStub.getStoredE2ePeers(), [
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
    ]);
  });

  test("an e2e_notices frame replaces the cache wholesale + notifies", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onE2eNotices: (notices) => received.push(notices) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    // The first connect wiped the (foreign) cache and fired the
    // empty sets — clear them so only the frame's set is asserted.
    received.length = 0;
    dbStub.setStoredE2eNotices([
      { id: "99", conversationId: "7", kind: "activated", date: 500 },
    ]);
    await linkStub.emitSyncMessage({
      type: "e2e_notices",
      notices: [
        { id: "3", conversation_id: "7", kind: "activated", date: 1000 },
      ],
    });
    assert.deepEqual(received, [
      [{ id: "3", conversationId: "7", kind: "activated", date: 1000 }],
    ]);
    assert.deepEqual(dbStub.getStoredE2eNotices(), [
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
    ]);
  });

  test("round 49: an e2e_notices frame with a group notice carries its subject", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onE2eNotices: (notices) => received.push(notices) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    received.length = 0;
    await linkStub.emitSyncMessage({
      type: "e2e_notices",
      notices: [
        { id: "1", conversation_id: "7", kind: "group_activated", date: 1000 },
        {
          id: "2",
          conversation_id: "7",
          kind: "group_deactivated",
          date: 2000,
          subject: "6105551234",
        },
      ],
    });
    assert.deepEqual(received, [
      [
        { id: "1", conversationId: "7", kind: "group_activated", date: 1000 },
        {
          id: "2",
          conversationId: "7",
          kind: "group_deactivated",
          date: 2000,
          subject: "6105551234",
        },
      ],
    ]);
    assert.deepEqual(dbStub.getStoredE2eNotices(), [
      { id: "1", conversationId: "7", kind: "group_activated", date: 1000 },
      {
        id: "2",
        conversationId: "7",
        kind: "group_deactivated",
        date: 2000,
        subject: "6105551234",
      },
    ]);
  });

  test("loadCache seeds both sets from the cache", async () => {
    dbStub.setStoredE2ePeers([
      {
        address: "+33611111111",
        state: "encrypted",
        safetyNumber: NUMBER,
        verified: true,
      },
    ]);
    dbStub.setStoredE2eNotices([
      { id: "3", conversationId: "7", kind: "activated", date: 1000 },
    ]);
    const peers = [];
    const notices = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onE2eSafetyNumbers: (p) => peers.push(p),
        onE2eNotices: (n) => notices.push(n),
      }),
    );
    assert.equal(await engine.init(), true);
    await engine.loadCache();
    assert.deepEqual(peers, [
      [
        {
          address: "+33611111111",
          state: "encrypted",
          safetyNumber: NUMBER,
          verified: true,
        },
      ],
    ]);
    assert.deepEqual(notices, [
      [{ id: "3", conversationId: "7", kind: "activated", date: 1000 }],
    ]);
  });

  test("setE2eVerified + retryE2eProbe send through the link stub", async () => {
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await engine.setE2eVerified("+33611111111", true);
    await engine.setE2eVerified("+33611111111", false);
    await engine.retryE2eProbe("+33622222222");
    await engine.retryE2eProbe("+33622222222", "alternate");
    assert.deepEqual(linkStub.getSetE2eVerifiedCalls(), [
      { address: "+33611111111", verified: true },
      { address: "+33611111111", verified: false },
    ]);
    assert.deepEqual(linkStub.getRetryE2eProbeCalls(), [
      { address: "+33622222222", method: "standard" },
      { address: "+33622222222", method: "alternate" },
    ]);
  });

  test("a refused set_e2e_verified reverts with the echoed address", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_e2e_verified",
      address: "+33611111111",
      ok: false,
      code: "internal",
      message: "Your phone couldn't apply this change.",
    });
    assert.deepEqual(reverted, [
      {
        action: "set_e2e_verified",
        address: "+33611111111",
        code: "internal",
        message: "Your phone couldn't apply this change.",
      },
    ]);
  });

  test("a refused retry_e2e_probe reports with the echoed address", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "retry_e2e_probe",
      address: "+33622222222",
      ok: false,
      code: "internal",
      message: "Your phone couldn't apply this change.",
    });
    assert.deepEqual(reverted, [
      {
        action: "retry_e2e_probe",
        address: "+33622222222",
        code: "internal",
        message: "Your phone couldn't apply this change.",
      },
    ]);
  });

  test("an accepted e2e action reverts nothing", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_e2e_verified",
      address: "+33611111111",
      ok: true,
    });
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "retry_e2e_probe",
      address: "+33622222222",
      ok: true,
    });
    assert.deepEqual(reverted, []);
  });

  test("an accepted retry with budget_exhausted reports the probe result, never a revert", async () => {
    const reverted = [];
    const results = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onActionReverted: (info) => reverted.push(info),
        onE2eProbeResult: (info) => results.push(info),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "retry_e2e_probe",
      address: "+33622222222",
      ok: true,
      budget_exhausted: true,
    });
    // The retry SUCCEEDED — nothing reverts. The budget flag rides
    // the probe result so the app can show its own notice.
    assert.deepEqual(reverted, []);
    assert.deepEqual(results, [
      {
        address: "+33622222222",
        ok: true,
        budgetExhausted: true,
      },
    ]);
  });

  test("an accepted retry without the flag reports budgetExhausted false", async () => {
    const results = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onE2eProbeResult: (info) => results.push(info),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "retry_e2e_probe",
      address: "+33622222222",
      ok: true,
    });
    assert.deepEqual(results, [
      {
        address: "+33622222222",
        ok: true,
        budgetExhausted: false,
      },
    ]);
  });

  test("a refused retry reports the probe result AND the revert, with the phone's code and message", async () => {
    const reverted = [];
    const results = [];
    const engine = new SyncEngine(
      makeCallbacks({
        onActionReverted: (info) => reverted.push(info),
        onE2eProbeResult: (info) => results.push(info),
      }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "retry_e2e_probe",
      address: "+33622222222",
      ok: false,
      code: "rate_limited",
      message: "Too many encryption checks for this contact — try again later.",
    });
    // Both readers fire: the result clears the box's RETRYING state,
    // the revert drives the failure dialog with the phone's message.
    assert.deepEqual(results, [
      {
        address: "+33622222222",
        ok: false,
        code: "rate_limited",
        message:
          "Too many encryption checks for this contact — try again later.",
        budgetExhausted: false,
      },
    ]);
    assert.deepEqual(reverted, [
      {
        action: "retry_e2e_probe",
        address: "+33622222222",
        code: "rate_limited",
        message:
          "Too many encryption checks for this contact — try again later.",
      },
    ]);
  });

  test("a frame that never leaves reverts at once with not_connected", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    linkStub.failNextE2eCommand();
    await engine.setE2eVerified("+33611111111", true);
    linkStub.failNextE2eCommand();
    await engine.retryE2eProbe("+33622222222");
    assert.deepEqual(reverted, [
      {
        action: "set_e2e_verified",
        address: "+33611111111",
        code: "not_connected",
        message: "not connected",
      },
      {
        action: "retry_e2e_probe",
        address: "+33622222222",
        code: "not_connected",
        message: "not connected",
      },
    ]);
  });
});
