/**
 * node:test pinning the thread header/composer bar scrim in
 * `src/theme.css` (Kristin 2026-12-02): no blur/glass over
 * background images — the canvas-tint gradient plateau/feather
 * runs top and bottom over flat and image backgrounds alike,
 * matching mobile. These are presence assertions on the
 * stylesheet text — the rules themselves render only in the
 * webview, so a device check is still the proof they paint;
 * what these pin is that the gradient treatment EXISTS with the
 * exact geometry, and that the old image-only veil + backdrop
 * blur cannot silently come back. Run with plain node:
 *
 *   node --test tests/threadBarScrim.test.ts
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
 * `rule(".thread-header::before")` → the text between its
 * braces. The blocks asserted here carry no nested braces.
 */
function rule(selector: string): string {
  // Anchor on `selector + " {"` — prose comments mention these
  // selectors too, and a bare indexOf would land in a comment
  // and return the wrong block.
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `missing rule ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.ok(open >= 0 && close > open, `malformed rule ${selector}`);
  return css.slice(open + 1, close);
}

describe("thread bar scrim — gradient feather, no glass", () => {
  test("the scrim tokens are the canvas tint in every theme", () => {
    // Light / dark / AMOLED peaks. The mask carries the falloff;
    // there is no half token any more.
    assert.ok(css.includes("--bar-scrim-peak: rgba(255, 255, 255, 0.92);"));
    assert.ok(css.includes("--bar-scrim-peak: rgba(27, 27, 27, 0.92);"));
    assert.ok(css.includes("--bar-scrim-peak: rgba(0, 0, 0, 0.92);"));
    assert.ok(!css.includes("--bar-scrim-half"));
  });

  test("the header layer extends 160px below the bar, smoothstep feather", () => {
    const header = rule(".thread-header::before");
    assert.ok(header.includes("inset: 0 0 -160px 0;"));
    assert.ok(header.includes("background: var(--bar-scrim-peak);"));
    // Smoothstep mask starting 32px inside the bar (192px from the
    // layer's far edge) so there is no slope break / visible line.
    assert.ok(header.includes("#000 calc(100% - 192px),"));
    assert.ok(header.includes("rgba(0, 0, 0, 0.5) calc(100% - 96px),"));
    assert.ok(header.includes("transparent 100%"));
    assert.ok(!header.includes("backdrop-filter"));
  });

  test("the composer feather is shifted down: 32px reach, 64px curve", () => {
    // Shifted down so it stops covering the last message at rest
    // (16px above the bar = 0.156 mask strength) while the
    // composer area stays feathered (plateau 32px inside the bar,
    // half strength at its top edge). The header keeps 160px.
    const composer = rule(".composer::before");
    assert.ok(composer.includes("inset: -32px 0 0 0;"));
    assert.ok(composer.includes("background: var(--bar-scrim-peak);"));
    assert.ok(composer.includes("#000 calc(100% - 64px),"));
    assert.ok(composer.includes("rgba(0, 0, 0, 0.5) calc(100% - 32px),"));
    assert.ok(composer.includes("rgba(0, 0, 0, 0.156) calc(100% - 16px),"));
    assert.ok(composer.includes("transparent 100%"));
    assert.ok(!composer.includes("backdrop-filter"));
  });

  test("date pill and scroll-down arrow paint above the feathers", () => {
    // Bars are z-index 30; the pill/arrow sit inside the feathers'
    // reach, so they render outside the list wrap at z-index 31.
    assert.ok(rule(".floating-date-pill").includes("z-index: 31;"));
    assert.ok(rule(".scroll-down-arrow").includes("z-index: 31;"));
  });

  test("no image-only veil/blur gating remains on the bars", () => {
    assert.ok(!css.includes("--glass-veil-"));
    assert.ok(!css.includes("--glass-flat-"));
    assert.ok(!css.includes("blur(24px)"));
    assert.ok(
      !css.includes(".thread-pane.has-bg-image .thread-header::before"),
    );
    assert.ok(
      !css.includes(".thread-pane.has-bg-image .composer::before"),
    );
  });

  test("has-bg-image still kills the avatar backing disc on a photo", () => {
    assert.ok(
      css.includes(
        ".thread-pane.has-bg-image .message-row-avatar .avatar::before,",
      ),
    );
    assert.ok(
      css.includes(
        ".thread-pane.has-bg-image .typing-avatars .avatar::before {",
      ),
    );
  });
});
