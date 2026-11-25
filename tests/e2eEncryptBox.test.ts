/**
 * node:test for the detail-pane encryption box (Kristin's 2026-11-24
 * mockup): the pure helpers in `src/lib/e2e.ts` — the box's effective
 * peer state (`resolveE2eBoxState`: the synced row wins, the
 * conversation's `encrypted` boolean is the fallback) and its title
 * / subtitle / icon per state (`e2eBoxContent`), plus the RETRYING
 * timeout. The component (`DetailPane.tsx`) calls these rather than
 * re-deriving the rules inline, so the states are covered here even
 * though the component itself has no DOM harness. The title is
 * "Not encrypted" in every non-encrypted state (Kristin 2026-11-24
 * — the checking text is the subtitle, never the title); the
 * checking subtitle is her wording "Checking to see if … uses
 * Relay…", and the auto-start subtitle is the mockup's text. Run
 * with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/e2eEncryptBox.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  E2E_PROBE_RETRY_TIMEOUT_MS,
  e2eBoxContent,
  resolveE2eBoxState,
} from "../src/lib/e2e.ts";
import type {
  Conversation,
  E2ePeer,
  E2ePeerState,
} from "../src/lib/types.ts";

function peer(state: E2ePeerState, verified = false): E2ePeer {
  return {
    address: "+33612345678",
    state,
    safetyNumber: null,
    verified,
  };
}

function conversation(encrypted: boolean, isGroup = false): Conversation {
  return { encrypted, isGroup } as unknown as Conversation;
}

const opts = (overrides: Record<string, unknown> = {}) => ({
  name: "Maya Chen",
  isGroup: false,
  verified: false,
  retrying: false,
  ...overrides,
});

describe("resolveE2eBoxState", () => {
  test("the synced peer row wins over the conversation flag", () => {
    assert.equal(
      resolveE2eBoxState(peer("not_relay"), conversation(true)),
      "not_relay",
    );
    assert.equal(
      resolveE2eBoxState(peer("encrypted"), conversation(false)),
      "encrypted",
    );
    assert.equal(
      resolveE2eBoxState(peer("probing"), conversation(false)),
      "probing",
    );
    assert.equal(
      resolveE2eBoxState(peer("unknown"), conversation(true)),
      "unknown",
    );
  });

  test("no peer row falls back to the conversation flag", () => {
    assert.equal(
      resolveE2eBoxState(null, conversation(true)),
      "encrypted",
    );
    assert.equal(
      resolveE2eBoxState(undefined, conversation(false)),
      "unknown",
    );
  });
});

describe("e2eBoxContent", () => {
  test("ENCRYPTED shows the safety-number prompt and the closed lock", () => {
    assert.deepEqual(e2eBoxContent("encrypted", opts()), {
      title: "End-to-end encrypted",
      subtitle: "Tap to view the safety number.",
      icon: "locked",
    });
  });

  test("ENCRYPTED + verified names the verification", () => {
    assert.deepEqual(e2eBoxContent("encrypted", opts({ verified: true })), {
      title: "End-to-end encrypted",
      subtitle: "Verified — tap to view the safety number.",
      icon: "locked",
    });
  });

  test("an ENCRYPTED group verifies on the phone", () => {
    assert.deepEqual(
      e2eBoxContent("encrypted", opts({ isGroup: true })),
      {
        title: "End-to-end encrypted",
        subtitle: "Verify on your phone.",
        icon: "locked",
      },
    );
  });

  test("PROBING keeps the Not encrypted title; the checking text is the subtitle", () => {
    assert.deepEqual(e2eBoxContent("probing", opts()), {
      title: "Not encrypted",
      subtitle: "Checking to see if Maya Chen uses Relay…",
      icon: "open",
    });
  });

  test("PROBING in a group names nobody", () => {
    assert.deepEqual(e2eBoxContent("probing", opts({ isGroup: true })), {
      title: "Not encrypted",
      subtitle: "Checking to see if everyone uses Relay…",
      icon: "open",
    });
  });

  test("UNKNOWN and NOT_RELAY show the mockup's Not encrypted box", () => {
    const expected = {
      title: "Not encrypted",
      subtitle: "Encryption starts automatically when they use Relay.",
      icon: "open",
    };
    assert.deepEqual(e2eBoxContent("unknown", opts()), expected);
    assert.deepEqual(e2eBoxContent("not_relay", opts()), expected);
  });

  test("a non-encrypted group gets the every-member subtitle", () => {
    assert.deepEqual(e2eBoxContent("unknown", opts({ isGroup: true })), {
      title: "Not encrypted",
      subtitle:
        "Encryption starts automatically when every member uses Relay.",
      icon: "open",
    });
  });

  test("RETRYING keeps the Not encrypted title; only the subtitle changes", () => {
    assert.deepEqual(e2eBoxContent("unknown", opts({ retrying: true })), {
      title: "Not encrypted",
      subtitle: "Checking to see if Maya Chen uses Relay…",
      icon: "open",
    });
  });

  test("RETRYING in a group names nobody", () => {
    assert.deepEqual(
      e2eBoxContent("unknown", opts({ isGroup: true, retrying: true })),
      {
        title: "Not encrypted",
        subtitle: "Checking to see if everyone uses Relay…",
        icon: "open",
      },
    );
  });
});

describe("E2E_PROBE_RETRY_TIMEOUT_MS", () => {
  test("the RETRYING backstop is 30 seconds", () => {
    assert.equal(E2E_PROBE_RETRY_TIMEOUT_MS, 30_000);
  });
});
