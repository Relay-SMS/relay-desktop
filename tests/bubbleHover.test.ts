/**
 * node:test for the bubble hover strip's visibility rules in
 * `src/lib/bubbleHover.ts` — which buttons a bubble shows on hover
 * (copy / react / 3-dots menu). Run with plain node (no test
 * framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/bubbleHover.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { hoverActionsFor } from "../src/lib/bubbleHover.ts";

describe("hoverActionsFor", () => {
  test("an outgoing text message shows the strip with Copy", () => {
    assert.deepEqual(
      hoverActionsFor({
        id: "42",
        status: "sent",
        isOutgoing: true,
        body: "Hello",
      }),
      { showRow: true, showCopy: true, showReact: false },
    );
  });

  test("an outgoing message with no text shows the strip without Copy", () => {
    assert.deepEqual(
      hoverActionsFor({
        id: "42",
        status: "sent",
        isOutgoing: true,
        body: "",
      }),
      { showRow: true, showCopy: false, showReact: false },
    );
  });

  test("an outgoing message with whitespace-only text shows no Copy", () => {
    assert.deepEqual(
      hoverActionsFor({
        id: "42",
        status: "read",
        isOutgoing: true,
        body: "   ",
      }),
      { showRow: true, showCopy: false, showReact: false },
    );
  });

  test("an incoming message shows the strip with React", () => {
    assert.deepEqual(
      hoverActionsFor({
        id: "42",
        status: "read",
        isOutgoing: false,
        body: "Hello",
      }),
      { showRow: true, showCopy: false, showReact: true },
    );
  });

  test("a message still sending shows nothing", () => {
    assert.deepEqual(
      hoverActionsFor({
        id: "local-abc",
        status: "sending",
        isOutgoing: true,
        body: "Hello",
      }),
      { showRow: false, showCopy: false, showReact: false },
    );
  });

  test("a failed send from this session shows the strip with Copy", () => {
    assert.deepEqual(
      hoverActionsFor({
        id: "local-abc",
        status: "failed",
        isOutgoing: true,
        body: "Hello",
      }),
      { showRow: true, showCopy: true, showReact: false },
    );
  });

  test("a local- row never shows React (no phone id to react to)", () => {
    assert.deepEqual(
      hoverActionsFor({
        id: "local-abc",
        status: "failed",
        isOutgoing: false,
        body: "Hello",
      }),
      { showRow: true, showCopy: false, showReact: false },
    );
  });
});
