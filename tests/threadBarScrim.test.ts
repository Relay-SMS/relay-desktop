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
    // Light / dark / AMOLED peaks and feather mid-stops.
    assert.ok(css.includes("--bar-scrim-peak: rgba(255, 255, 255, 0.92);"));
    assert.ok(css.includes("--bar-scrim-half: rgba(255, 255, 255, 0.46);"));
    assert.ok(css.includes("--bar-scrim-peak: rgba(27, 27, 27, 0.92);"));
    assert.ok(css.includes("--bar-scrim-half: rgba(27, 27, 27, 0.46);"));
    assert.ok(css.includes("--bar-scrim-peak: rgba(0, 0, 0, 0.92);"));
    assert.ok(css.includes("--bar-scrim-half: rgba(0, 0, 0, 0.46);"));
  });

  test("the header layer extends 96px below the bar and feathers out", () => {
    const header = rule(".thread-header::before");
    assert.ok(header.includes("inset: 0 0 -96px 0;"));
    assert.ok(header.includes("var(--bar-scrim-peak) 0,"));
    assert.ok(
      header.includes("var(--bar-scrim-peak) calc(100% - 96px),"),
    );
    assert.ok(
      header.includes("var(--bar-scrim-half) calc(100% - 48px),"),
    );
    assert.ok(header.includes("transparent 100%"));
    assert.ok(!header.includes("backdrop-filter"));
  });

  test("the composer layer reaches 20px above the bar and feathers out", () => {
    const composer = rule(".composer::before");
    assert.ok(composer.includes("inset: -20px 0 0 0;"));
    assert.ok(composer.includes("var(--bar-scrim-peak) 0,"));
    assert.ok(
      composer.includes("var(--bar-scrim-peak) calc(100% - 20px),"),
    );
    assert.ok(
      composer.includes("var(--bar-scrim-half) calc(100% - 10px),"),
    );
    assert.ok(composer.includes("transparent 100%"));
    assert.ok(!composer.includes("backdrop-filter"));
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
