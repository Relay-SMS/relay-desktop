/**
 * node:test for the round-71, item-20 voice settings in
 * `src/lib/voiceSettings.ts`: the compatibility switch (AMR-NB
 * instead of the AMR-WB default) and the length-limit toggle,
 * both desktop-local (localStorage, never synced — the phone has
 * its own matching toggles). Both default off. Run with plain
 * node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/voiceSettings.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  VOICE_COMPAT_MODE_STORAGE_KEY,
  VOICE_LIMIT_LENGTH_STORAGE_KEY,
  loadVoiceCompatMode,
  loadVoiceLimitLength,
  saveVoiceCompatMode,
  saveVoiceLimitLength,
} = await import("../src/lib/voiceSettings.ts");
const { voiceCodec } = await import("../src/lib/voiceCapture.ts");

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

describe("voice settings (round 71, item 20)", () => {
  beforeEach(() => {
    storage.clear();
    globalThis.window = { localStorage: storage };
  });

  afterEach(() => {
    delete globalThis.window;
  });

  test("both default off — wideband, no length limit", () => {
    assert.equal(loadVoiceCompatMode(), false);
    assert.equal(loadVoiceLimitLength(), false);
    assert.equal(voiceCodec(), "wb");
  });

  test("the compatibility switch persists and flips the codec", () => {
    saveVoiceCompatMode(true);
    assert.equal(loadVoiceCompatMode(), true);
    assert.equal(voiceCodec(), "nb");
    saveVoiceCompatMode(false);
    assert.equal(loadVoiceCompatMode(), false);
    assert.equal(voiceCodec(), "wb");
  });

  test("the length-limit toggle persists independently", () => {
    saveVoiceLimitLength(true);
    assert.equal(loadVoiceLimitLength(), true);
    // The codec is untouched by the limit toggle.
    assert.equal(loadVoiceCompatMode(), false);
    saveVoiceLimitLength(false);
    assert.equal(loadVoiceLimitLength(), false);
  });

  test("a non-boolean stored value is off, not a crash", () => {
    storage.setItem(VOICE_COMPAT_MODE_STORAGE_KEY, "\"yes\"");
    storage.setItem(VOICE_LIMIT_LENGTH_STORAGE_KEY, "1");
    assert.equal(loadVoiceCompatMode(), false);
    assert.equal(loadVoiceLimitLength(), false);
  });

  test("the two settings use distinct keys", () => {
    assert.notEqual(
      VOICE_COMPAT_MODE_STORAGE_KEY,
      VOICE_LIMIT_LENGTH_STORAGE_KEY,
    );
  });
});
