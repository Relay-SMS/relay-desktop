/**
 * node:test for note category / Vault placement parsing in
 * `src/lib/notePlacement.ts` (wire contract: `in_vault` /
 * `category` / `custom_category_id` — see the module header).
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/notePlacement.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  applyNotePlacements,
  noteCategoryKeys,
  parseNotePlacement,
} from "../src/lib/notePlacement.ts";
import type { Note } from "../src/lib/types.ts";

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "7",
    title: "Shopping",
    createdAt: 1000,
    updatedAt: 2000,
    lastMessageAt: null,
    lastMessagePreview: null,
    pinned: false,
    archived: false,
    messageCount: 0,
    ...overrides,
  };
}

describe("parseNotePlacement (wire fields)", () => {
  test("no placement fields = null (older hub keeps stored placement)", () => {
    assert.equal(parseNotePlacement({ id: "7", title: "x" }), null);
  });

  test("custom category wins; in_vault parses", () => {
    assert.deepEqual(
      parseNotePlacement({
        in_vault: true,
        category: null,
        custom_category_id: "3",
      }),
      { categoryKeys: ["custom:3"], inVault: true },
    );
  });

  test("built-in category key maps into the key space", () => {
    assert.deepEqual(
      parseNotePlacement({
        in_vault: false,
        category: "transactions",
        custom_category_id: null,
      }),
      { categoryKeys: ["builtin:transactions"], inVault: false },
    );
  });

  test("both null = default filing; unknown key drops to default", () => {
    assert.deepEqual(
      parseNotePlacement({
        in_vault: false,
        category: null,
        custom_category_id: null,
      }),
      { categoryKeys: [], inVault: false },
    );
    assert.deepEqual(
      parseNotePlacement({ category: "bogus", in_vault: "yes" }),
      { categoryKeys: [], inVault: false },
    );
  });
});

describe("noteCategoryKeys / applyNotePlacements", () => {
  test("unassigned notes default to Personal", () => {
    assert.deepEqual(noteCategoryKeys(note()), ["builtin:personal"]);
    assert.deepEqual(noteCategoryKeys(note({ categoryKeys: [] })), [
      "builtin:personal",
    ]);
  });

  test("assigned keys win over the default", () => {
    assert.deepEqual(
      noteCategoryKeys(note({ categoryKeys: ["custom:3"] })),
      ["custom:3"],
    );
  });

  test("stored placement merges over a cache note; wire fields win", () => {
    const placements = new Map([
      ["7", { categoryKeys: ["custom:3"], inVault: true }],
    ]);
    const [merged] = applyNotePlacements([note()], placements);
    assert.deepEqual(merged.categoryKeys, ["custom:3"]);
    assert.equal(merged.inVault, true);
    const [wire] = applyNotePlacements(
      [note({ categoryKeys: [], inVault: false })],
      placements,
    );
    assert.deepEqual(wire.categoryKeys, []);
    assert.equal(wire.inVault, false);
  });
});
