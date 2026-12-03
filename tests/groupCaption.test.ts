/**
 * node:test pinning the group-caption fix in `src/theme.css` and
 * `src/components/ThreadView.tsx`: in a group thread a joined
 * image/video caption stacks its time/status on its own row
 * below the caption text (the inset row put the time beside the
 * caption's last line, under the sender avatar hanging off the
 * bubble's bottom-left corner). 1:1 threads and notes keep the
 * inset row. The CSS assertions are presence assertions on the
 * stylesheet text — the rules render only in the webview, so a
 * device check is still the proof they paint. Run with plain
 * node:
 *
 *   node --test tests/groupCaption.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(
  new URL("../src/theme.css", import.meta.url),
  "utf-8",
);
const threadView = readFileSync(
  new URL("../src/components/ThreadView.tsx", import.meta.url),
  "utf-8",
);

/**
 * The declarations inside one rule block. The blocks asserted
 * here carry no nested braces. Anchored on `selector + " {"` so
 * prose comments mentioning a selector cannot match first.
 */
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `missing rule ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.ok(open >= 0 && close > open, `malformed rule ${selector}`);
  return css.slice(open + 1, close);
}

describe("group caption — the time drops to its own row in groups", () => {
  test("the group caption bar stacks: column, stretched, 2px gap", () => {
    const body = rule(
      ".message-row.in-group .bubble.bubble-media > .bubble-media-caption",
    );
    assert.ok(
      body.includes("flex-direction: column;"),
      "a group caption must stack the time below the caption text",
    );
    assert.ok(
      body.includes("align-items: stretch;"),
      "the caption text must keep the bar's full width when stacked",
    );
    assert.ok(
      body.includes("gap: 2px;"),
      "the stacked gap must match a text bubble's body/meta gap",
    );
  });

  test("the base caption bar keeps the inset row for 1:1 and notes", () => {
    const body = rule(".bubble.bubble-media > .bubble-media-caption");
    assert.ok(
      body.includes("flex-direction: row;"),
      "the non-group caption bar must keep caption and time on one row",
    );
    assert.ok(
      body.includes("align-items: flex-end;"),
      "the inset time must stay bottom-aligned beside the last line",
    );
  });

  test("joined caption padding matches the regular bubble", () => {
    const body = rule(".bubble.bubble-media > .bubble-media-caption");
    assert.ok(
      body.includes("padding: 10px 14px;"),
      "the joined caption bar must carry text-bubble padding",
    );
  });

  test("multi/group caption is a regular bubble below the media", () => {
    const body = rule(
      ".bubble.bubble-media > .bubble-media-caption-regular",
    );
    assert.ok(body.includes("width: auto;"));
    assert.ok(body.includes("border-radius: 18px;"));
    assert.ok(body.includes("flex-direction: column;"));
    assert.ok(
      css.includes(
        ".bubble.bubble-media:has(> .bubble-media-caption-regular)",
      ),
      "regular captions must un-join the image corners/gap",
    );
    assert.ok(
      threadView.includes("bubble-media-caption-regular"),
      "ThreadView must render group/multi captions as regular bubbles",
    );
    assert.ok(
      threadView.includes("imageGroup.captions"),
      "a collapsed stack must render every member caption below it",
    );
  });

  test("only group rows carry the in-group class, never notes", () => {
    assert.ok(
      threadView.includes(
        'conversation?.isGroup && !isNote ? " in-group" : ""',
      ),
      "the message row must mark group rows (and only group rows)",
    );
  });
});
