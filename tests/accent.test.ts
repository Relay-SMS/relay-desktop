/**
 * node:test for the accent-color logic in `src/lib/accent.ts`
 * (pure logic — the Settings UI and the `.app` override wiring
 * live elsewhere and are device-verified). Run with plain node
 * (no test framework in package.json):
 *
 *   node --test tests/accent.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  ACCENT_PRESETS,
  accentValueSolidColor,
  accentValueString,
  DEFAULT_ACCENT,
  ON_BUBBLE,
  ON_LIGHT_ACCENT,
  deriveAccentVars,
  parseAccentColor,
  parseAccentValue,
} from "../src/lib/accent.ts";

const HEX_PATTERN = /^#[0-9A-F]{6}$/;

/** Every channel of an `#RRGGBB` color, as numbers. */
function channels(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

/** WCAG contrast of a color against white (ON_BUBBLE text). */
function contrastVsWhite(hex: string): number {
  const linearize = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const [r, g, b] = channels(hex);
  const luminance =
    0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
  return 1.05 / (luminance + 0.05);
}

describe("ACCENT_PRESETS", () => {
  test("starts with the default accent and holds 6–16 presets", () => {
    assert.equal(ACCENT_PRESETS[0], DEFAULT_ACCENT);
    assert.ok(ACCENT_PRESETS.length >= 6);
    assert.ok(ACCENT_PRESETS.length <= 16);
  });

  test("every preset is an uppercase #RRGGBB color", () => {
    for (const preset of ACCENT_PRESETS) {
      assert.match(preset, HEX_PATTERN, preset);
    }
  });

  test("no preset is near-white or near-black", () => {
    for (const preset of ACCENT_PRESETS) {
      const [r, g, b] = channels(preset);
      const brightest = Math.max(r, g, b);
      const darkest = Math.min(r, g, b);
      // Mid-tone: neither washed out (all channels high) nor
      // vanishingly dark (all channels low).
      assert.ok(brightest >= 100, `${preset} is too dark`);
      assert.ok(darkest <= 200, `${preset} is too light`);
    }
  });

  test("round-71 presets keep white bubble text readable (≥ 4.5:1)", () => {
    // Message text on a colored bubble is always white (ON_BUBBLE),
    // so every round-71 preset must pass WCAG AA against white.
    // (The pre-existing amber #D97706 is the one exception at
    // 3.19:1 — it predates the always-white bubble-text rule from
    // round 69, and changing its hex is a product decision, not
    // part of this round — so it is excluded here, not hidden.)
    for (const preset of [
      "#6F6A59", // Olive
      "#047857", // Forest
      "#9D4459", // Dusty rose
      "#B45309", // Warm gold
      "#6B6560", // Grey
      "#BE123C", // Crimson
    ]) {
      assert.ok(
        ACCENT_PRESETS.includes(preset),
        `${preset} must be a preset`,
      );
      assert.ok(
        contrastVsWhite(preset) >= 4.5,
        `${preset} is ${contrastVsWhite(preset)}:1 vs white`,
      );
    }
  });
});

describe("parseAccentColor", () => {
  test("accepts uppercase #RRGGBB unchanged", () => {
    assert.equal(parseAccentColor("#1E4FD8"), "#1E4FD8");
  });

  test("accepts lowercase #RRGGBB and normalizes to uppercase", () => {
    assert.equal(parseAccentColor("#1e4fd8"), "#1E4FD8");
  });

  test("accepts mixed-case #RRGGBB", () => {
    assert.equal(parseAccentColor("#aBcDeF"), "#ABCDEF");
  });

  test("expands #RGB by doubling each digit", () => {
    assert.equal(parseAccentColor("#18f"), "#1188FF");
    assert.equal(parseAccentColor("#ABC"), "#AABBCC");
  });

  test("rejects null and undefined", () => {
    assert.equal(parseAccentColor(null), null);
    assert.equal(parseAccentColor(undefined), null);
  });

  test("rejects non-strings", () => {
    assert.equal(parseAccentColor(123456), null);
    assert.equal(parseAccentColor({}), null);
    assert.equal(parseAccentColor(true), null);
  });

  test("rejects an empty string and a missing #", () => {
    assert.equal(parseAccentColor(""), null);
    assert.equal(parseAccentColor("1E4FD8"), null);
  });

  test("rejects the wrong length", () => {
    assert.equal(parseAccentColor("#12"), null);
    assert.equal(parseAccentColor("#1234"), null);
    assert.equal(parseAccentColor("#12345"), null);
    assert.equal(parseAccentColor("#1234567"), null);
  });

  test("rejects non-hex characters", () => {
    assert.equal(parseAccentColor("#GGGGGG"), null);
    assert.equal(parseAccentColor("#12 456"), null);
    assert.equal(parseAccentColor("#ZZZ"), null);
  });
});

describe("deriveAccentVars", () => {
  test("default blue: sane values, pressed darker, tint light", () => {
    const vars = deriveAccentVars(DEFAULT_ACCENT);
    assert.equal(vars["--brand"], DEFAULT_ACCENT);
    assert.equal(vars["--pill-blue"], DEFAULT_ACCENT);
    const [br, bg, bb] = channels(vars["--brand"]);
    const [pr, pg, pb] = channels(vars["--brand-pressed"]);
    assert.ok(pr < br && pg < bg && pb < bb, "pressed must be darker");
    const [tr, tg, tb] = channels(vars["--brand-tint"]);
    assert.ok(tr > 200 && tg > 200 && tb > 200, "tint must be light");
    assert.equal(vars["--on-brand"], "#FFFFFF");
    assert.equal(vars["--on-brand-tint"], "#001C40");
  });

  test("dark accent: on-brand is white", () => {
    const vars = deriveAccentVars("#1E1B4B");
    assert.equal(vars["--brand"], "#1E1B4B");
    assert.equal(vars["--on-brand"], "#FFFFFF");
  });

  test("message text on the bubble is always white, whatever the accent", () => {
    // Round 69 (Kristin): a light chat color flipped bubble text
    // dark through the luminance-derived --on-brand. --on-bubble
    // is a constant white — every preset, a light custom color
    // (amber, pale yellow, near-white), and a dark one alike.
    for (const accent of [
      ...ACCENT_PRESETS,
      "#D97706",
      "#F5D90A",
      "#FDE68A",
      "#FFFFFF",
      "#1E1B4B",
    ]) {
      assert.equal(
        deriveAccentVars(accent)["--on-bubble"],
        "#FFFFFF",
        `${accent} must keep white bubble text`,
      );
      assert.equal(ON_BUBBLE, "#FFFFFF");
    }
  });

  test("light accent: on-brand is the dark color", () => {
    const vars = deriveAccentVars("#F5D90A");
    assert.equal(vars["--brand"], "#F5D90A");
    assert.equal(vars["--on-brand"], ON_LIGHT_ACCENT);
  });

  test("luminance boundary: colors either side choose differently", () => {
    // #757575 (luminance 0.178) sits just below the 0.179
    // threshold; #767676 (0.181) sits just above it.
    assert.equal(deriveAccentVars("#757575")["--on-brand"], "#FFFFFF");
    assert.equal(
      deriveAccentVars("#767676")["--on-brand"],
      ON_LIGHT_ACCENT,
    );
  });

  test("every preset derives readable on-brand text", () => {
    for (const preset of ACCENT_PRESETS) {
      const vars = deriveAccentVars(preset);
      assert.ok(
        vars["--on-brand"] === "#FFFFFF" ||
          vars["--on-brand"] === ON_LIGHT_ACCENT,
        `${preset} picked an unexpected on-brand color`,
      );
    }
  });

  test("all values are uppercase #RRGGBB and pill follows brand", () => {
    for (const accent of [...ACCENT_PRESETS, "#F5D90A", "#1E1B4B"]) {
      const vars = deriveAccentVars(accent);
      for (const [name, value] of Object.entries(vars)) {
        assert.match(value, HEX_PATTERN, `${accent} ${name}`);
      }
      assert.equal(vars["--pill-blue"], vars["--brand"]);
      // Round 48 — the plain-outgoing green follows the accent too,
      // so a custom color replaces the green as well as the blue.
      assert.equal(vars["--brand-plain"], vars["--brand"]);
      assert.equal(
        vars["--brand-plain-pressed"],
        vars["--brand-pressed"],
      );
    }
  });

  test("returns exactly the nine brand variables", () => {
    const keys = Object.keys(deriveAccentVars(DEFAULT_ACCENT)).sort();
    assert.deepEqual(keys, [
      "--brand",
      "--brand-plain",
      "--brand-plain-pressed",
      "--brand-pressed",
      "--brand-tint",
      "--on-brand",
      "--on-brand-tint",
      "--on-bubble",
      "--pill-blue",
    ]);
  });

  test("an invalid accent falls back to the default derivation", () => {
    assert.deepEqual(
      deriveAccentVars("not a color"),
      deriveAccentVars(DEFAULT_ACCENT),
    );
    assert.deepEqual(
      deriveAccentVars("#12"),
      deriveAccentVars(DEFAULT_ACCENT),
    );
  });
});

describe("parseAccentValue (round 71 — gradients)", () => {
  test("a hex parses as a solid", () => {
    assert.deepEqual(parseAccentValue("#1e4fd8"), {
      kind: "solid",
      hex: "#1E4FD8",
    });
    assert.deepEqual(parseAccentValue("#ABC"), {
      kind: "solid",
      hex: "#AABBCC",
    });
  });

  test("a known gradient id parses as a gradient", () => {
    assert.deepEqual(parseAccentValue("gradient:olive"), {
      kind: "gradient",
      id: "olive",
    });
    assert.equal(accentValueString(parseAccentValue("gradient:blue")!), "gradient:blue");
  });

  test("an unknown gradient id or junk returns null", () => {
    assert.equal(parseAccentValue("gradient:nope"), null);
    assert.equal(parseAccentValue("gradient:"), null);
    assert.equal(parseAccentValue("not a color"), null);
    assert.equal(parseAccentValue(null), null);
    assert.equal(parseAccentValue(42), null);
  });

  test("a gradient's solid color is its top (darker) end", () => {
    assert.equal(
      accentValueSolidColor(parseAccentValue("gradient:olive")!),
      "#5D594A",
    );
    assert.equal(
      accentValueSolidColor(parseAccentValue("#1E4FD8")!),
      "#1E4FD8",
    );
  });
});

describe("deriveAccentVars with a gradient", () => {
  test("a gradient derives brand surfaces from its top color", () => {
    const vars = deriveAccentVars("gradient:olive");
    assert.equal(vars["--brand"], "#5D594A");
    assert.equal(vars["--pill-blue"], "#5D594A");
    assert.equal(vars["--on-bubble"], "#FFFFFF");
  });

  test("an unknown gradient id falls back to the default", () => {
    assert.deepEqual(
      deriveAccentVars("gradient:nope"),
      deriveAccentVars(DEFAULT_ACCENT),
    );
  });
});
