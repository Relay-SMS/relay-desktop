/**
 * node:test for the round-62 item-10 scroll-down arrow decisions in
 * `src/lib/scrollDownArrow.ts`: when the arrow shows, how the
 * new-below badge accumulates and resets, and its label. Run with
 * plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/scrollDownArrow.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  SCROLL_DOWN_PINNED_PX,
  formatNewBelowCount,
  isPinnedToBottom,
  nextNewBelowCount,
  scrollDownArrowLabel,
  shouldShowScrollDownArrow,
} from "../src/lib/scrollDownArrow.ts";

describe("round 62 item 10 — scroll-down arrow", () => {
  test("pinned means within 40px of the bottom, like the pin logic", () => {
    assert.equal(SCROLL_DOWN_PINNED_PX, 40);
    assert.equal(isPinnedToBottom(1000, 900, 100), true);
    assert.equal(isPinnedToBottom(1000, 860, 100), true);
    assert.equal(isPinnedToBottom(1000, 859, 100), false);
    assert.equal(isPinnedToBottom(1000, 0, 100), false);
  });

  test("the arrow shows only while scrolled up in a non-empty thread", () => {
    assert.equal(
      shouldShowScrollDownArrow({ pinnedToBottom: false, messageCount: 12 }),
      true,
    );
    assert.equal(
      shouldShowScrollDownArrow({ pinnedToBottom: true, messageCount: 12 }),
      false,
    );
    assert.equal(
      shouldShowScrollDownArrow({ pinnedToBottom: false, messageCount: 0 }),
      false,
    );
  });

  test("new-below count accumulates while scrolled up, resets at the bottom", () => {
    assert.equal(nextNewBelowCount(0, false, 2), 2);
    assert.equal(nextNewBelowCount(2, false, 1), 3);
    assert.equal(nextNewBelowCount(3, true, 1), 0);
    assert.equal(nextNewBelowCount(0, false, 0), 0);
    assert.equal(nextNewBelowCount(2, false, -1), 2);
  });

  test("the label names the count when any, plain otherwise", () => {
    assert.equal(scrollDownArrowLabel(0), "Scroll to latest");
    assert.equal(scrollDownArrowLabel(1), "1 new message — scroll to latest");
    assert.equal(
      scrollDownArrowLabel(3),
      "3 new messages — scroll to latest",
    );
  });

  test("the badge caps at 99+", () => {
    assert.equal(formatNewBelowCount(0), "0");
    assert.equal(formatNewBelowCount(9), "9");
    assert.equal(formatNewBelowCount(99), "99");
    assert.equal(formatNewBelowCount(100), "99+");
  });
});
