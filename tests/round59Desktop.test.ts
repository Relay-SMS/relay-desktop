/**
 * node:test pinning the round-59 desktop CSS rules in
 * `src/theme.css`. These are presence assertions on the stylesheet
 * text — the rules themselves render only in the webview, so a
 * device check is still the proof they paint; what these pin is
 * that the rule EXISTS with the exact declarations the device
 * report asked for, so a later cleanup cannot silently drop one.
 * Run with plain node:
 *
 *   node --test tests/round59Desktop.test.ts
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
 * `rule(".bubble-body")` → the text between its braces. The
 * blocks asserted here carry no nested braces.
 */
function rule(selector: string): string {
  // Anchor on `selector + " {"` — prose comments mention these
  // selectors too (e.g. "`.bubble-image.sticker` below"), and a bare
  // indexOf would land in a comment and return the wrong block.
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `missing rule ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.ok(open >= 0 && close > open, `malformed rule ${selector}`);
  return css.slice(open + 1, close);
}

describe("round 59 — raw URLs wrap (item 1)", () => {
  test("a bubble carrying a smart link caps at the 350px media width", () => {
    assert.match(
      css,
      /\.message-row-bubble-wrap:has\(\.bubble-smart-link\),\s*\.message-row-bubble-wrap:has\(\.bubble-smart-action\) \{[^}]*max-width: min\(70%, 350px\);/,
      "the wrap cap must bind URL bubbles at 350px — overflow-wrap: anywhere alone never pulls max-content down on a wide pane",
    );
  });

  test("the link spans break at any character once capped; the body wraps normally", () => {
    // Round 69 item 4: normal words must NOT break mid-word — only
    // URLs (the smart-link / smart-action spans) break at any
    // character. The body keeps overflow-wrap: anywhere, which only
    // breaks a word when it cannot fit on its own line.
    assert.ok(
      !rule(".bubble-body").includes("word-break: break-all;"),
      ".bubble-body must NOT carry word-break: break-all (round 69: mid-word breaks)",
    );
    assert.ok(
      rule(".bubble-body").includes("overflow-wrap: anywhere;"),
      ".bubble-body must keep overflow-wrap: anywhere",
    );
    for (const selector of [".bubble-smart-link", ".bubble-smart-action"]) {
      assert.ok(
        rule(selector).includes("word-break: break-all;"),
        `${selector} must carry word-break: break-all`,
      );
      assert.ok(
        rule(selector).includes("overflow-wrap: anywhere;"),
        `${selector} must keep overflow-wrap: anywhere`,
      );
    }
  });
});

describe("round 59 — media corners and sizing (items 2 and 3)", () => {
  test("non-sticker images round their own corners AND clip-path them", () => {
    assert.ok(
      rule(".bubble-image:not(.sticker)").includes("border-radius: 24px;"),
    );
    assert.ok(
      rule(".bubble-image:not(.sticker)").includes(
        "clip-path: inset(0 round 24px);",
      ),
      "clip-path is the independent clip mechanism — the radius alone did not reach the pixels in the round-58 build",
    );
    assert.ok(
      rule(".bubble-image.sync-media:not(.sticker)").includes(
        "border-radius: 24px;",
      ),
    );
  });

  test("images cap at 350px wide, 474px tall, cropped and centered", () => {
    const base = rule(".bubble-image");
    assert.ok(base.includes("width: 350px;"));
    assert.ok(base.includes("max-height: 474px;"));
    assert.ok(base.includes("object-fit: cover;"));
  });

  test("the video tile caps at 450px, the media placeholder at 474px", () => {
    assert.ok(rule(".sync-video-tile").includes("max-height: 450px;"));
    assert.ok(
      rule(".sync-attachment.sync-media-placeholder").includes(
        "max-height: 474px;",
      ),
    );
  });

  test("stickers stay square at 240x240 with no rounding or cropping", () => {
    const sticker = rule(".bubble-image.sticker");
    assert.ok(sticker.includes("width: 240px;"));
    assert.ok(sticker.includes("height: 240px;"));
    assert.ok(sticker.includes("object-fit: contain;"));
    assert.ok(!sticker.includes("clip-path"));
    assert.ok(!sticker.includes("border-radius"));
  });
});

describe("round 59 — light-mode secondary buttons (item 4)", () => {
  test("a secondary dialog button reads against its card in light mode", () => {
    const override = rule('.app[data-theme="light"] .dialog-button.secondary');
    assert.ok(override.includes("background: var(--surface);"));
  });
});

describe("round 59 — smart-action pills all white on outgoing bubbles (item 6)", () => {
  test("light-mode outgoing pills are white with a white border and hover wash", () => {
    const pill = rule(
      '.app[data-theme="light"] .message-row.outgoing .smart-action-pill',
    );
    // Round 69 item 6: message text inside the outgoing bubble is
    // always white (--on-bubble), no matter the chat color — the old
    // --on-brand derivation goes dark on light chat colors.
    assert.ok(pill.includes("color: var(--on-bubble);"));
    assert.ok(pill.includes("border-color: rgba(255, 255, 255, 0.6);"));
    const hover = rule(
      '.app[data-theme="light"] .message-row.outgoing .smart-action-pill:hover',
    );
    assert.ok(hover.includes("background: rgba(255, 255, 255, 0.12);"));
  });
});

describe("round 59 — incoming timestamp readable (item 7)", () => {
  test("the incoming meta grey is dark enough to read on the grey bubble", () => {
    assert.ok(
      css.includes("--bubble-meta-incoming: #404040;"),
      "light --bubble-meta-incoming must be #404040 (~7:1 on #e9e9eb), not #6b6b6b (~4.3:1)",
    );
    assert.ok(
      !css.includes("--bubble-meta-incoming: #6b6b6b;"),
      "the old #6b6b6b incoming meta must be gone",
    );
    // The outgoing timestamp is untouched — white on the colored bubble.
    assert.ok(css.includes("--bubble-meta-outgoing: rgba(255, 255, 255, 0.75);"));
  });
});

describe("round 59 — reaction picker header emoji (item 9)", () => {
  test("the header emoji matches the grid emojis at 24px", () => {
    assert.ok(
      rule(".bubble-picker-reacted-emoji").includes("font-size: 24px;"),
    );
    assert.ok(
      !rule(".bubble-picker-reacted-emoji").includes("font-size: 32px;"),
    );
    assert.ok(rule(".emoji-button").includes("font-size: 24px;"));
  });
});
