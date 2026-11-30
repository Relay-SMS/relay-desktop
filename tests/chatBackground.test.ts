/**
 * node:test for the per-chat background store in
 * `src/lib/chatBackground.ts` (pure logic — the popup UI, the file
 * writes in `chatBackgroundFiles.ts`, and the ThreadView wiring live
 * elsewhere and are device-verified). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/chatBackground.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  CHAT_BACKGROUND_DIR,
  CHAT_BACKGROUND_KEY_PREFIX,
  DEFAULT_BRIGHTNESS_DARK,
  DEFAULT_BRIGHTNESS_LIGHT,
  chatBackgroundBrightnessStorageKey,
  chatBackgroundFileValue,
  chatBackgroundRelativePath,
  chatBackgroundStorageKey,
  chatBackgroundStyle,
  clearChatBackground,
  defaultBrightness,
  dimOpacity,
  effectiveBrightness,
  getChatBackground,
  getChatBrightness,
  parseBrightness,
  parseChatBackground,
  setChatBackground,
  setChatBrightness,
} from "../src/lib/chatBackground.ts";

/** Minimal in-memory localStorage, installed as `window` per test. */
function makeFakeStorage(): {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
  clear: () => void;
} {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
  };
}

const storage = makeFakeStorage();
const CONV = "123";

describe("chatBackground store", () => {
  beforeEach(() => {
    storage.clear();
    globalThis.window = { localStorage: storage };
  });

  afterEach(() => {
    delete globalThis.window;
  });

  test("keys are one per conversation under the relay.chatBackground. prefix", () => {
    assert.equal(chatBackgroundStorageKey(CONV), "relay.chatBackground.123");
    assert.equal(CHAT_BACKGROUND_KEY_PREFIX, "relay.chatBackground.");
    assert.notEqual(
      chatBackgroundStorageKey("a"),
      chatBackgroundStorageKey("b"),
    );
    assert.equal(
      chatBackgroundBrightnessStorageKey(CONV),
      "relay.chatBackgroundBrightness.123",
    );
  });

  test("get returns null when nothing is stored", () => {
    assert.equal(getChatBackground(CONV), null);
    assert.equal(getChatBrightness(CONV), null);
  });

  test("a solid color round-trips (normalized to uppercase)", () => {
    setChatBackground(CONV, "#0f766e");
    assert.deepEqual(getChatBackground(CONV), {
      kind: "color",
      color: "#0F766E",
    });
    assert.equal(
      storage.getItem(chatBackgroundStorageKey(CONV)),
      "#0F766E",
    );
  });

  test("an image reference round-trips", () => {
    setChatBackground(CONV, "file:chat_backgrounds/123.jpg");
    assert.deepEqual(getChatBackground(CONV), {
      kind: "image",
      file: "chat_backgrounds/123.jpg",
    });
  });

  test("an invalid value reads as no background", () => {
    assert.equal(parseChatBackground("banana"), null);
    assert.equal(parseChatBackground("file:../etc/passwd"), null);
    assert.equal(parseChatBackground("file:/abs/path.jpg"), null);
    assert.equal(parseChatBackground("file:avatars/1.jpg"), null);
    assert.equal(parseChatBackground(""), null);
    assert.equal(parseChatBackground(null), null);
  });

  test("set with an invalid value clears instead of storing garbage", () => {
    setChatBackground(CONV, "#0F766E");
    setChatBackground(CONV, "banana");
    assert.equal(getChatBackground(CONV), null);
    assert.equal(storage.getItem(chatBackgroundStorageKey(CONV)), null);
  });

  test("clearing removes the background and the brightness", () => {
    setChatBackground(CONV, "file:chat_backgrounds/123.jpg");
    setChatBrightness(CONV, 80);
    clearChatBackground(CONV);
    assert.equal(getChatBackground(CONV), null);
    assert.equal(getChatBrightness(CONV), null);
    assert.equal(storage.getItem(chatBackgroundStorageKey(CONV)), null);
    assert.equal(
      storage.getItem(chatBackgroundBrightnessStorageKey(CONV)),
      null,
    );
  });

  test("the image file path is one per conversation under chat_backgrounds/", () => {
    assert.equal(
      chatBackgroundRelativePath(CONV),
      "chat_backgrounds/123.jpg",
    );
    assert.equal(CHAT_BACKGROUND_DIR, "chat_backgrounds");
    assert.equal(
      chatBackgroundFileValue("chat_backgrounds/123.jpg"),
      "file:chat_backgrounds/123.jpg",
    );
  });
});

describe("chatBackground brightness", () => {
  beforeEach(() => {
    storage.clear();
    globalThis.window = { localStorage: storage };
  });

  afterEach(() => {
    delete globalThis.window;
  });

  test("the per-theme defaults are dark 50 / light 70", () => {
    assert.equal(DEFAULT_BRIGHTNESS_DARK, 50);
    assert.equal(DEFAULT_BRIGHTNESS_LIGHT, 70);
    assert.equal(defaultBrightness(true), 50);
    assert.equal(defaultBrightness(false), 70);
    assert.equal(BRIGHTNESS_MIN, 0);
    assert.equal(BRIGHTNESS_MAX, 100);
  });

  test("brightness round-trips and clamps to 0–100", () => {
    setChatBrightness(CONV, 80);
    assert.equal(getChatBrightness(CONV), 80);
    setChatBrightness(CONV, 150);
    assert.equal(getChatBrightness(CONV), 100);
    setChatBrightness(CONV, -20);
    assert.equal(getChatBrightness(CONV), 0);
    setChatBrightness(CONV, 42.6);
    assert.equal(getChatBrightness(CONV), 43);
  });

  test("an unparsable stored brightness reads as absent", () => {
    assert.equal(parseBrightness("banana"), null);
    assert.equal(parseBrightness(""), null);
    assert.equal(parseBrightness(null), null);
    storage.setItem(chatBackgroundBrightnessStorageKey(CONV), "banana");
    assert.equal(getChatBrightness(CONV), null);
  });

  test("the effective brightness is the override or the theme default", () => {
    assert.equal(effectiveBrightness(null, true), 50);
    assert.equal(effectiveBrightness(null, false), 70);
    assert.equal(effectiveBrightness(80, true), 80);
    assert.equal(effectiveBrightness(80, false), 80);
  });

  test("picking a new background resets the brightness to the default", () => {
    setChatBackground(CONV, "file:chat_backgrounds/123.jpg");
    setChatBrightness(CONV, 80);
    assert.equal(getChatBrightness(CONV), 80);
    setChatBackground(CONV, "#0F766E");
    assert.equal(getChatBrightness(CONV), null);
  });

  test("dim opacity: 100 = none, 50 = half, 0 = full", () => {
    assert.equal(dimOpacity(100), 0);
    assert.equal(dimOpacity(50), 0.5);
    assert.equal(dimOpacity(0), 1);
    assert.equal(dimOpacity(70), 0.3);
  });
});

describe("chatBackgroundStyle (rendering)", () => {
  test("no background renders as undefined (theme background stands)", () => {
    assert.equal(
      chatBackgroundStyle(null, null, null, false),
      undefined,
    );
    assert.equal(
      chatBackgroundStyle(null, "asset://x", 80, true),
      undefined,
    );
  });

  test("a solid color renders as a flat background, no overlay", () => {
    assert.deepEqual(
      chatBackgroundStyle({ kind: "color", color: "#0F766E" }, null, null, false),
      { backgroundColor: "#0F766E" },
    );
    // Brightness is ignored for a solid color.
    assert.deepEqual(
      chatBackgroundStyle({ kind: "color", color: "#0F766E" }, null, 20, true),
      { backgroundColor: "#0F766E" },
    );
  });

  test("an image renders with the dimming overlay over it", () => {
    const style = chatBackgroundStyle(
      { kind: "image", file: "chat_backgrounds/123.jpg" },
      "asset://localhost/chat_backgrounds/123.jpg",
      null,
      true,
    );
    assert.ok(style !== undefined);
    // Dark default (brightness 50): a black 50% overlay, then the image.
    assert.equal(
      style.backgroundImage,
      'linear-gradient(rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0.5)), url("asset://localhost/chat_backgrounds/123.jpg")',
    );
    assert.equal(style.backgroundSize, "cover");
    assert.equal(style.backgroundPosition, "center");
  });

  test("the light default dims less (white 30% overlay)", () => {
    const style = chatBackgroundStyle(
      { kind: "image", file: "chat_backgrounds/123.jpg" },
      "asset://x",
      null,
      false,
    );
    assert.ok(
      style?.backgroundImage?.startsWith(
        "linear-gradient(rgba(255, 255, 255, 0.3), rgba(255, 255, 255, 0.3))",
      ),
    );
  });

  test("the stored brightness drives the overlay opacity", () => {
    const full = chatBackgroundStyle(
      { kind: "image", file: "chat_backgrounds/123.jpg" },
      "asset://x",
      100,
      true,
    );
    assert.ok(
      full?.backgroundImage?.startsWith(
        "linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0))",
      ),
    );
    const dim = chatBackgroundStyle(
      { kind: "image", file: "chat_backgrounds/123.jpg" },
      "asset://x",
      20,
      true,
    );
    assert.ok(
      dim?.backgroundImage?.startsWith(
        "linear-gradient(rgba(0, 0, 0, 0.8), rgba(0, 0, 0, 0.8))",
      ),
    );
  });

  test("an image with no resolved URL renders as undefined", () => {
    assert.equal(
      chatBackgroundStyle(
        { kind: "image", file: "chat_backgrounds/123.jpg" },
        null,
        null,
        true,
      ),
      undefined,
    );
  });
});
