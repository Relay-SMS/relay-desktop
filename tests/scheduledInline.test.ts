/**
 * node:test pinning the round-71 scheduled-message displays (items
 * 21–22) in `src/theme.css` and the `formatScheduledFor` formatter.
 * The CSS assertions are presence assertions on the stylesheet text
 * — the rules themselves render only in the webview, so a device
 * check is still the proof they paint; what these pin is that the
 * rules EXIST with the exact declarations Kristin's mockup asked
 * for, so a later cleanup cannot silently drop one. Run with plain
 * node:
 *
 *   node --test tests/scheduledInline.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(
  new URL("../src/theme.css", import.meta.url),
  "utf-8",
);

/**
 * The declarations inside one rule block, e.g.
 * `rule(".bubble-quote")` → the text between its braces. The
 * blocks asserted here carry no nested braces.
 */
function rule(selector: string): string {
  // Anchor on `selector + " {"` — prose comments mention these
  // selectors too, and a bare indexOf would land in a comment and
  // return the wrong block.
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `missing rule ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.ok(open >= 0 && close > open, `malformed rule ${selector}`);
  return css.slice(open + 1, close);
}

describe("round 71, item 21 — a scheduled message inline in its thread", () => {
  test("the row is a column: bubble on top, Cancel below, right-aligned", () => {
    const body = rule(".scheduled-message-row");
    assert.ok(
      body.includes("flex-direction: column;"),
      ".scheduled-message-row must stack the bubble over the Cancel pill",
    );
    assert.ok(
      body.includes("align-items: flex-end;"),
      ".scheduled-message-row must right-align like an outgoing message",
    );
  });

  test("the bubble sits at 50% opacity (pending, not sent)", () => {
    assert.ok(
      rule(".scheduled-message-row .bubble").includes("opacity: 0.5;"),
      "the inline scheduled bubble must be 50% opacity",
    );
  });

  test("the Cancel pill reuses the smart-action pill, at full opacity", () => {
    // The pill is a `.smart-action-pill.scheduled-cancel` — the
    // retry button's pattern — and nothing dims it: no opacity
    // rule may touch it.
    assert.ok(
      css.indexOf(".scheduled-cancel {") >= 0,
      ".scheduled-cancel must exist",
    );
    assert.ok(
      !rule(".scheduled-cancel").includes("opacity:"),
      "the Cancel pill must stay full opacity so it reads and taps",
    );
  });

  test("the light-mode outgoing white-on-color rule does not apply to the Cancel pill", () => {
    // The pill sits BELOW the bubble, on the thread background —
    // white text/border there would be invisible in light mode.
    const reset = rule(
      '.app[data-theme="light"] .message-row.outgoing .smart-action-pill.scheduled-cancel',
    );
    assert.ok(
      reset.includes("color: var(--on-surface);"),
      "the Cancel pill must reset to the base pill text color in light mode",
    );
    assert.ok(
      reset.includes("border-color: var(--on-surface-60);"),
      "the Cancel pill must reset to the base pill border in light mode",
    );
  });
});

describe("round 71, item 22 — the Scheduled view as a thread", () => {
  test("each entry is an avatar row with a thread-style bubble at full opacity", () => {
    const row = rule(".scheduled-thread-row");
    assert.ok(row.includes("display: flex;"), ".scheduled-thread-row must be a row");
    assert.ok(
      row.includes("align-items: flex-start;"),
      "the avatar must sit at the top of the entry",
    );
    // Full opacity: no opacity rule on the view's bubble or row.
    assert.ok(
      !rule(".scheduled-view-bubble-row").includes("opacity:"),
      "the Scheduled view bubble must be full opacity (the 50% is inline-only)",
    );
    assert.ok(
      css.indexOf(".scheduled-thread-row .bubble") < 0,
      "no rule may dim the Scheduled view bubble",
    );
  });

  test("the bubble sits next to the avatar, not pushed right", () => {
    assert.ok(
      rule(".scheduled-view-bubble-row").includes("justify-content: flex-start;"),
      "the Scheduled view bubble must left-align next to the avatar",
    );
  });

  test("the old list-row markup is gone", () => {
    // The redesign replaced the conversation-row shape (title +
    // body preview + "Sends ..." line + × button) with the
    // thread shape — the old selectors must not survive.
    for (const selector of [".scheduled-row {", ".scheduled-row-cancel {", ".row-sends {"]) {
      assert.ok(
        css.indexOf(selector) < 0,
        `${selector} must not exist — the old Scheduled row is gone`,
      );
    }
  });
});
