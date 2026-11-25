/**
 * node:test for the map-preview helpers in `src/lib/mapPreview.ts`
 * (round 53): the URL builders, the cache-key normalization, and
 * the fail-soft geocode (the network fetch itself runs through the
 * Tauri HTTP plugin, which has no IPC in node, so every geocode
 * here fails fast and returns null — the same shape as the link
 * preview tests — which is enough to exercise the cache paths:
 * a failure must NOT stick in the cache, so a retry re-fetches).
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/mapPreview.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  clearGeocodeCache,
  geocodeAddress,
  geocodeCacheSize,
  getCachedGeocode,
  nominatimSearchUrl,
  normalizeAddressForCache,
  staticMapUrl,
} from "../src/lib/mapPreview.ts";

describe("normalizeAddressForCache", () => {
  test("lowercases, collapses whitespace, trims punctuation", () => {
    assert.equal(
      normalizeAddressForCache("  123  MAIN St, "),
      "123 main st",
    );
    assert.equal(
      normalizeAddressForCache("123 Main St, Springfield, IL 62701"),
      "123 main st, springfield, il 62701",
    );
  });
});

describe("nominatimSearchUrl", () => {
  test("builds the JSON search URL for the address", () => {
    assert.equal(
      nominatimSearchUrl("123 Main St, Springfield, IL"),
      "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=123%20Main%20St%2C%20Springfield%2C%20IL",
    );
  });
});

describe("staticMapUrl", () => {
  test("builds the staticmap URL with a pushpin on the spot", () => {
    assert.equal(
      staticMapUrl(40.1, -75.2),
      "https://staticmap.openstreetmap.de/staticmap.php?center=40.1,-75.2&zoom=15&size=600x300&markers=40.1,-75.2,red-pushpin",
    );
    assert.equal(
      staticMapUrl(40.1, -75.2, 1200, 600),
      "https://staticmap.openstreetmap.de/staticmap.php?center=40.1,-75.2&zoom=15&size=1200x600&markers=40.1,-75.2,red-pushpin",
    );
  });
});

describe("geocodeAddress", () => {
  test("a blank address resolves null without fetching", async () => {
    assert.equal(await geocodeAddress("   "), null);
    assert.equal(await geocodeAddress(""), null);
  });

  test("a failed geocode is fail-soft and never cached", async () => {
    clearGeocodeCache();
    // No IPC in node — the fetch fails fast, like the link preview
    // tests' fetches. The card's retry must re-fetch, so the
    // failure must not land in the cache.
    assert.equal(await geocodeAddress("123 Main St"), null);
    assert.equal(getCachedGeocode("123 Main St"), undefined);
    assert.equal(geocodeCacheSize(), 0);
    // A second call re-fetches (still null here) instead of
    // returning a cached failure.
    assert.equal(await geocodeAddress("123 Main St"), null);
    assert.equal(geocodeCacheSize(), 0);
  });
});
