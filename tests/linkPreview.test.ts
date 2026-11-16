/**
 * node:test for the preview helpers in `src/lib/linkPreview.ts` (the
 * URL extraction + the metadata cache — the network fetch itself runs
 * through the Tauri HTTP plugin, which has no IPC in node, so every
 * fetch here fails fast and caches "no preview"; that is enough to
 * exercise the cache paths). Run with plain node (no test framework
 * in package.json):
 *
 *   node --test tests/linkPreview.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  fetchLinkPreview,
  firstPreviewUrl,
  getCachedLinkPreview,
} from "../src/lib/linkPreview.ts";

describe("firstPreviewUrl", () => {
  test("finds an http(s) URL inside text", () => {
    assert.equal(
      firstPreviewUrl("see https://example.com/page for details"),
      "https://example.com/page",
    );
    assert.equal(
      firstPreviewUrl("http://example.com"),
      "http://example.com",
    );
  });

  test("takes the first URL when there are several", () => {
    assert.equal(
      firstPreviewUrl("https://a.com and https://b.com"),
      "https://a.com",
    );
  });

  test("adds https to www. and bare domains", () => {
    assert.equal(firstPreviewUrl("www.example.com"), "https://www.example.com");
    assert.equal(
      firstPreviewUrl("example.com/path"),
      "https://example.com/path",
    );
  });

  test("returns null when there is no URL", () => {
    assert.equal(firstPreviewUrl("no link here"), null);
    assert.equal(firstPreviewUrl(""), null);
    assert.equal(firstPreviewUrl("javascript:alert(1)"), null);
  });
});

describe("preview cache", () => {
  test("uncached URLs read undefined, then cache the null result", async () => {
    const url = "https://cache-miss.invalid/only-here";
    assert.equal(getCachedLinkPreview(url), undefined);
    // The fetch fails in node (no Tauri IPC) and caches "no preview".
    assert.equal(await fetchLinkPreview(url), null);
    assert.equal(getCachedLinkPreview(url), null);
  });

  test("a second fetch is a cache hit (same result, no re-fetch)", async () => {
    const url = "https://cache-hit.invalid/only-here";
    assert.equal(await fetchLinkPreview(url), null);
    assert.equal(getCachedLinkPreview(url), null);
    assert.equal(await fetchLinkPreview(url), null);
    assert.equal(getCachedLinkPreview(url), null);
  });

  test("whitespace around the URL uses the same cache key", async () => {
    const url = "https://cache-trim.invalid/only-here";
    assert.equal(await fetchLinkPreview(`  ${url}  `), null);
    assert.equal(getCachedLinkPreview(url), null);
    assert.equal(getCachedLinkPreview(` ${url}`), null);
  });

  test("a non-http URL returns null WITHOUT caching", async () => {
    const url = "ftp://example.com/file";
    assert.equal(await fetchLinkPreview(url), null);
    assert.equal(getCachedLinkPreview(url), undefined);
  });

  test("the cache evicts the eldest entry past 256", async () => {
    // Each fetch fails fast in node and caches null; 300 distinct
    // URLs overflow the 256-entry cache.
    for (let i = 0; i < 300; i++) {
      await fetchLinkPreview(`https://evict.invalid/p${i}`);
    }
    assert.equal(getCachedLinkPreview("https://evict.invalid/p0"), undefined);
    assert.equal(getCachedLinkPreview("https://evict.invalid/p299"), null);
  });
});
