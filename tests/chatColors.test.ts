/**
 * node:test for the per-chat accent store in
 * `src/lib/chatColors.ts` (pure logic — the popup UI and the
 * ThreadView wrapper wiring live elsewhere and are device-verified).
 * Run with plain node (no test framework in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/chatColors.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_COLOR_KEY_PREFIX,
  chatColorStorageKey,
  clearChatColor,
  getChatColor,
  setChatColor,
} from "../src/lib/chatColors.ts";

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

describe("chatColors store", () => {
  beforeEach(() => {
    storage.clear();
    globalThis.window = { localStorage: storage };
  });

  afterEach(() => {
    delete globalThis.window;
  });

  test("keys are one per conversation under the relay.chatColor. prefix", () => {
    assert.equal(chatColorStorageKey("conv-1"), "relay.chatColor.conv-1");
    assert.equal(CHAT_COLOR_KEY_PREFIX, "relay.chatColor.");
    assert.notEqual(chatColorStorageKey("a"), chatColorStorageKey("b"));
  });

  test("get returns null when nothing is stored", () => {
    assert.equal(getChatColor("conv-1"), null);
  });

  test("set then get round-trips the color", () => {
    setChatColor("conv-1", "#0F766E");
    assert.equal(getChatColor("conv-1"), "#0F766E");
  });

  test("set normalizes lowercase to uppercase #RRGGBB", () => {
    setChatColor("conv-1", "#0f766e");
    assert.equal(getChatColor("conv-1"), "#0F766E");
    assert.equal(
      storage.getItem(chatColorStorageKey("conv-1")),
      "#0F766E",
    );
  });

  test("set expands #RGB by doubling each digit", () => {
    setChatColor("conv-1", "#18f");
    assert.equal(getChatColor("conv-1"), "#1188FF");
  });

  test("colors are keyed by conversation id — no cross-talk", () => {
    setChatColor("conv-1", "#0F766E");
    setChatColor("conv-2", "#DC2626");
    assert.equal(getChatColor("conv-1"), "#0F766E");
    assert.equal(getChatColor("conv-2"), "#DC2626");
    assert.equal(getChatColor("conv-3"), null);
  });

  test("clear removes the override", () => {
    setChatColor("conv-1", "#0F766E");
    clearChatColor("conv-1");
    assert.equal(getChatColor("conv-1"), null);
    assert.equal(storage.getItem(chatColorStorageKey("conv-1")), null);
  });

  test("set(null) clears the override, like clear", () => {
    setChatColor("conv-1", "#0F766E");
    setChatColor("conv-1", null);
    assert.equal(getChatColor("conv-1"), null);
    assert.equal(storage.getItem(chatColorStorageKey("conv-1")), null);
  });

  test("clearing one conversation leaves the others alone", () => {
    setChatColor("conv-1", "#0F766E");
    setChatColor("conv-2", "#DC2626");
    clearChatColor("conv-1");
    assert.equal(getChatColor("conv-1"), null);
    assert.equal(getChatColor("conv-2"), "#DC2626");
  });

  test("an invalid stored value falls back to null (app accent)", () => {
    storage.setItem(chatColorStorageKey("conv-1"), "not a color");
    assert.equal(getChatColor("conv-1"), null);
    storage.setItem(chatColorStorageKey("conv-1"), "#12");
    assert.equal(getChatColor("conv-1"), null);
    storage.setItem(chatColorStorageKey("conv-1"), "1E4FD8");
    assert.equal(getChatColor("conv-1"), null);
  });

  test("set with an invalid color clears instead of storing garbage", () => {
    setChatColor("conv-1", "#0F766E");
    setChatColor("conv-1", "banana");
    assert.equal(getChatColor("conv-1"), null);
    assert.equal(storage.getItem(chatColorStorageKey("conv-1")), null);
  });

  test("overwriting a color replaces it", () => {
    setChatColor("conv-1", "#0F766E");
    setChatColor("conv-1", "#7C3AED");
    assert.equal(getChatColor("conv-1"), "#7C3AED");
  });
});

describe("chatColors store — gradients (round 71)", () => {
  beforeEach(() => {
    storage.clear();
    globalThis.window = { localStorage: storage };
  });

  afterEach(() => {
    delete globalThis.window;
  });

  test("set then get round-trips a gradient value", () => {
    setChatColor("conv-1", "gradient:olive");
    assert.equal(getChatColor("conv-1"), "gradient:olive");
    assert.equal(storage.getItem(chatColorStorageKey("conv-1")), "gradient:olive");
  });

  test("an unknown gradient id clears instead of storing garbage", () => {
    setChatColor("conv-1", "#0F766E");
    setChatColor("conv-1", "gradient:nope");
    assert.equal(getChatColor("conv-1"), null);
    assert.equal(storage.getItem(chatColorStorageKey("conv-1")), null);
  });

  test("a solid still round-trips after a gradient", () => {
    setChatColor("conv-1", "gradient:blue");
    setChatColor("conv-1", "#BE123C");
    assert.equal(getChatColor("conv-1"), "#BE123C");
  });

  test("clearing removes a gradient override", () => {
    setChatColor("conv-1", "gradient:teal");
    clearChatColor("conv-1");
    assert.equal(getChatColor("conv-1"), null);
  });
});
