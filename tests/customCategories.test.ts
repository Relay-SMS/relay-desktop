/**
 * node:test for the `custom_categories` frame parser in
 * `src/lib/categories.ts` and its engine plumbing in
 * `src/lib/sync.ts`: the phone is the source of truth for custom
 * categories, and its full state arrives in a `custom_categories`
 * frame (on connect and on every change). The parser must never
 * throw — a malformed frame must not kill the engine — and the
 * result carries the categories in the phone's order plus the
 * per-conversation EFFECTIVE membership, so the app renders the
 * membership verbatim and never re-derives the override. The
 * engine runs against in-memory `./db` / `./link` stubs (see
 * `tests/sync-reconnect-hooks.mjs`, registered below — the shared
 * hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/customCategories.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  builtinCategoryKey,
  customCategoryKey,
  parseCustomCategories,
  resolveEffectiveCategoryKeys,
} = await import("../src/lib/categories.ts");
const { SyncEngine } = await import("../src/lib/sync.ts");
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
    onCustomCategories: noop,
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

function fullFrame() {
  return {
    type: "custom_categories",
    categories: [
      { id: "12", name: "Family", color: "#1E4FD8", sort_order: 0 },
      { id: "7", name: "Work", sort_order: 1 },
    ],
    assignments: [
      { conversation_id: "123", categories: ["builtin:otp", "custom:12"] },
      { conversation_id: "456", categories: ["custom:7"] },
    ],
  };
}

describe("parseCustomCategories", () => {
  test("a full state parses: categories in order, assignments as key sets", () => {
    const state = parseCustomCategories(fullFrame());
    assert.deepEqual(state.categories, [
      { id: "12", name: "Family", color: "#1E4FD8", sortOrder: 0 },
      { id: "7", name: "Work", color: null, sortOrder: 1 },
    ]);
    assert.deepEqual(
      state.assignments,
      new Map([
        ["123", new Set(["builtin:otp", "custom:12"])],
        ["456", new Set(["custom:7"])],
      ]),
    );
  });

  test("an empty state parses to empty categories and assignments", () => {
    assert.deepEqual(parseCustomCategories({ type: "custom_categories" }), {
      categories: [],
      assignments: new Map(),
    });
    assert.deepEqual(
      parseCustomCategories({
        type: "custom_categories",
        categories: [],
        assignments: [],
      }),
      { categories: [], assignments: new Map() },
    );
  });

  test("categories sort by sort_order even when the frame lists them out of order", () => {
    const state = parseCustomCategories({
      type: "custom_categories",
      categories: [
        { id: "7", name: "Work", sort_order: 1 },
        { id: "12", name: "Family", sort_order: 0 },
      ],
      assignments: [],
    });
    assert.deepEqual(
      state.categories.map((c) => c.id),
      ["12", "7"],
    );
  });

  test("malformed categories are dropped, never a throw", () => {
    const state = parseCustomCategories({
      type: "custom_categories",
      categories: [
        { id: "12", name: "Family", sort_order: 0 },
        { id: "", name: "Blank", sort_order: 1 },
        { id: "7", name: "", sort_order: 1 },
        { id: "8", name: "NoOrder" },
        "not-an-object",
        null,
      ],
      assignments: "not-an-array",
    });
    assert.deepEqual(state.categories, [
      { id: "12", name: "Family", color: null, sortOrder: 0 },
    ]);
    assert.deepEqual(state.assignments, new Map());
  });

  test("a malformed colour reads as no colour", () => {
    const state = parseCustomCategories({
      type: "custom_categories",
      categories: [
        { id: "1", name: "A", color: "red", sort_order: 0 },
        { id: "2", name: "B", color: "#12345", sort_order: 1 },
        { id: "3", name: "C", color: "#1E4FD8", sort_order: 2 },
      ],
      assignments: [],
    });
    assert.deepEqual(
      state.categories.map((c) => c.color),
      [null, null, "#1E4FD8"],
    );
  });

  test("unknown builtin names and undefined custom ids are dropped from assignments", () => {
    const state = parseCustomCategories({
      type: "custom_categories",
      categories: [{ id: "12", name: "Family", sort_order: 0 }],
      assignments: [
        {
          conversation_id: "123",
          categories: ["builtin:spam", "custom:99", "custom:12", 42, null],
        },
        { conversation_id: "456", categories: ["builtin:spam"] },
        { conversation_id: "", categories: ["custom:12"] },
        { conversation_id: "789", categories: "not-an-array" },
      ],
    });
    assert.deepEqual(
      state.assignments,
      new Map([["123", new Set(["custom:12"])]]),
    );
  });

  test("duplicate keys collapse", () => {
    const state = parseCustomCategories({
      type: "custom_categories",
      categories: [{ id: "12", name: "Family", sort_order: 0 }],
      assignments: [
        {
          conversation_id: "123",
          categories: ["custom:12", "custom:12", "builtin:otp", "builtin:otp"],
        },
      ],
    });
    assert.deepEqual(
      state.assignments,
      new Map([["123", new Set(["custom:12", "builtin:otp"])]]),
    );
  });
});

describe("resolveEffectiveCategoryKeys", () => {
  test("an assigned conversation renders its hub membership verbatim", () => {
    const assignments = new Map([["123", new Set(["custom:12"])]]);
    assert.deepEqual(
      resolveEffectiveCategoryKeys("123", assignments, "personal"),
      new Set(["custom:12"]),
    );
  });

  test("an unassigned conversation falls back to its classifier category", () => {
    assert.deepEqual(
      resolveEffectiveCategoryKeys("123", new Map(), "otp"),
      new Set(["builtin:otp"]),
    );
  });

  test("the key helpers spell the storage keys", () => {
    assert.equal(builtinCategoryKey("personal"), "builtin:personal");
    assert.equal(customCategoryKey("12"), "custom:12");
  });
});

describe("custom_categories engine plumbing", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a custom_categories frame reaches onCustomCategories, parsed", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onCustomCategories: (state) => received.push(state) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(fullFrame());
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].categories, [
      { id: "12", name: "Family", color: "#1E4FD8", sortOrder: 0 },
      { id: "7", name: "Work", color: null, sortOrder: 1 },
    ]);
    assert.deepEqual(
      received[0].assignments,
      new Map([
        ["123", new Set(["builtin:otp", "custom:12"])],
        ["456", new Set(["custom:7"])],
      ]),
    );
  });

  test("an empty custom_categories frame clears the state", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onCustomCategories: (state) => received.push(state) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage(fullFrame());
    await linkStub.emitSyncMessage({
      type: "custom_categories",
      categories: [],
      assignments: [],
    });
    assert.equal(received.length, 2);
    assert.deepEqual(received[1], { categories: [], assignments: new Map() });
  });

  test("a reordered frame arrives in the new order", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onCustomCategories: (state) => received.push(state) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "custom_categories",
      categories: [
        { id: "7", name: "Work", sort_order: 0 },
        { id: "12", name: "Family", sort_order: 1 },
      ],
      assignments: [],
    });
    assert.deepEqual(
      received[0].categories.map((c) => c.id),
      ["7", "12"],
    );
  });

  test("a malformed custom_categories frame does not kill the engine", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onCustomCategories: (state) => received.push(state) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "custom_categories",
      categories: "not-an-array",
    });
    assert.deepEqual(received, [{ categories: [], assignments: new Map() }]);
    // The engine is still live: a later good frame arrives.
    await linkStub.emitSyncMessage(fullFrame());
    assert.equal(received.length, 2);
    assert.equal(received[1].categories.length, 2);
  });
});
