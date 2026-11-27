/**
 * node:test for the scroll-anchoring helpers in
 * `src/lib/scrollAnchor.ts` (round 60, item t): the pinned height
 * delta, the unpinned anchor-row shift, and the anchor-row lookup.
 * The component wiring (ThreadView's polyfill) is device-verified
 * only — there is no DOM on this VM — so the math the polyfill
 * applies is pinned here instead, against fake geometry. Run with
 * plain node (no test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/scrollAnchor.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  anchorContentTop,
  computeAnchoredScrollTop,
  findAnchorRow,
  type ScrollAnchorSnapshot,
} from "../src/lib/scrollAnchor.ts";

/** A snapshot with the anchor at `anchor`, for the common cases. */
function snap(
  scrollHeight: number,
  scrollTop: number,
  anchor: number | null,
): ScrollAnchorSnapshot {
  return { scrollHeight, scrollTop, anchorContentTop: anchor };
}

describe("computeAnchoredScrollTop, pinned to the bottom", () => {
  test("growth above shifts the view up by the height delta", () => {
    // Pinned at the bottom (scrollTop 800 of 1000, viewport 200):
    // content grows by 150 above, the view follows it up.
    assert.equal(
      computeAnchoredScrollTop(snap(1000, 800, 900), snap(1150, 800, 1050), true),
      950,
    );
  });

  test("a shrink above shifts the view back down by the delta", () => {
    assert.equal(
      computeAnchoredScrollTop(snap(1150, 950, 1050), snap(1000, 950, 900), true),
      800,
    );
  });

  test("no height change leaves the view alone", () => {
    assert.equal(
      computeAnchoredScrollTop(snap(1000, 800, 900), snap(1000, 800, 900), true),
      null,
    );
  });

  test("the first paint never adjusts (the pin effect owns it)", () => {
    assert.equal(
      computeAnchoredScrollTop(snap(0, 0, null), snap(1000, 0, 900), true),
      null,
    );
  });

  test("the pinned shift does not need an anchor row", () => {
    assert.equal(
      computeAnchoredScrollTop(snap(1000, 800, null), snap(1150, 800, null), true),
      950,
    );
  });
});

describe("computeAnchoredScrollTop, scrolled up (round 60, item t)", () => {
  test("growth above the viewport shifts the view by the anchor's movement", () => {
    // Scrolled up (scrollTop 400 of 1000): a preview image lands
    // in a row above, the anchor row moves down 150, the view
    // follows it so the content under the viewport does not move.
    assert.equal(
      computeAnchoredScrollTop(snap(1000, 400, 500), snap(1150, 400, 650), false),
      550,
    );
  });

  test("growth BELOW the viewport leaves the view alone", () => {
    // A new message lands below: scrollHeight grows, but the
    // anchor row never moves — a blind delta shift would have
    // yanked the view down by 150 here.
    assert.equal(
      computeAnchoredScrollTop(snap(1000, 400, 500), snap(1150, 400, 500), false),
      null,
    );
  });

  test("a shrink above the viewport shifts the view back up", () => {
    // A preview image fails and drops its reserved box: the anchor
    // row moves up 150, the view follows it back.
    assert.equal(
      computeAnchoredScrollTop(snap(1150, 550, 650), snap(1000, 550, 500), false),
      400,
    );
  });

  test("no anchor row (unmounted, or empty list) leaves the view alone", () => {
    assert.equal(
      computeAnchoredScrollTop(snap(1000, 400, null), snap(1150, 400, 650), false),
      null,
    );
    assert.equal(
      computeAnchoredScrollTop(snap(1000, 400, 500), snap(1150, 400, null), false),
      null,
    );
  });

  test("an unmoved anchor leaves the view alone", () => {
    assert.equal(
      computeAnchoredScrollTop(snap(1000, 400, 500), snap(1000, 400, 500), false),
      null,
    );
  });
});

/** A fake element carrying only a bounding rect. */
function fakeRow(top: number, bottom: number): Element {
  return {
    getBoundingClientRect: () => ({ top, bottom }),
  } as unknown as Element;
}

/** A fake scroll container with the given rows, top and scrollTop. */
function fakeContainer(
  rows: Element[],
  top: number,
  scrollTop: number,
): HTMLElement {
  return {
    scrollTop,
    getBoundingClientRect: () => ({ top, bottom: top + 600 }),
    querySelectorAll: () => rows,
  } as unknown as HTMLElement;
}

describe("findAnchorRow", () => {
  test("picks the first row whose bottom is below the container top", () => {
    const rows = [fakeRow(-200, 90), fakeRow(90, 150), fakeRow(150, 300)];
    assert.equal(findAnchorRow(fakeContainer(rows, 100, 400)), rows[1]);
  });

  test("a row ending exactly at the top (+1 tolerance) is not the anchor", () => {
    const rows = [fakeRow(0, 101), fakeRow(101, 200)];
    assert.equal(findAnchorRow(fakeContainer(rows, 100, 0)), rows[1]);
  });

  test("returns null when every row is above the viewport", () => {
    const rows = [fakeRow(-200, 50), fakeRow(50, 99)];
    assert.equal(findAnchorRow(fakeContainer(rows, 100, 400)), null);
  });

  test("returns null for an empty list", () => {
    assert.equal(findAnchorRow(fakeContainer([], 100, 0)), null);
  });
});

describe("anchorContentTop", () => {
  test("is the row's viewport offset plus the container's scrollTop", () => {
    const container = fakeContainer([], 100, 500);
    assert.equal(anchorContentTop(container, fakeRow(150, 200)), 550);
  });

  test("scrolling does not change it — only the row moving does", () => {
    // Same row, scrolled 200 further: its viewport top drops by
    // 200 and scrollTop rises by 200, so the content distance is
    // unchanged — a scroll gesture can never fake growth.
    const before = fakeContainer([], 100, 500);
    const after = fakeContainer([], 100, 700);
    assert.equal(anchorContentTop(before, fakeRow(150, 200)), 550);
    assert.equal(anchorContentTop(after, fakeRow(-50, 0)), 550);
  });
});
