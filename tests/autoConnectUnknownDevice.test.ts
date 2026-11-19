/**
 * node:test for the transient-`unknown_device` connect flakiness seen
 * 2026-11-18: on reopening the app the hub answered `unknown_device`
 * for a paired device three times, then the fourth attempt connected
 * ~8 s after the first. The hub's registry read had failed transiently
 * (phone-side — see the task report); the desktop side must treat that
 * as a retryable wait, never as a revocation or a reason to stop, and
 * must not fight its own retry task while it recovers. Covers the
 * auto-connect watch gate (`src/lib/autoConnect.ts`) and the
 * auto-link loop's retry-task skip (`src/lib/autoLink.ts`). Run with
 * plain node (no test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/autoConnectUnknownDevice.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  clearsSuppression,
  isRevokedError,
  shouldWatch,
  type AutoConnectGate,
} from "../src/lib/autoConnect.ts";
import {
  classifyConnectFailure,
  hasLiveRetryTask,
} from "../src/lib/autoLink.ts";

/** The backend's `auth_failed_message("unknown_device")`, verbatim. */
const UNKNOWN_DEVICE_ERROR =
  "unknown_device: this device isn't paired on the hub phone yet — scan the pairing QR first";

/** The backend's `auth_failed_message("revoked")`, verbatim. */
const REVOKED_ERROR =
  "revoked: this device was removed from the hub phone — re-pair to link it again";

/** A watch gate for a previously linked install, state/error filled in per test. */
function gate(
  state: AutoConnectGate["state"],
  error?: string,
): AutoConnectGate {
  return {
    available: true,
    linkedHubId: "hub-1",
    state,
    error,
    userDisconnected: false,
  };
}

describe("the auto-connect watch vs a transient unknown_device", () => {
  test("unknown_device is not a revocation", () => {
    assert.equal(isRevokedError(UNKNOWN_DEVICE_ERROR), false);
  });

  test("revocation is still a revocation (contrast)", () => {
    assert.equal(isRevokedError(REVOKED_ERROR), true);
  });

  test("the watch keeps scanning on a transient unknown_device", () => {
    // Disconnected with the unknown-device error: the hub hasn't
    // recognised this device *yet* — the watch must keep looking for
    // the hub, not suppress itself the way a revocation suppresses it.
    assert.equal(shouldWatch(gate("disconnected", UNKNOWN_DEVICE_ERROR)), true);
  });

  test("the watch stops on a revocation (contrast)", () => {
    assert.equal(shouldWatch(gate("disconnected", REVOKED_ERROR)), false);
  });

  test("the watch stands down while failed: the backend retry task owns it", () => {
    // Once a connect is started, the backend's run loop retries after
    // ANY failure — a transient unknown_device included — with backoff
    // and re-discovery. Another connect from the watch would abort
    // that task and reset its counters, so the watch must not scan.
    assert.equal(shouldWatch(gate("failed", UNKNOWN_DEVICE_ERROR)), false);
    assert.equal(shouldWatch(gate("connecting", undefined)), false);
  });

  test("a retry in flight lifts the explicit-disconnect suppression", () => {
    // The suppression only gates the watch while disconnected; once a
    // connect is running, someone wants the connection.
    assert.equal(clearsSuppression("connecting"), true);
    assert.equal(clearsSuppression("connected"), true);
    assert.equal(clearsSuppression("failed"), false);
    assert.equal(clearsSuppression("disconnected"), false);
  });
});

describe("the auto-link loop vs a transient unknown_device", () => {
  test("unknown_device is a wait state, not an error", () => {
    assert.equal(classifyConnectFailure(UNKNOWN_DEVICE_ERROR), "wait");
  });
});

describe("hasLiveRetryTask (the loop must not re-dial a phone its task owns)", () => {
  test("skips the last-tried phone while its task retries (failed)", () => {
    assert.equal(
      hasLiveRetryTask("hub-1", "hub-1", null, "failed"),
      true,
    );
  });

  test("skips the last-tried phone while its first attempt is in flight", () => {
    assert.equal(
      hasLiveRetryTask("hub-1", "hub-1", null, "connecting"),
      true,
    );
  });

  test("skips the linked hub while the auto-connect watch's task retries it", () => {
    // The watch starts its task at startup, before Linked devices
    // opens — the loop's first cycle must not abort it.
    assert.equal(
      hasLiveRetryTask("hub-1", null, "hub-1", "failed"),
      true,
    );
    assert.equal(
      hasLiveRetryTask("hub-1", "hub-2", "hub-1", "connecting"),
      true,
    );
  });

  test("a different phone still gets its turn (rotation intact)", () => {
    // Trying another phone is the one reason to abort a task: the
    // user may scan the QR with that phone instead.
    assert.equal(
      hasLiveRetryTask("hub-2", "hub-1", "hub-1", "failed"),
      false,
    );
  });

  test("no task is running while disconnected or connected", () => {
    assert.equal(
      hasLiveRetryTask("hub-1", "hub-1", "hub-1", "disconnected"),
      false,
    );
    assert.equal(
      hasLiveRetryTask("hub-1", "hub-1", "hub-1", "connected"),
      false,
    );
  });

  test("no skip on the first cycle, before anything was tried", () => {
    assert.equal(hasLiveRetryTask("hub-1", null, null, "failed"), false);
    assert.equal(
      hasLiveRetryTask("hub-1", null, null, "disconnected"),
      false,
    );
  });

  test("a wiped cache (empty linked id) never matches a phone", () => {
    assert.equal(hasLiveRetryTask("hub-1", null, "", "failed"), false);
  });
});
