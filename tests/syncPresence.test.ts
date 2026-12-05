/**
 * node:test for round 69, item 3 — the engine half:
 *
 * - Presence (`SyncEngine.onPresence` in `src/lib/sync.ts`): a
 *   VIEWING frame records the peer's last-seen time (receipt time on
 *   this desktop's clock — the frame's `t` is never used) and emits a
 *   snapshot; a STOP records nothing (the last-seen timestamp is the
 *   last VIEWING); malformed frames are dropped silently; a group
 *   frame records the viewing MEMBER per-member (round 72, item 3)
 *   and emits the group snapshot instead of the 1:1 one.
 * - Read receipts (`mapWireMessage` / `onMessageUpdated`): an outgoing
 *   message carrying `read_at` maps to status `read` with the
 *   first-read time, and a `message_updated` carrying `read_at`
 *   patches the row the same way.
 * - Read-receipt send (`SyncEngine.sendReadReceipt`): the
 *   `send_read_receipt` frame goes out once per watermark — a second
 *   send at or below the last watermark sends nothing.
 * - Round 73 — group presence snapshot + persistence: the snapshot's
 *   per-member `sender` entries route into the group map (wholesale
 *   replace), the group map persists under its own localStorage key
 *   and seeds the map on restart, and a live frame for an unknown
 *   conversation is dropped until the list names it.
 *
 * The engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncPresence.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { SyncEngine, mapWireMessage } = await import("../src/lib/sync.ts");
const { ContactDirectory } = await import("../src/lib/contacts.ts");
const dbStub = await import("./stubs/sync-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");
const coreStub = await import("./stubs/tauri-api-core.mjs");

const HUB_ID = "hub-1";
const CONV_1 = "123";
const CONV_GROUP = "456";
const ALICE = "+14845551234";
const BOB = "+14845555678";
/** The canonical (10-digit) forms the engine keys group members by. */
const ALICE_CANONICAL = "4845551234";
const BOB_CANONICAL = "4845555678";
const NOW = 1_800_000_000_000;

function makeCallbacks(captured) {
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
    onMessageUpdated: (conversationId, messageId, patch) =>
      captured.updated.push({ conversationId, messageId, patch }),
    onConversationRead: noop,
    onTypingChanged: noop,
    onPresenceChanged: (presence) =>
      captured.presence.push({ ...presence }),
    onGroupPresenceChanged: (presence) =>
      captured.groupPresence.push(
        Object.fromEntries(
          Object.entries(presence).map(([id, members]) => [
            id,
            { ...members },
          ]),
        ),
      ),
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
async function driveToLive(engine) {
  await engine.handleConnection({ state: "connected", hub_id: HUB_ID });
  await linkStub.emitSyncMessage({
    type: "sync_started",
    mode: "full",
    total_messages: 0,
    hub_is_default_sms: true,
  });
  await linkStub.emitSyncMessage({ type: "sync_complete" });
}

function presenceFrame(overrides) {
  return {
    type: "presence",
    conversation_id: CONV_1,
    sender: ALICE,
    viewing: true,
    t: 1732800000000,
    ...overrides,
  };
}

/**
 * Teach the engine CONV_1 is a 1:1 conversation (the launch list):
 * round 73 drops a live `presence` frame for an id the list has not
 * named yet (it cannot tell group from 1:1), so the 1:1 tests name
 * the conversation first — the real launch order.
 */
async function teachOneToOne() {
  await linkStub.emitSyncMessage({
    type: "conversation_updated",
    conversation: {
      id: CONV_1,
      title: "Alice",
      addresses: [ALICE],
      last_message_preview: "",
      last_message_at: 0,
      unread: 0,
      message_count: 0,
      pinned: false,
      archived: false,
      muted: false,
      blocked: false,
    },
  });
}

/** Fake the Tauri webview so `isTauri()` passes (link wrappers). */
function installFakeBridge() {
  globalThis.window = { __TAURI_INTERNALS__: {} };
}

/**
 * Teach the engine CONV_GROUP is a group (the launch list): two
 * addresses, so `isGroupById` names it a group.
 */
async function teachGroup() {
  await linkStub.emitSyncMessage({
    type: "conversation_updated",
    conversation: {
      id: CONV_GROUP,
      title: "Group",
      addresses: [ALICE, BOB],
      last_message_preview: "",
      last_message_at: 0,
      unread: 0,
      message_count: 0,
      pinned: false,
      archived: false,
      muted: false,
      blocked: false,
    },
  });
}

function removeFakeBridge() {
  delete globalThis.window;
}

/** Minimal in-memory localStorage, installed as `window` per test. */
function installFakeStorage() {
  const store = new Map();
  globalThis.window = {
    __TAURI_INTERNALS__: {},
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, String(value));
      },
      removeItem: (key) => {
        store.delete(key);
      },
      clear: () => store.clear(),
    },
  };
  return store;
}

function newEngine(captured) {
  return new SyncEngine(makeCallbacks(captured));
}

describe("round 69 — presence engine state", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    installFakeBridge();
  });
  test("VIEWING records receipt time and emits a snapshot", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachOneToOne();
      const before = Date.now();
      await linkStub.emitSyncMessage(presenceFrame({}));
      const after = Date.now();
      assert.equal(captured.presence.length, 1);
      const lastSeen = captured.presence[0][CONV_1];
      assert.equal(typeof lastSeen, "number");
      assert.ok(lastSeen >= before && lastSeen <= after);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a forwarded STOP stamps last-seen (boot answers are never forwarded)", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachOneToOne();
      await linkStub.emitSyncMessage(presenceFrame({}));
      await linkStub.emitSyncMessage(presenceFrame({ viewing: false }));
      assert.equal(captured.presence.length, 2);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a heartbeat refreshes the last-seen time", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachOneToOne();
      await linkStub.emitSyncMessage(presenceFrame({}));
      const first = captured.presence[0][CONV_1];
      await new Promise((resolve) => setTimeout(resolve, 5));
      await linkStub.emitSyncMessage(presenceFrame({}));
      assert.equal(captured.presence.length, 2);
      assert.ok(captured.presence[1][CONV_1] >= first);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("malformed frames are dropped silently", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage(presenceFrame({ conversation_id: "" }));
      await linkStub.emitSyncMessage(presenceFrame({ sender: "" }));
      await linkStub.emitSyncMessage(presenceFrame({ viewing: "yes" }));
      await linkStub.emitSyncMessage(presenceFrame({ viewing: undefined }));
      assert.deepEqual(captured.presence, []);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a group frame records the viewing member (round 72, item 3)", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      // Teach the engine the conversation is a group first.
      await linkStub.emitSyncMessage({
        type: "conversation_updated",
        conversation: {
          id: CONV_GROUP,
          title: "Group",
          addresses: [ALICE, BOB],
          last_message_preview: "",
          last_message_at: 0,
          unread: 0,
          message_count: 0,
          pinned: false,
          archived: false,
          muted: false,
          blocked: false,
        },
      });
      const before = Date.now();
      await linkStub.emitSyncMessage(
        presenceFrame({ conversation_id: CONV_GROUP, sender: BOB }),
      );
      const after = Date.now();
      // The 1:1 snapshot stays empty — the member lands in the
      // group snapshot instead, keyed by the canonical sender.
      assert.deepEqual(captured.presence, []);
      assert.equal(captured.groupPresence.length, 1);
      const memberSeen =
        captured.groupPresence[0][CONV_GROUP]?.[BOB_CANONICAL];
      assert.equal(typeof memberSeen, "number");
      assert.ok(memberSeen >= before && memberSeen <= after);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a second member joins the same group's map", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage({
        type: "conversation_updated",
        conversation: {
          id: CONV_GROUP,
          title: "Group",
          addresses: [ALICE, BOB],
          last_message_preview: "",
          last_message_at: 0,
          unread: 0,
          message_count: 0,
          pinned: false,
          archived: false,
          muted: false,
          blocked: false,
        },
      });
      await linkStub.emitSyncMessage(
        presenceFrame({ conversation_id: CONV_GROUP, sender: ALICE }),
      );
      await linkStub.emitSyncMessage(
        presenceFrame({ conversation_id: CONV_GROUP, sender: BOB }),
      );
      assert.equal(captured.groupPresence.length, 2);
      const members = captured.groupPresence[1][CONV_GROUP];
      assert.deepEqual(
        Object.keys(members).sort(),
        [ALICE_CANONICAL, BOB_CANONICAL].sort(),
      );
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a group STOP stamps the member's last-seen", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage({
        type: "conversation_updated",
        conversation: {
          id: CONV_GROUP,
          title: "Group",
          addresses: [ALICE, BOB],
          last_message_preview: "",
          last_message_at: 0,
          unread: 0,
          message_count: 0,
          pinned: false,
          archived: false,
          muted: false,
          blocked: false,
        },
      });
      await linkStub.emitSyncMessage(
        presenceFrame({ conversation_id: CONV_GROUP, sender: BOB }),
      );
      await linkStub.emitSyncMessage(
        presenceFrame({
          conversation_id: CONV_GROUP,
          sender: BOB,
          viewing: false,
        }),
      );
      // VIEWING and the forwarded STOP both stamp (boot-answer
      // STOPs are never forwarded by the hub).
      assert.equal(captured.groupPresence.length, 2);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });
});

describe("round 69 — read_at wire mapping", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    installFakeBridge();
  });

  const directory = new ContactDirectory();

  function wireMessage(overrides) {
    return {
      id: "m1",
      conversation_id: CONV_1,
      address: ALICE,
      body: "hi",
      type: "sms",
      direction: "outgoing",
      date: NOW - 60_000,
      date_sent: null,
      read: false,
      starred: false,
      status: "delivered",
      error_code: null,
      reply_to_message_id: null,
      reaction: null,
      attachments: [],
      ...overrides,
    };
  }

  test("outgoing + read_at maps to status read with the first-read time", () => {
    const mapped = mapWireMessage(
      wireMessage({ read_at: NOW - 1_000 }),
      false,
      directory,
    );
    assert.equal(mapped.status, "read");
    assert.equal(mapped.readAt, NOW - 1_000);
  });

  test("outgoing without read_at keeps its wire status and no readAt", () => {
    const mapped = mapWireMessage(wireMessage({}), false, directory);
    assert.equal(mapped.status, "delivered");
    assert.equal(mapped.readAt, undefined);
  });

  test("a wire status of read also maps to read (older-hub forward compat)", () => {
    const mapped = mapWireMessage(
      wireMessage({ status: "read" }),
      false,
      directory,
    );
    assert.equal(mapped.status, "read");
  });

  test("message_updated with read_at patches status + readAt", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage({
        type: "message_updated",
        message_id: "m1",
        conversation_id: CONV_1,
        read_at: NOW - 2_000,
      });
      assert.deepEqual(captured.updated, [
        {
          conversationId: CONV_1,
          messageId: "m1",
          patch: { status: "read", readAt: NOW - 2_000 },
        },
      ]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("message_updated without read_at patches nothing new", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage({
        type: "message_updated",
        message_id: "m1",
        conversation_id: CONV_1,
        read: true,
      });
      assert.deepEqual(captured.updated, [
        {
          conversationId: CONV_1,
          messageId: "m1",
          patch: { read: true },
        },
      ]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });
});

describe("round 69 — read-receipt send dedup", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    installFakeBridge();
  });

  test("one frame per watermark; at-or-below sends nothing", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await engine.sendReadReceipt(CONV_1, NOW);
      await engine.sendReadReceipt(CONV_1, NOW);
      await engine.sendReadReceipt(CONV_1, NOW - 1_000);
      assert.deepEqual(linkStub.getSendReadReceiptCalls(), [
        { conversationId: CONV_1, readUpTo: NOW },
      ]);
      await engine.sendReadReceipt(CONV_1, NOW + 1_000);
      assert.deepEqual(linkStub.getSendReadReceiptCalls(), [
        { conversationId: CONV_1, readUpTo: NOW },
        { conversationId: CONV_1, readUpTo: NOW + 1_000 },
      ]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("watermarks are per conversation", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await engine.sendReadReceipt(CONV_1, NOW);
      await engine.sendReadReceipt(CONV_GROUP, NOW);
      assert.deepEqual(linkStub.getSendReadReceiptCalls(), [
        { conversationId: CONV_1, readUpTo: NOW },
        { conversationId: CONV_GROUP, readUpTo: NOW },
      ]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });
});

describe("gap 4b — group read-receipt send", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    installFakeBridge();
  });

  test("one frame per watermark; at-or-below sends nothing", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await engine.sendGroupReadReceipt(CONV_GROUP, NOW);
      await engine.sendGroupReadReceipt(CONV_GROUP, NOW);
      await engine.sendGroupReadReceipt(CONV_GROUP, NOW - 1_000);
      assert.deepEqual(linkStub.getSendGroupReadReceiptCalls(), [
        { conversationId: CONV_GROUP, readUpTo: NOW },
      ]);
      await engine.sendGroupReadReceipt(CONV_GROUP, NOW + 1_000);
      assert.deepEqual(linkStub.getSendGroupReadReceiptCalls(), [
        { conversationId: CONV_GROUP, readUpTo: NOW },
        { conversationId: CONV_GROUP, readUpTo: NOW + 1_000 },
      ]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("group and 1:1 receipts use separate frames but share the per-conversation watermark", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await engine.sendGroupReadReceipt(CONV_GROUP, NOW);
      await engine.sendReadReceipt(CONV_1, NOW);
      assert.deepEqual(linkStub.getSendGroupReadReceiptCalls(), [
        { conversationId: CONV_GROUP, readUpTo: NOW },
      ]);
      assert.deepEqual(linkStub.getSendReadReceiptCalls(), [
        { conversationId: CONV_1, readUpTo: NOW },
      ]);
      // The group watermark is visible through the shared accessor —
      // the leave-time gate reads the same map.
      assert.equal(engine.getReadReceiptLastSentUpTo(CONV_GROUP), NOW);
      // A group receipt at or below its own watermark sends nothing,
      // even though the 1:1 conversation has its own.
      await engine.sendGroupReadReceipt(CONV_GROUP, NOW);
      assert.deepEqual(linkStub.getSendGroupReadReceiptCalls(), [
        { conversationId: CONV_GROUP, readUpTo: NOW },
      ]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });
});

describe("gap 2 — presence send", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    installFakeBridge();
  });

  test("sendPresence sends one frame per call, VIEWING and STOP alike", async () => {
    const captured = { presence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await engine.sendPresence(CONV_1, true);
      await engine.sendPresence(CONV_1, true);
      await engine.sendPresence(CONV_1, false);
      assert.deepEqual(linkStub.getSendPresenceCalls(), [
        { conversationId: CONV_1, viewing: true },
        { conversationId: CONV_1, viewing: true },
        { conversationId: CONV_1, viewing: false },
      ]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("sendPresence is group-capable: same frame shape for a group id", async () => {
    const captured = { presence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await engine.sendPresence(CONV_GROUP, true);
      assert.deepEqual(linkStub.getSendPresenceCalls(), [
        { conversationId: CONV_GROUP, viewing: true },
      ]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });
});

describe("gap 13 — read-receipt watermark accessor", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    installFakeBridge();
  });

  test("0 before any receipt; the last sent watermark after one; per conversation", async () => {
    const captured = { presence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      assert.equal(engine.getReadReceiptLastSentUpTo(CONV_1), 0);
      await engine.sendReadReceipt(CONV_1, NOW);
      assert.equal(engine.getReadReceiptLastSentUpTo(CONV_1), NOW);
      // A deduped (unsent) receipt leaves the watermark alone.
      await engine.sendReadReceipt(CONV_1, NOW - 1_000);
      assert.equal(engine.getReadReceiptLastSentUpTo(CONV_1), NOW);
      // The group conversation has its own watermark.
      assert.equal(engine.getReadReceiptLastSentUpTo(CONV_GROUP), 0);
      await engine.sendReadReceipt(CONV_GROUP, NOW + 1_000);
      assert.equal(engine.getReadReceiptLastSentUpTo(CONV_GROUP), NOW + 1_000);
      assert.equal(engine.getReadReceiptLastSentUpTo(CONV_1), NOW);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });
});

describe("round 71 — presence snapshot backfill", () => {
  const CONV_2 = "124";
  const SEEN_45_MIN_AGO = NOW - 45 * 60_000;
  const SEEN_2_HOURS_AGO = NOW - 2 * 3_600_000;

  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
    installFakeBridge();
  });

  function snapshotFrame(overrides) {
    return {
      type: "presence_snapshot",
      entries: [
        { conversation_id: CONV_1, last_seen: SEEN_45_MIN_AGO },
        { conversation_id: CONV_2, last_seen: SEEN_2_HOURS_AGO },
      ],
      ...overrides,
    };
  }

  test("snapshot populates the map with the snapshot's timestamps, not receipt time", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage(snapshotFrame({}));
      assert.equal(captured.presence.length, 1);
      // Exact equality: the snapshot's timestamps are the last-seen
      // values — re-stamping Date.now() at receipt would fail this.
      assert.deepEqual(captured.presence[0], {
        [CONV_1]: SEEN_45_MIN_AGO,
        [CONV_2]: SEEN_2_HOURS_AGO,
      });
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("snapshot merges forward — unlisted entries keep last-known last seen", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachOneToOne();
      // Seed the map with a live VIEWING for CONV_1.
      await linkStub.emitSyncMessage(presenceFrame({}));
      assert.equal(captured.presence.length, 1);
      assert.ok(CONV_1 in captured.presence[0]);
      // A snapshot listing only CONV_2 keeps CONV_1's last-known.
      await linkStub.emitSyncMessage(
        snapshotFrame({
          entries: [{ conversation_id: CONV_2, last_seen: SEEN_2_HOURS_AGO }],
        }),
      );
      assert.equal(captured.presence.length, 2);
      assert.equal(captured.presence[1][CONV_2], SEEN_2_HOURS_AGO);
      assert.ok(CONV_1 in captured.presence[1]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("an empty snapshot keeps last-known last seen", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachOneToOne();
      await linkStub.emitSyncMessage(presenceFrame({}));
      assert.equal(captured.presence.length, 1);
      await linkStub.emitSyncMessage(snapshotFrame({ entries: [] }));
      assert.equal(captured.presence.length, 2);
      assert.ok(CONV_1 in captured.presence[1]);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a malformed snapshot is dropped silently, keeping the map", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachOneToOne();
      await linkStub.emitSyncMessage(presenceFrame({}));
      assert.equal(captured.presence.length, 1);
      const before = { ...captured.presence[0] };
      // Neither `entries` nor `last_seen`: not a snapshot at all.
      await linkStub.emitSyncMessage({ type: "presence_snapshot" });
      await linkStub.emitSyncMessage({
        type: "presence_snapshot",
        entries: "not-an-array",
      });
      await linkStub.emitSyncMessage({
        type: "presence_snapshot",
        last_seen: "not-an-object",
      });
      assert.equal(captured.presence.length, 1);
      assert.deepEqual(captured.presence[0], before);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("malformed entries are dropped individually, valid ones kept", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage(
        snapshotFrame({
          entries: [
            { conversation_id: "", last_seen: SEEN_45_MIN_AGO },
            { conversation_id: CONV_1, last_seen: "soon" },
            { conversation_id: CONV_1, last_seen: 0 },
            { conversation_id: CONV_1, last_seen: -5 },
            "not-an-object",
            { conversation_id: CONV_2, last_seen: SEEN_2_HOURS_AGO },
          ],
        }),
      );
      assert.equal(captured.presence.length, 1);
      assert.deepEqual(captured.presence[0], {
        [CONV_2]: SEEN_2_HOURS_AGO,
      });
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("the last_seen map fallback shape is accepted", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await linkStub.emitSyncMessage({
        type: "presence_snapshot",
        last_seen: { [CONV_1]: SEEN_45_MIN_AGO },
      });
      assert.equal(captured.presence.length, 1);
      assert.deepEqual(captured.presence[0], { [CONV_1]: SEEN_45_MIN_AGO });
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a group entry is dropped (presence is 1:1 only)", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      // Teach the engine the conversation is a group first.
      await linkStub.emitSyncMessage({
        type: "conversation_updated",
        conversation: {
          id: CONV_GROUP,
          title: "Group",
          addresses: [ALICE, BOB],
          last_message_preview: "",
          last_message_at: 0,
          unread: 0,
          message_count: 0,
          pinned: false,
          archived: false,
          muted: false,
          blocked: false,
        },
      });
      await linkStub.emitSyncMessage(
        snapshotFrame({
          entries: [
            { conversation_id: CONV_1, last_seen: SEEN_45_MIN_AGO },
            { conversation_id: CONV_GROUP, last_seen: SEEN_45_MIN_AGO },
          ],
        }),
      );
      assert.equal(captured.presence.length, 1);
      assert.deepEqual(captured.presence[0], { [CONV_1]: SEEN_45_MIN_AGO });
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });

  test("a live VIEWING after the snapshot overwrites with receipt time", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachOneToOne();
      await linkStub.emitSyncMessage(snapshotFrame({}));
      assert.equal(captured.presence[0][CONV_1], SEEN_45_MIN_AGO);
      const before = Date.now();
      await linkStub.emitSyncMessage(presenceFrame({}));
      const after = Date.now();
      assert.equal(captured.presence.length, 2);
      const refreshed = captured.presence[1][CONV_1];
      assert.ok(refreshed >= before && refreshed <= after);
      // The other entry survives the live refresh untouched.
      assert.equal(captured.presence[1][CONV_2], SEEN_2_HOURS_AGO);
    } finally {
      engine.dispose();
      removeFakeBridge();
    }
  });
});

describe("round 71 — last-seen persistence", () => {
  const CONV_2 = "124";
  const SEEN_45_MIN_AGO = NOW - 45 * 60_000;
  const SEEN_2_HOURS_AGO = NOW - 2 * 3_600_000;

  function snapshotFrame(overrides) {
    return {
      type: "presence_snapshot",
      entries: [
        { conversation_id: CONV_1, last_seen: SEEN_45_MIN_AGO },
        { conversation_id: CONV_2, last_seen: SEEN_2_HOURS_AGO },
      ],
      ...overrides,
    };
  }

  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
  });

  test("startup loads the persisted map into the presence snapshot", async () => {
    const store = installFakeStorage();
    try {
      const { PRESENCE_LAST_SEEN_KEY } = await import(
        "../src/lib/presenceLastSeen.ts"
      );
      store.set(
        PRESENCE_LAST_SEEN_KEY,
        JSON.stringify({ [CONV_1]: SEEN_45_MIN_AGO }),
      );
      const captured = { presence: [], groupPresence: [], updated: [] };
      const engine = newEngine(captured);
      try {
        // The constructor seeds the map and emits — before any frame.
        assert.equal(captured.presence.length, 1);
        assert.deepEqual(captured.presence[0], {
          [CONV_1]: SEEN_45_MIN_AGO,
        });
      } finally {
        engine.dispose();
      }
    } finally {
      removeFakeBridge();
    }
  });

  test("a snapshot writes through to the persisted store", async () => {
    const store = installFakeStorage();
    try {
      const { PRESENCE_LAST_SEEN_KEY } = await import(
        "../src/lib/presenceLastSeen.ts"
      );
      const captured = { presence: [], groupPresence: [], updated: [] };
      const engine = newEngine(captured);
      try {
        assert.equal(await engine.init(), true);
        await driveToLive(engine);
        await linkStub.emitSyncMessage(snapshotFrame({}));
        assert.equal(captured.presence.length, 1);
        const stored = JSON.parse(store.get(PRESENCE_LAST_SEEN_KEY));
        assert.deepEqual(stored, {
          [CONV_1]: SEEN_45_MIN_AGO,
          [CONV_2]: SEEN_2_HOURS_AGO,
        });
      } finally {
        engine.dispose();
      }
    } finally {
      removeFakeBridge();
    }
  });

  test("a live VIEWING writes through to the persisted store", async () => {
    const store = installFakeStorage();
    try {
      const { PRESENCE_LAST_SEEN_KEY } = await import(
        "../src/lib/presenceLastSeen.ts"
      );
      const captured = { presence: [], groupPresence: [], updated: [] };
      const engine = newEngine(captured);
      try {
        assert.equal(await engine.init(), true);
        await driveToLive(engine);
      await teachOneToOne();
        const before = Date.now();
        await linkStub.emitSyncMessage(presenceFrame({}));
        const after = Date.now();
        const stored = JSON.parse(store.get(PRESENCE_LAST_SEEN_KEY));
        const lastSeen = stored[CONV_1];
        assert.equal(typeof lastSeen, "number");
        assert.ok(lastSeen >= before && lastSeen <= after);
      } finally {
        engine.dispose();
      }
    } finally {
      removeFakeBridge();
    }
  });

  test("a restart keeps the values (new engine loads the store)", async () => {
    const store = installFakeStorage();
    try {
      const { PRESENCE_LAST_SEEN_KEY } = await import(
        "../src/lib/presenceLastSeen.ts"
      );
      // First engine: a snapshot writes the store.
      const captured1 = { presence: [], groupPresence: [], updated: [] };
      const engine1 = newEngine(captured1);
      try {
        assert.equal(await engine1.init(), true);
        await driveToLive(engine1);
        await linkStub.emitSyncMessage(snapshotFrame({}));
      } finally {
        engine1.dispose();
      }
      assert.ok(store.has(PRESENCE_LAST_SEEN_KEY));
      // Second engine (the restart): the constructor seeds from it.
      const captured2 = { presence: [], groupPresence: [], updated: [] };
      const engine2 = newEngine(captured2);
      try {
        assert.equal(captured2.presence.length, 1);
        assert.deepEqual(captured2.presence[0], {
          [CONV_1]: SEEN_45_MIN_AGO,
          [CONV_2]: SEEN_2_HOURS_AGO,
        });
      } finally {
        engine2.dispose();
      }
    } finally {
      removeFakeBridge();
    }
  });

  test("a corrupt stored value reads as empty and never throws", async () => {
    const store = installFakeStorage();
    try {
      const { PRESENCE_LAST_SEEN_KEY } = await import(
        "../src/lib/presenceLastSeen.ts"
      );
      store.set(PRESENCE_LAST_SEEN_KEY, "{not json");
      const captured = { presence: [], groupPresence: [], updated: [] };
      const engine = newEngine(captured);
      try {
        // No seed emit: the store was unreadable, so the map is empty.
        assert.equal(captured.presence.length, 0);
      } finally {
        engine.dispose();
      }
    } finally {
      removeFakeBridge();
    }
  });
});

describe("round 73 — group presence snapshot + persistence", () => {
  function snapshotFrame(entries) {
    return { type: "presence_snapshot", entries };
  }

  test("parsePresenceSnapshot reads the optional sender and dedupes by (conversation, sender)", async () => {
    const { parsePresenceSnapshot } = await import("../src/lib/sync.ts");
    const entries = parsePresenceSnapshot({
      type: "presence_snapshot",
      entries: [
        { conversation_id: CONV_1, last_seen: 1000 },
        { conversation_id: CONV_GROUP, last_seen: 2000, sender: ALICE },
        { conversation_id: CONV_GROUP, last_seen: 3000, sender: BOB },
        // A later duplicate for the same (conversation, sender) wins.
        { conversation_id: CONV_GROUP, last_seen: 4000, sender: ALICE },
        // A whitespace-only sender is kept as-is (a distinct key) —
        // the real wire never sends one; the parse only drops a
        // missing/empty sender.
        { conversation_id: CONV_1, last_seen: 5000, sender: "  " },
        // Malformed entries are dropped.
        { conversation_id: "", last_seen: 6000, sender: ALICE },
        {
          conversation_id: CONV_GROUP,
          last_seen: "not-a-number",
          sender: ALICE,
        },
      ],
    });
    assert.deepEqual(entries, [
      { conversationId: CONV_1, lastSeenMs: 1000 },
      { conversationId: CONV_GROUP, lastSeenMs: 4000, sender: ALICE },
      { conversationId: CONV_GROUP, lastSeenMs: 3000, sender: BOB },
      { conversationId: CONV_1, lastSeenMs: 5000, sender: "  " },
    ]);
  });

  test("a snapshot routes sender-bearing entries to the group map, with the snapshot's timestamps", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachGroup();
      await linkStub.emitSyncMessage(
        snapshotFrame([
          { conversation_id: CONV_1, last_seen: 1000 },
          { conversation_id: CONV_GROUP, last_seen: 2000, sender: ALICE },
          { conversation_id: CONV_GROUP, last_seen: 3000, sender: BOB },
        ]),
      );
      // The 1:1 snapshot holds only the 1:1 entry, with the
      // snapshot's timestamp (not receipt time).
      assert.deepEqual(captured.presence, [{ [CONV_1]: 1000 }]);
      // The group snapshot holds both members, keyed canonically,
      // with the snapshot's timestamps.
      assert.deepEqual(captured.groupPresence, [
        {
          [CONV_GROUP]: {
            [ALICE_CANONICAL]: 2000,
            [BOB_CANONICAL]: 3000,
          },
        },
      ]);
    } finally {
      engine.dispose();
    }
  });

  test("a snapshot merges the group map forward — unlisted members keep last-known", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachGroup();
      await linkStub.emitSyncMessage(
        snapshotFrame([
          { conversation_id: CONV_GROUP, last_seen: 2000, sender: ALICE },
          { conversation_id: CONV_GROUP, last_seen: 3000, sender: BOB },
        ]),
      );
      assert.deepEqual(captured.groupPresence, [
        {
          [CONV_GROUP]: {
            [ALICE_CANONICAL]: 2000,
            [BOB_CANONICAL]: 3000,
          },
        },
      ]);
      // A snapshot naming only Alice keeps Bob's last-known.
      await linkStub.emitSyncMessage(
        snapshotFrame([
          { conversation_id: CONV_GROUP, last_seen: 4000, sender: ALICE },
        ]),
      );
      assert.deepEqual(captured.groupPresence.at(-1), {
        [CONV_GROUP]: { [ALICE_CANONICAL]: 4000, [BOB_CANONICAL]: 3000 },
      });
      // A snapshot with no group entries keeps last-known members.
      await linkStub.emitSyncMessage(
        snapshotFrame([{ conversation_id: CONV_1, last_seen: 5000 }]),
      );
      assert.deepEqual(captured.groupPresence.at(-1), {
        [CONV_GROUP]: { [ALICE_CANONICAL]: 4000, [BOB_CANONICAL]: 3000 },
      });
    } finally {
      engine.dispose();
    }
  });

  test("a sender-bearing entry for a known 1:1 conversation is dropped (protocol surprise)", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachOneToOne();
      await linkStub.emitSyncMessage(
        snapshotFrame([
          { conversation_id: CONV_1, last_seen: 1000, sender: ALICE },
        ]),
      );
      // Neither map holds it: a 1:1 entry has no sender.
      assert.deepEqual(captured.presence, [{}]);
      assert.deepEqual(captured.groupPresence, [{}]);
    } finally {
      engine.dispose();
    }
  });

  test("a sender-less entry for a known group is dropped from both maps", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      await driveToLive(engine);
      await teachGroup();
      await linkStub.emitSyncMessage(
        snapshotFrame([{ conversation_id: CONV_GROUP, last_seen: 1000 }]),
      );
      assert.deepEqual(captured.presence, [{}]);
      assert.deepEqual(captured.groupPresence, [{}]);
    } finally {
      engine.dispose();
    }
  });

  test("a snapshot writes the group store through, and a restart seeds the group map from it", async () => {
    const store = installFakeStorage();
    try {
      const { GROUP_PRESENCE_LAST_SEEN_KEY } = await import(
        "../src/lib/presenceLastSeen.ts"
      );
      const captured = { presence: [], groupPresence: [], updated: [] };
      const engine = newEngine(captured);
      try {
        assert.equal(await engine.init(), true);
        await driveToLive(engine);
        await teachGroup();
        await linkStub.emitSyncMessage(
          snapshotFrame([
            { conversation_id: CONV_GROUP, last_seen: 2000, sender: ALICE },
            { conversation_id: CONV_GROUP, last_seen: 3000, sender: BOB },
          ]),
        );
        assert.deepEqual(
          JSON.parse(store.get(GROUP_PRESENCE_LAST_SEEN_KEY)),
          {
            [CONV_GROUP]: {
              [ALICE_CANONICAL]: 2000,
              [BOB_CANONICAL]: 3000,
            },
          },
        );
      } finally {
        engine.dispose();
      }
      // A restart (a fresh engine over the same store) seeds the
      // group map from the persisted store — the header shows the
      // members' last seen without anyone re-viewing the thread.
      const captured2 = { presence: [], groupPresence: [], updated: [] };
      const engine2 = newEngine(captured2);
      try {
        assert.deepEqual(captured2.groupPresence, [
          {
            [CONV_GROUP]: {
              [ALICE_CANONICAL]: 2000,
              [BOB_CANONICAL]: 3000,
            },
          },
        ]);
      } finally {
        engine2.dispose();
      }
    } finally {
      removeFakeBridge();
    }
  });

  test("a live group VIEWING writes through to the persisted group store", async () => {
    const store = installFakeStorage();
    try {
      const { GROUP_PRESENCE_LAST_SEEN_KEY } = await import(
        "../src/lib/presenceLastSeen.ts"
      );
      const captured = { presence: [], groupPresence: [], updated: [] };
      const engine = newEngine(captured);
      try {
        assert.equal(await engine.init(), true);
        await driveToLive(engine);
        await teachGroup();
        const before = Date.now();
        await linkStub.emitSyncMessage(
          presenceFrame({ conversation_id: CONV_GROUP, sender: BOB }),
        );
        const after = Date.now();
        const stored = JSON.parse(store.get(GROUP_PRESENCE_LAST_SEEN_KEY));
        const seen = stored[CONV_GROUP]?.[BOB_CANONICAL];
        assert.ok(
          typeof seen === "number" && seen >= before && seen <= after,
        );
      } finally {
        engine.dispose();
      }
    } finally {
      removeFakeBridge();
    }
  });

  test("a presence frame for an unknown conversation is dropped until the list names it", async () => {
    const captured = { presence: [], groupPresence: [], updated: [] };
    const engine = newEngine(captured);
    try {
      assert.equal(await engine.init(), true);
      // The handler is registered but the launch load has not run
      // yet, so the conversation list is empty and the frame cannot
      // be told apart from a group frame — it is dropped rather
      // than misrouted into the 1:1 map.
      await linkStub.emitSyncMessage(presenceFrame({}));
      assert.deepEqual(captured.presence, []);
      assert.deepEqual(captured.groupPresence, []);
      // Once the list has loaded and names CONV_1 as a 1:1, the
      // same frame routes.
      await engine.loadCache();
      await teachOneToOne();
      await linkStub.emitSyncMessage(presenceFrame({}));
      assert.equal(captured.presence.length, 1);
      assert.equal(typeof captured.presence[0][CONV_1], "number");
    } finally {
      engine.dispose();
    }
  });

  test("a corrupt group store reads as empty and never throws", async () => {
    const store = installFakeStorage();
    try {
      const { GROUP_PRESENCE_LAST_SEEN_KEY } = await import(
        "../src/lib/presenceLastSeen.ts"
      );
      store.set(GROUP_PRESENCE_LAST_SEEN_KEY, "{not json");
      const captured = { presence: [], groupPresence: [], updated: [] };
      const engine = newEngine(captured);
      try {
        // No seed emit: the store was unreadable, so the map is empty.
        assert.equal(captured.groupPresence.length, 0);
      } finally {
        engine.dispose();
      }
    } finally {
      removeFakeBridge();
    }
  });
});
