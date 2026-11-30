/**
 * node:test pinning the round-71 reply-quote redesign (item 18) in
 * `src/theme.css`. These are presence assertions on the stylesheet
 * text — the rules themselves render only in the webview, so a
 * device check is still the proof they paint; what these pin is
 * that the rule EXISTS with the exact declarations Kristin's
 * screenshot asked for, so a later cleanup cannot silently drop
 * one. Run with plain node:
 *
 *   node --test tests/replyQuote.test.ts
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

describe("round 71, item 18 — the reply quote is a darker box inside the bubble", () => {
  test("the quote darkens the bubble's own color instead of painting a fixed grey", () => {
    // A translucent black overlay: the browser darkens whatever
    // bubble color sits beneath it — green → darker green, blue →
    // darker blue, a custom color → a darker shade of it, a gradient
    // slice → a darker slice. Nothing is hardcoded per color.
    assert.ok(
      rule(".bubble-quote").includes("background: rgba(0, 0, 0, 0.25);"),
      ".bubble-quote must darken the bubble with a black overlay, not a fixed grey",
    );
    assert.ok(
      !rule(".bubble-quote").includes("rgba(128, 128, 128,"),
      ".bubble-quote must not keep the old fixed-grey background",
    );
  });

  test("the quote has no accent edge — it is a plain darker box, like the screenshot", () => {
    assert.ok(
      !rule(".bubble-quote").includes("border-left"),
      ".bubble-quote must not carry a left accent border",
    );
    // No rule anywhere may paint an accent edge on a quote.
    for (const selector of [
      ".message-row.outgoing .bubble-quote",
      ".message-row.outgoing .bubble.big-emoji .bubble-quote",
      ".message-row.outgoing .bubble.bubble-media .bubble-quote",
    ]) {
      assert.ok(
        css.indexOf(`${selector} {`) < 0,
        `${selector} must not exist — the accent edge is gone`,
      );
    }
  });

  test("the sender name inherits the bubble text color (white bold on a dark bubble)", () => {
    // The screenshot shows a white bold name on the darker box —
    // not the old brand-blue name on incoming bubbles.
    assert.ok(
      !rule(".bubble-quote-sender").includes("color:"),
      ".bubble-quote-sender must not set its own color — it inherits the bubble's",
    );
    assert.ok(
      rule(".bubble-quote-sender").includes("font-weight: 600;"),
      ".bubble-quote-sender must stay bold",
    );
    assert.ok(
      css.indexOf(".message-row.incoming .bubble-quote-sender {") < 0,
      "the incoming brand-blue sender override must be gone",
    );
  });

  test("the quoted text is one line, truncated with an ellipsis", () => {
    const body = rule(".bubble-quote-body");
    assert.ok(
      body.includes("white-space: nowrap;"),
      ".bubble-quote-body must be a single line",
    );
    assert.ok(
      body.includes("text-overflow: ellipsis;"),
      ".bubble-quote-body must truncate with an ellipsis",
    );
    assert.ok(
      !body.includes("-webkit-line-clamp"),
      ".bubble-quote-body must not keep the old two-line clamp",
    );
  });
});
