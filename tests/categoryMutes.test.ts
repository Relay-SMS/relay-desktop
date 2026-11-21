/**
 * node:test for the `category_mutes` frame parser in `src/lib/sync.ts`:
 * the phone is the source of truth for category mutes, and its full
 * set arrives in a `category_mutes` frame (on connect and on every
 * change). The parser must never throw — a malformed frame must not
 * kill the engine — and the result is normalized so the app can treat
 * it as the whole state. The engine runs against in-memory `./db` /
 * `./link` stubs (see `tests/sync-reconnect-hooks.mjs`, registered
 * below — the shared hook file is untouched). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/categoryMutes.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { parseCategoryMutes, SyncEngine } = await import("../src/lib/sync.ts");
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

describe("parseCategoryMutes", () => {
  test("a full set parses and normalizes to CATEGORY_ORDER", () => {
    assert.deepEqual(
      parseCategoryMutes({
        type: "category_mutes",
        muted_categories: ["other", "otp", "personal"],
      }),
      ["personal", "otp", "other"],
    );
  });

  test("an empty set parses to an empty list", () => {
    assert.deepEqual(
      parseCategoryMutes({ type: "category_mutes", muted_categories: [] }),
      [],
    );
  });

  test("a missing field parses to an empty list", () => {
    assert.deepEqual(parseCategoryMutes({ type: "category_mutes" }), []);
    assert.deepEqual(parseCategoryMutes({}), []);
  });

  test("a non-array field parses to an empty list", () => {
    assert.deepEqual(
      parseCategoryMutes({
        type: "category_mutes",
        muted_categories: "otp",
      }),
      [],
    );
    assert.deepEqual(
      parseCategoryMutes({ type: "category_mutes", muted_categories: 7 }),
      [],
    );
  });

  test("unknown names are dropped", () => {
    assert.deepEqual(
      parseCategoryMutes({
        type: "category_mutes",
        muted_categories: ["otp", "spam", "personal", "VIP"],
      }),
      ["personal", "otp"],
    );
  });

  test("duplicates collapse", () => {
    assert.deepEqual(
      parseCategoryMutes({
        type: "category_mutes",
        muted_categories: ["otp", "otp", "otp"],
      }),
      ["otp"],
    );
  });

  test("non-string entries are dropped", () => {
    assert.deepEqual(
      parseCategoryMutes({
        type: "category_mutes",
        muted_categories: ["otp", 42, null, "personal", true],
      }),
      ["personal", "otp"],
    );
  });

  test("the `categories` field is accepted as a fallback", () => {
    assert.deepEqual(
      parseCategoryMutes({
        type: "category_mutes",
        categories: ["promotional", "transactions"],
      }),
      ["promotional", "transactions"],
    );
  });

  test("`muted_categories` wins over `categories` when both are present", () => {
    assert.deepEqual(
      parseCategoryMutes({
        type: "category_mutes",
        muted_categories: ["otp"],
        categories: ["personal", "promotional"],
      }),
      ["otp"],
    );
  });

  test("a malformed `muted_categories` falls back to `categories`", () => {
    assert.deepEqual(
      parseCategoryMutes({
        type: "category_mutes",
        muted_categories: "not-an-array",
        categories: ["other"],
      }),
      ["other"],
    );
  });
});

describe("category_mutes engine plumbing", () => {
  beforeEach(() => {
    dbStub.resetSyncDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a category_mutes frame reaches onCategoryMutes, parsed", async () => {
    const received = [];
    const engine = new SyncEngine(
      makeCallbacks({ onCategoryMutes: (muted) => received.push(muted) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "category_mutes",
      muted_categories: ["other", "otp", "bogus"],
    });
    assert.deepEqual(received, [["otp", "other"]]);
  });

  test("setCategoryMuted sends the frame through the link stub", async () => {
    const engine = new SyncEngine(makeCallbacks());
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await engine.setCategoryMuted("otp", true);
    await engine.setCategoryMuted("personal", false);
    assert.deepEqual(linkStub.getSetCategoryMutedCalls(), [
      { category: "otp", muted: true },
      { category: "personal", muted: false },
    ]);
  });

  test("a refused set_category_muted reverts with the echoed category", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_category_muted",
      category: "otp",
      ok: false,
      code: "internal",
      message: "Your phone couldn't apply this change.",
    });
    assert.deepEqual(reverted, [
      {
        action: "set_category_muted",
        category: "otp",
        code: "internal",
        message: "Your phone couldn't apply this change.",
      },
    ]);
  });

  test("an accepted set_category_muted reverts nothing", async () => {
    const reverted = [];
    const engine = new SyncEngine(
      makeCallbacks({ onActionReverted: (info) => reverted.push(info) }),
    );
    assert.equal(await engine.init(), true);
    await driveToLive(engine);
    await linkStub.emitSyncMessage({
      type: "action_result",
      action: "set_category_muted",
      category: "otp",
      ok: true,
    });
    assert.deepEqual(reverted, []);
  });
});
