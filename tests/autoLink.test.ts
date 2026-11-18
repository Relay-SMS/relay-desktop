/**
 * node:test for the auto-link pure logic in `src/lib/autoLink.ts` —
 * failure classification (wait vs show), the backoff schedule, the
 * phone-cycling order, and the status-line derivation. The loop
 * itself (scan/connect invokes, cancellation, disconnect-on-stop)
 * lives in the settings section and isn't unit-testable here. Run
 * with plain node (no test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/autoLink.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  addErrorLine,
  autoLinkStatusLine,
  classifyConnectFailure,
  initialAutoLinkState,
  nextCycleDelayMs,
  orderPhonesForCycle,
  type AutoLinkViewState,
} from "../src/lib/autoLink.ts";

describe("classifyConnectFailure", () => {
  test("unknown_device is a wait state", () => {
    assert.equal(
      classifyConnectFailure(
        "unknown_device: this device isn't paired on the hub phone yet — scan the pairing QR first",
      ),
      "wait",
    );
  });

  test("unknown-device variants (space, hyphen, case) are wait states", () => {
    assert.equal(classifyConnectFailure("unknown device"), "wait");
    assert.equal(classifyConnectFailure("unknown-device"), "wait");
    assert.equal(classifyConnectFailure("Unknown_Device"), "wait");
    assert.equal(
      classifyConnectFailure("hub says UNKNOWN DEVICE, try pairing"),
      "wait",
    );
  });

  test("bad_signature is shown, not a wait", () => {
    assert.equal(
      classifyConnectFailure(
        "bad_signature: the hub rejected this device's signature — re-pair from the hub phone",
      ),
      "show",
    );
  });

  test("a protocol refusal is shown", () => {
    assert.equal(
      classifyConnectFailure(
        "protocol: the hub rejected the connection for a protocol error",
      ),
      "show",
    );
  });

  test("revoked is shown (it never arrives as an auth failure, but if it did it must stay visible)", () => {
    assert.equal(
      classifyConnectFailure(
        "revoked: this device was removed from the hub phone — re-pair to link it again",
      ),
      "show",
    );
  });

  test("transport failures are shown", () => {
    assert.equal(
      classifyConnectFailure("cannot reach the hub: connection refused"),
      "show",
    );
    assert.equal(classifyConnectFailure("TLS error: handshake failed"), "show");
    assert.equal(
      classifyConnectFailure(
        "hub TLS certificate changed: its fingerprint does not match the remembered one",
      ),
      "show",
    );
  });

  test("a missing or empty error is shown, never a silent wait", () => {
    assert.equal(classifyConnectFailure(undefined), "show");
    assert.equal(classifyConnectFailure(""), "show");
  });
});

describe("nextCycleDelayMs", () => {
  test("backs off 3s, 5s, 10s, 20s, then caps at 30s", () => {
    assert.equal(nextCycleDelayMs(1), 3000);
    assert.equal(nextCycleDelayMs(2), 5000);
    assert.equal(nextCycleDelayMs(3), 10000);
    assert.equal(nextCycleDelayMs(4), 20000);
    assert.equal(nextCycleDelayMs(5), 30000);
    assert.equal(nextCycleDelayMs(6), 30000);
    assert.equal(nextCycleDelayMs(100), 30000);
  });

  test("clamps non-positive counts to the first delay", () => {
    assert.equal(nextCycleDelayMs(0), 3000);
    assert.equal(nextCycleDelayMs(-3), 3000);
  });
});

describe("addErrorLine", () => {
  test("prepends newest-first", () => {
    assert.deepEqual(addErrorLine([], "a"), ["a"]);
    assert.deepEqual(addErrorLine(["a"], "b"), ["b", "a"]);
  });

  test("drops a consecutive duplicate", () => {
    assert.deepEqual(addErrorLine(["a", "b"], "a"), ["a", "b"]);
  });

  test("caps the list at three lines", () => {
    assert.deepEqual(addErrorLine(["c", "b", "a"], "d"), ["d", "c", "b"]);
  });

  test("does not mutate the input", () => {
    const lines = ["a"];
    addErrorLine(lines, "b");
    assert.deepEqual(lines, ["a"]);
  });
});

describe("orderPhonesForCycle", () => {
  const phones = [
    { hub_id: "a", name: "Phone A" },
    { hub_id: "b", name: "Phone B" },
    { hub_id: "c", name: "Phone C" },
  ];

  test("keeps discovery order when nothing was tried yet", () => {
    assert.deepEqual(
      orderPhonesForCycle(phones, null).map((p) => p.hub_id),
      ["a", "b", "c"],
    );
  });

  test("starts with the phone after the last-tried one", () => {
    assert.deepEqual(
      orderPhonesForCycle(phones, "a").map((p) => p.hub_id),
      ["b", "c", "a"],
    );
    assert.deepEqual(
      orderPhonesForCycle(phones, "b").map((p) => p.hub_id),
      ["c", "a", "b"],
    );
  });

  test("wraps to discovery order when the last phone was tried last", () => {
    assert.deepEqual(
      orderPhonesForCycle(phones, "c").map((p) => p.hub_id),
      ["a", "b", "c"],
    );
  });

  test("keeps discovery order when the last-tried phone is gone", () => {
    assert.deepEqual(
      orderPhonesForCycle(phones, "gone").map((p) => p.hub_id),
      ["a", "b", "c"],
    );
  });

  test("a single phone is unchanged", () => {
    assert.deepEqual(
      orderPhonesForCycle([phones[0]], "a").map((p) => p.hub_id),
      ["a"],
    );
  });

  test("an empty list stays empty", () => {
    assert.deepEqual(orderPhonesForCycle([], "a"), []);
  });

  test("does not mutate the input", () => {
    const copy = [...phones];
    orderPhonesForCycle(phones, "a");
    assert.deepEqual(phones, copy);
  });
});

describe("autoLinkStatusLine", () => {
  const base: AutoLinkViewState = initialAutoLinkState();

  test("idle shows nothing", () => {
    assert.equal(autoLinkStatusLine(base), "");
  });

  test("scanning looks for the phone", () => {
    assert.equal(
      autoLinkStatusLine({ ...base, phase: "scanning" }),
      "Looking for your phone…",
    );
  });

  test("scanning after an empty scan says so", () => {
    assert.equal(
      autoLinkStatusLine({
        ...base,
        phase: "scanning",
        noPhonesFound: true,
      }),
      "No phone found yet — looking again…",
    );
  });

  test("connecting names the phone found", () => {
    assert.equal(
      autoLinkStatusLine({
        ...base,
        phase: "connecting",
        phoneName: "Kristin's phone",
      }),
      "Found Kristin's phone, connecting…",
    );
  });

  test("connecting without a name still reads fine", () => {
    assert.equal(
      autoLinkStatusLine({ ...base, phase: "connecting" }),
      "Connecting…",
    );
  });

  test("waiting is calm, not an error", () => {
    assert.equal(
      autoLinkStatusLine({ ...base, phase: "waiting" }),
      "Waiting for the scan…",
    );
  });

  test("error says it keeps retrying", () => {
    assert.equal(
      autoLinkStatusLine({ ...base, phase: "error" }),
      "Couldn't connect — retrying…",
    );
  });
});

describe("initialAutoLinkState", () => {
  test("starts idle with no errors and no wait", () => {
    assert.deepEqual(initialAutoLinkState(), {
      phase: "idle",
      waitOnly: false,
      noPhonesFound: false,
      errors: [],
    });
  });
});
