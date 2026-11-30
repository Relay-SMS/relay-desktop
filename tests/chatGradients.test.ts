/**
 * node:test for the subtle chat gradients in
 * `src/lib/chatGradients.ts` (pure logic — the viewport sampling in
 * ThreadView and the picker swatches live elsewhere and are
 * device-verified). Run with plain node:
 *
 *   node --test tests/chatGradients.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  GRADIENT_PRESETS,
  gradientById,
  gradientSliceColors,
  gradientValue,
  interpolateColor,
  parseGradientValue,
} from "../src/lib/chatGradients.ts";

/** WCAG contrast of a color against white (ON_BUBBLE text). */
function contrastVsWhite(hex: string): number {
  const linearize = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const channels = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const luminance =
    0.2126 * linearize(channels[0]) +
    0.7152 * linearize(channels[1]) +
    0.0722 * linearize(channels[2]);
  return 1.05 / (luminance + 0.05);
}

describe("GRADIENT_PRESETS", () => {
  test("four gradients, each anchored on a known family", () => {
    assert.equal(GRADIENT_PRESETS.length, 4);
    assert.deepEqual(
      GRADIENT_PRESETS.map((g) => g.id),
      ["olive", "blue", "violet", "teal"],
    );
  });

  test("both ends of every gradient keep white text readable (≥ 4.5:1)", () => {
    for (const gradient of GRADIENT_PRESETS) {
      for (const end of [gradient.top, gradient.bottom]) {
        assert.ok(
          contrastVsWhite(end) >= 4.5,
          `${gradient.id} end ${end} is ${contrastVsWhite(end)}:1 vs white`,
        );
      }
    }
  });

  test("the top end is always darker than the bottom end", () => {
    for (const gradient of GRADIENT_PRESETS) {
      assert.ok(
        contrastVsWhite(gradient.top) > contrastVsWhite(gradient.bottom),
        `${gradient.id}: top must be darker than bottom`,
      );
    }
  });

  test("the olive gradient ends on the olive solid", () => {
    // Kristin asked for #6F6A59 as one end; no lighter olive passes
    // 4.5:1, so it is the lighter (bottom) end.
    assert.equal(gradientById("olive")?.bottom, "#6F6A59");
  });
});

describe("parseGradientValue / gradientValue", () => {
  test("round-trips through the stored value", () => {
    for (const gradient of GRADIENT_PRESETS) {
      assert.equal(gradientValue(gradient.id), `gradient:${gradient.id}`);
      assert.equal(parseGradientValue(gradientValue(gradient.id)), gradient);
    }
  });

  test("unknown ids and non-gradient values return null", () => {
    assert.equal(parseGradientValue("gradient:nope"), null);
    assert.equal(parseGradientValue("#1E4FD8"), null);
    assert.equal(parseGradientValue(null), null);
    assert.equal(gradientById("nope"), null);
  });
});

describe("interpolateColor", () => {
  test("t = 0 is the top color, t = 1 the bottom color", () => {
    assert.equal(interpolateColor("#000000", "#FFFFFF", 0), "#000000");
    assert.equal(interpolateColor("#000000", "#FFFFFF", 1), "#FFFFFF");
  });

  test("the midpoint is the channel-wise average", () => {
    assert.equal(interpolateColor("#000000", "#FFFFFF", 0.5), "#808080");
    assert.equal(interpolateColor("#1E4FD8", "#3560DD", 0.5), "#2A58DB");
  });

  test("t clamps outside [0, 1]", () => {
    assert.equal(interpolateColor("#000000", "#FFFFFF", -2), "#000000");
    assert.equal(interpolateColor("#000000", "#FFFFFF", 2), "#FFFFFF");
  });
});

describe("gradientSliceColors (viewport sampling)", () => {
  const olive = gradientById("olive")!;
  const VIEWPORT_TOP = 100;
  const VIEWPORT_HEIGHT = 800;

  test("a bubble at the very top gets the top color at both edges", () => {
    const slice = gradientSliceColors(
      olive,
      VIEWPORT_TOP,
      VIEWPORT_TOP + 60,
      VIEWPORT_TOP,
      VIEWPORT_HEIGHT,
    );
    assert.equal(slice.top, olive.top);
    assert.notEqual(slice.bottom, olive.bottom);
  });

  test("a bubble at the very bottom gets the bottom color", () => {
    const slice = gradientSliceColors(
      olive,
      VIEWPORT_TOP + VIEWPORT_HEIGHT - 60,
      VIEWPORT_TOP + VIEWPORT_HEIGHT,
      VIEWPORT_TOP,
      VIEWPORT_HEIGHT,
    );
    assert.equal(slice.bottom, olive.bottom);
    assert.notEqual(slice.top, olive.top);
  });

  test("a middle bubble interpolates between the ends", () => {
    const slice = gradientSliceColors(
      olive,
      VIEWPORT_TOP + 370,
      VIEWPORT_TOP + 430,
      VIEWPORT_TOP,
      VIEWPORT_HEIGHT,
    );
    assert.equal(
      slice.top,
      interpolateColor(olive.top, olive.bottom, 370 / 800),
    );
    assert.equal(
      slice.bottom,
      interpolateColor(olive.top, olive.bottom, 430 / 800),
    );
  });

  test("a bubble spanning the viewport gets both end colors", () => {
    const slice = gradientSliceColors(
      olive,
      VIEWPORT_TOP,
      VIEWPORT_TOP + VIEWPORT_HEIGHT,
      VIEWPORT_TOP,
      VIEWPORT_HEIGHT,
    );
    assert.equal(slice.top, olive.top);
    assert.equal(slice.bottom, olive.bottom);
  });

  test("a bubble outside the viewport clamps to an end color", () => {
    const above = gradientSliceColors(
      olive,
      VIEWPORT_TOP - 200,
      VIEWPORT_TOP - 140,
      VIEWPORT_TOP,
      VIEWPORT_HEIGHT,
    );
    assert.equal(above.top, olive.top);
    assert.equal(above.bottom, olive.top);
    const below = gradientSliceColors(
      olive,
      VIEWPORT_TOP + VIEWPORT_HEIGHT + 140,
      VIEWPORT_TOP + VIEWPORT_HEIGHT + 200,
      VIEWPORT_TOP,
      VIEWPORT_HEIGHT,
    );
    assert.equal(below.top, olive.bottom);
    assert.equal(below.bottom, olive.bottom);
  });
});
