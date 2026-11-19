/**
 * node:test for the auto-connect pure logic in `src/lib/autoConnect.ts`
 * — the watch gate (state gating, linked-hub matching, explicit-
 * disconnect and revocation suppression), the scan backoff, and the
 * suppression clearing. The loop itself (scan/connect invokes,
 * cancellation) lives in App and isn't unit-testable here. Run with
 * plain node (no test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/autoConnect.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  REMOTE_DIAL_AFTER_FAILED_SCANS,
  clearsSuppression,
  findKnownHub,
  findKnownHubTunnelIp,
  isRevokedError,
  nextScanDelayMs,
  remoteDialDue,
  shouldWatch,
  threadEmptyState,
  type AutoConnectGate,
  type AutoConnectState,
  type ThreadEmptyStateInput,
} from "../src/lib/autoConnect.ts";

describe("nextScanDelayMs", () => {
  test("backs off 30s, 45s, then caps at 60s", () => {
    assert.equal(nextScanDelayMs(1), 30_000);
    assert.equal(nextScanDelayMs(2), 45_000);
    assert.equal(nextScanDelayMs(3), 60_000);
    assert.equal(nextScanDelayMs(4), 60_000);
    assert.equal(nextScanDelayMs(100), 60_000);
  });

  test("clamps non-positive counts to the first delay", () => {
    assert.equal(nextScanDelayMs(0), 30_000);
    assert.equal(nextScanDelayMs(-3), 30_000);
  });
});

describe("isRevokedError", () => {
  test("the backend's revocation string is revoked", () => {
    assert.equal(
      isRevokedError(
        "revoked: this device was removed from the hub phone — re-pair to link it again",
      ),
      true,
    );
  });

  test("the reason code matches case-insensitively", () => {
    assert.equal(isRevokedError("Revoked: removed"), true);
    assert.equal(isRevokedError("REVOKED: removed"), true);
  });

  test("other failures are not revocations", () => {
    assert.equal(
      isRevokedError(
        "unknown_device: this device isn't paired on the hub phone yet — scan the pairing QR first",
      ),
      false,
    );
    assert.equal(
      isRevokedError("cannot reach the hub: connection refused"),
      false,
    );
    assert.equal(isRevokedError("TLS error: handshake failed"), false);
  });

  test("a missing or empty error is not a revocation", () => {
    assert.equal(isRevokedError(undefined), false);
    assert.equal(isRevokedError(""), false);
  });

  test("'revoked' inside another message is not a revocation", () => {
    assert.equal(
      isRevokedError("the hub says the certificate was revoked"),
      false,
    );
  });
});

describe("findKnownHub", () => {
  const phones = [
    { hub_id: "hub-a", name: "Phone A", host: "192.168.1.5", port: 47831 },
    { hub_id: "hub-b", name: "Phone B", host: "192.168.1.9", port: 47831 },
  ];

  test("finds the known hub among several phones", () => {
    assert.deepEqual(findKnownHub(phones, "hub-b"), phones[1]);
  });

  test("an unknown hub is ignored", () => {
    assert.equal(findKnownHub(phones, "hub-c"), null);
  });

  test("no linked hub matches nothing", () => {
    assert.equal(findKnownHub(phones, null), null);
    assert.equal(findKnownHub(phones, ""), null);
  });

  test("an empty scan finds nothing", () => {
    assert.equal(findKnownHub([], "hub-a"), null);
  });

  test("matches by hub id, not by name or address", () => {
    // Same name, same address as the known hub — a different hub id
    // must not match (two hubs can share a name; the id is stable).
    const impostor = [
      { hub_id: "hub-other", name: "Phone A", host: "192.168.1.5", port: 47831 },
    ];
    assert.equal(findKnownHub(impostor, "hub-a"), null);
  });

  test("does not mutate the input", () => {
    const copy = [...phones];
    findKnownHub(phones, "hub-a");
    assert.deepEqual(phones, copy);
  });
});

describe("shouldWatch", () => {
  const base: AutoConnectGate = {
    available: true,
    linkedHubId: "hub-a",
    state: "disconnected",
    error: undefined,
    userDisconnected: false,
  };

  test("watches when linked, disconnected, and inside the desktop app", () => {
    assert.equal(shouldWatch(base), true);
  });

  test("never watches outside the desktop app", () => {
    assert.equal(shouldWatch({ ...base, available: false }), false);
  });

  test("never watches with no linked hub (fresh install)", () => {
    assert.equal(shouldWatch({ ...base, linkedHubId: null }), false);
  });

  test("never watches after a wipe or forget (empty record)", () => {
    assert.equal(shouldWatch({ ...base, linkedHubId: "" }), false);
  });

  test("never watches while connecting", () => {
    assert.equal(shouldWatch({ ...base, state: "connecting" }), false);
  });

  test("never watches while connected", () => {
    assert.equal(shouldWatch({ ...base, state: "connected" }), false);
  });

  test("never watches while failed — the backend retry task owns it", () => {
    // A failed status means the backend's run loop is already
    // retrying (with its own re-discovery); another connect would
    // abort that task and reset its counters.
    assert.equal(
      shouldWatch({
        ...base,
        state: "failed",
        error: "cannot reach the hub: connection refused",
      }),
      false,
    );
  });

  test("stays off after an explicit disconnect", () => {
    assert.equal(
      shouldWatch({ ...base, userDisconnected: true }),
      false,
    );
  });

  test("stays off after a revocation", () => {
    assert.equal(
      shouldWatch({
        ...base,
        error:
          "revoked: this device was removed from the hub phone — re-pair to link it again",
      }),
      false,
    );
  });

  test("a non-revocation error while disconnected does not suppress", () => {
    // Only revocation suppresses via the error: any other stale
    // failure text must not keep the watch off.
    assert.equal(
      shouldWatch({ ...base, error: "cannot reach the hub" }),
      true,
    );
  });
});

describe("clearsSuppression", () => {
  test("a connect in flight clears the suppression", () => {
    assert.equal(clearsSuppression("connecting"), true);
    assert.equal(clearsSuppression("connected"), true);
  });

  test("disconnected and failed leave the suppression alone", () => {
    assert.equal(clearsSuppression("disconnected"), false);
    assert.equal(clearsSuppression("failed"), false);
  });
});

describe("threadEmptyState", () => {
  const REVOKED =
    "revoked: this device was removed from the hub phone — re-pair to link it again";

  test("connected shows the select line, whatever else holds", () => {
    for (const linkedBefore of [true, false]) {
      for (const suppressed of [true, false]) {
        assert.equal(
          threadEmptyState({ linkedBefore, state: "connected", suppressed }),
          "select",
        );
      }
    }
  });

  test("a linked phone being reached shows the spinner", () => {
    // Connecting: the connect is in flight.
    assert.equal(
      threadEmptyState({
        linkedBefore: true,
        state: "connecting",
        suppressed: false,
      }),
      "connecting",
    );
    // Failed: the backend retry task is still trying.
    assert.equal(
      threadEmptyState({
        linkedBefore: true,
        state: "failed",
        suppressed: false,
      }),
      "connecting",
    );
    // Disconnected: the watch is scanning for the known hub.
    assert.equal(
      threadEmptyState({
        linkedBefore: true,
        state: "disconnected",
        suppressed: false,
      }),
      "connecting",
    );
  });

  test("a deliberate disconnect shows the Link prompt, never the spinner", () => {
    for (const state of [
      "disconnected",
      "connecting",
      "failed",
    ] as AutoConnectState[]) {
      assert.equal(
        threadEmptyState({ linkedBefore: true, state, suppressed: true }),
        "link",
      );
    }
  });

  test("a never-linked install shows the Link prompt in every state", () => {
    for (const state of [
      "disconnected",
      "connecting",
      "failed",
    ] as AutoConnectState[]) {
      for (const suppressed of [true, false]) {
        assert.equal(
          threadEmptyState({ linkedBefore: false, state, suppressed }),
          "link",
        );
      }
    }
  });

  test("a revocation shows the Link prompt — nothing is trying to connect", () => {
    const input: ThreadEmptyStateInput = {
      linkedBefore: true,
      state: "disconnected",
      suppressed: false,
      error: REVOKED,
    };
    assert.equal(threadEmptyState(input), "link");
    // Any other error text leaves the spinner alone (the watch is
    // still scanning / the retry task is still trying).
    assert.equal(
      threadEmptyState({ ...input, error: "cannot reach the hub" }),
      "connecting",
    );
    assert.equal(threadEmptyState({ ...input, error: undefined }), "connecting");
  });
});

describe("remoteDialDue", () => {
  test("the remote dial waits for two failed LAN scans", () => {
    assert.equal(remoteDialDue(0, false), false);
    assert.equal(remoteDialDue(1, false), false);
    assert.equal(remoteDialDue(2, false), true);
    assert.equal(remoteDialDue(5, false), true);
  });

  test("the remote dial happens once per activation", () => {
    assert.equal(remoteDialDue(2, true), false);
    assert.equal(remoteDialDue(100, true), false);
  });

  test("the threshold is two scans", () => {
    assert.equal(REMOTE_DIAL_AFTER_FAILED_SCANS, 2);
  });
});

describe("findKnownHubTunnelIp", () => {
  const hubs = [
    { hub_id: "hub-1", tunnel_ip: "10.6.0.2" },
    { hub_id: "hub-2", tunnel_ip: null },
    { hub_id: "hub-3" },
  ];

  test("returns the linked hub's stored tunnel address", () => {
    assert.equal(findKnownHubTunnelIp(hubs, "hub-1"), "10.6.0.2");
  });

  test("a hub with no stored address yields null, never undefined", () => {
    assert.equal(findKnownHubTunnelIp(hubs, "hub-2"), null);
    assert.equal(findKnownHubTunnelIp(hubs, "hub-3"), null);
  });

  test("an unknown hub or no linked hub yields null", () => {
    assert.equal(findKnownHubTunnelIp(hubs, "hub-9"), null);
    assert.equal(findKnownHubTunnelIp(hubs, null), null);
    assert.equal(findKnownHubTunnelIp(hubs, ""), null);
    assert.equal(findKnownHubTunnelIp([], "hub-1"), null);
  });

  test("an empty stored address yields null", () => {
    assert.equal(
      findKnownHubTunnelIp([{ hub_id: "hub-1", tunnel_ip: "" }], "hub-1"),
      null,
    );
  });
});
