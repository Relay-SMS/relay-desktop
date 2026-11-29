/**
 * node:test for the round-62 item-2 dismissal helpers in
 * `src/lib/notifications.ts`: when the phone marks a conversation
 * read, the desktop dismisses that conversation's shown popups
 * (`dismissNotificationsForConversation`) — the routes go first
 * (a late click can never route to a read thread), then each id is
 * closed via the Rust `close_notification` command. The invoke
 * stub records the close calls (see
 * `tests/stubs/tauri-api-core.mjs`); a rejecting invoke (no bridge
 * in node) must still drop the routes. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/notificationDismiss.test.ts
 */
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  allocateNotificationId,
  clearNotificationRoutes,
  dismissNotificationsForConversation,
  lookupNotificationRoute,
  notificationIdsForConversation,
  notificationRouteCount,
  registerNotificationRoute,
} from "../src/lib/notifications.ts";
import {
  getInvokeCalls,
  resetInvokeCalls,
  resetInvokeImpl,
  setInvokeImpl,
} from "./stubs/tauri-api-core.mjs";

describe("round 62 item 2 — dismiss on phone read", () => {
  beforeEach(() => {
    clearNotificationRoutes();
    resetInvokeCalls();
    resetInvokeImpl();
  });

  test("notificationIdsForConversation selects only that conversation's ids", () => {
    const first = allocateNotificationId();
    const second = allocateNotificationId();
    const other = allocateNotificationId();
    registerNotificationRoute(first, "c-read");
    registerNotificationRoute(second, "c-read");
    registerNotificationRoute(other, "c-other");
    assert.deepEqual(notificationIdsForConversation("c-read"), [
      first,
      second,
    ]);
    assert.deepEqual(notificationIdsForConversation("c-other"), [other]);
    assert.deepEqual(notificationIdsForConversation("c-none"), []);
  });

  test("dismiss drops the routes and closes each popup by routing id", async () => {
    setInvokeImpl(() => Promise.resolve());
    const first = allocateNotificationId();
    const second = allocateNotificationId();
    const other = allocateNotificationId();
    registerNotificationRoute(first, "c-read");
    registerNotificationRoute(second, "c-read");
    registerNotificationRoute(other, "c-other");

    await dismissNotificationsForConversation("c-read");

    assert.equal(lookupNotificationRoute(first), undefined);
    assert.equal(lookupNotificationRoute(second), undefined);
    assert.equal(lookupNotificationRoute(other), "c-other");
    assert.equal(notificationRouteCount(), 1);
    assert.deepEqual(
      getInvokeCalls().map((call) => [call.cmd, call.args]),
      [
        ["close_notification", { notificationId: first }],
        ["close_notification", { notificationId: second }],
      ],
    );
  });

  test("dismiss with no popups for the conversation invokes nothing", async () => {
    setInvokeImpl(() => Promise.resolve());
    const other = allocateNotificationId();
    registerNotificationRoute(other, "c-other");

    await dismissNotificationsForConversation("c-read");

    assert.deepEqual(getInvokeCalls(), []);
    assert.equal(lookupNotificationRoute(other), "c-other");
  });

  test("a failing close still drops the routes (best-effort)", async () => {
    // Default invoke impl rejects (no bridge in node) — the
    // dismiss must not throw into the read path.
    const id = allocateNotificationId();
    registerNotificationRoute(id, "c-read");

    await dismissNotificationsForConversation("c-read");

    assert.equal(lookupNotificationRoute(id), undefined);
    assert.equal(notificationRouteCount(), 0);
    assert.deepEqual(
      getInvokeCalls().map((call) => call.cmd),
      ["close_notification"],
    );
  });
});
