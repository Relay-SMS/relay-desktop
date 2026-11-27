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
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectWarmPreviewImageUrls,
  fetchLinkPreview,
  findUrlSpans,
  firstPreviewUrl,
  getCachedLinkPreview,
  getCachedPreviewImageUrl,
  parseOpenGraph,
  resolvePreviewImageUrl,
  warmPreviewImage,
} from "../src/lib/linkPreview.ts";
import { storePreviewImage } from "../src/lib/linkPreviewImageCache.ts";
import { setFsRoot } from "./stubs/root.mjs";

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

describe("findUrlSpans", () => {
  test("returns every URL span with its normalized target", () => {
    const spans = findUrlSpans(
      "see example.com and https://relay.example/x.",
    );
    assert.deepEqual(spans, [
      { start: 4, end: 15, url: "https://example.com" },
      { start: 20, end: 43, url: "https://relay.example/x" },
    ]);
  });

  test("skips a domain inside an email address", () => {
    assert.deepEqual(findUrlSpans("mail bob@example.com"), []);
  });

  test("an exotic scheme yields only its bare domain, then keeps looking", () => {
    // The "ftp://" prefix itself never becomes a span — the
    // bare-domain branch matches from the domain on (pre-existing
    // firstPreviewUrl behavior, unchanged by the refactor).
    const spans = findUrlSpans("ftp://files.example/x then example.com");
    assert.deepEqual(spans, [
      { start: 6, end: 21, url: "https://files.example/x" },
      { start: 27, end: 38, url: "https://example.com" },
    ]);
  });

  test("returns null past the input cap", () => {
    assert.equal(findUrlSpans(`x`.repeat(2001)), null);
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

describe("preview image disk cache (wiring)", () => {
  // The disk cache is the `tauri-fs` stub rooted at a fresh temp dir
  // per test; `warmPreviewImage` uses `window.setTimeout`, so a
  // minimal window is shimmed (the audio/call-device tests do the
  // same) and removed afterwards — the metadata-cache tests above
  // rely on `window` being undefined to fail fast.
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "relay-preview-wiring-"));
    setFsRoot(root);
    globalThis.window = {
      setTimeout,
      clearTimeout,
    } as unknown as Window & typeof globalThis;
  });

  afterEach(async () => {
    delete (globalThis as { window?: unknown }).window;
    await rm(root, { recursive: true, force: true });
  });

  /** A minimal valid PNG header, so the bytes look like an image. */
  function pngBytes(size = 64): Uint8Array {
    const bytes = new Uint8Array(size);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    return bytes;
  }

  test("resolve returns the disk blob URL on a disk hit", async () => {
    const url = "https://disk-hit.invalid/og.png";
    await storePreviewImage(url, pngBytes());
    const resolved = await resolvePreviewImageUrl(url);
    assert.ok(resolved.startsWith("blob:"));
    // The hit also populates the session cache (the card's fast path).
    assert.equal(getCachedPreviewImageUrl(url), resolved);
  });

  test("a second resolve is a session hit (same blob URL)", async () => {
    const url = "https://disk-hit-again.invalid/og.png";
    await storePreviewImage(url, pngBytes());
    const first = await resolvePreviewImageUrl(url);
    const second = await resolvePreviewImageUrl(url);
    assert.equal(second, first);
  });

  test("resolve returns the remote URL on a disk miss", async () => {
    const url = "https://disk-miss.invalid/og.png";
    const resolved = await resolvePreviewImageUrl(url);
    assert.equal(resolved, url);
    // The network leg fails in node (no Tauri IPC) and caches
    // nothing — the session cache stays empty.
    assert.equal(getCachedPreviewImageUrl(url), undefined);
  });

  test("warmPreviewImage populates the session cache from disk", async () => {
    const url = "https://warm-from-disk.invalid/og.png";
    await storePreviewImage(url, pngBytes());
    warmPreviewImage(url);
    // The warm is fire-and-forget; poll for the blob (fast — local).
    const deadline = Date.now() + 1000;
    while (
      getCachedPreviewImageUrl(url) === undefined &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cached = getCachedPreviewImageUrl(url);
    assert.ok(cached?.startsWith("blob:"));
  });

  test("resolve returns a non-http URL unchanged", async () => {
    const url = "data:image/png;base64,iVBORw0KGgo=";
    assert.equal(await resolvePreviewImageUrl(url), url);
  });
});

describe("parseOpenGraph entity decoding", () => {
  const PAGE = "https://concise.design/work";

  test("a named entity in the title decodes (the Concise &middot; case)", () => {
    const preview = parseOpenGraph(
      `<html><head><meta property="og:title" content="Projects &middot; Concise Design"></head></html>`,
      PAGE,
    );
    assert.equal(preview?.title, "Projects · Concise Design");
  });

  test("&amp; decodes to &", () => {
    const preview = parseOpenGraph(
      `<html><head><meta property="og:title" content="Fish &amp; Chips"></head></html>`,
      PAGE,
    );
    assert.equal(preview?.title, "Fish & Chips");
  });

  test("a numeric reference decodes (&#8212; → —)", () => {
    const preview = parseOpenGraph(
      `<html><head><meta property="og:title" content="One &#8212; Two"></head></html>`,
      PAGE,
    );
    assert.equal(preview?.title, "One — Two");
  });

  test("a hex numeric reference decodes (&#x2014; → —)", () => {
    const preview = parseOpenGraph(
      `<html><head><meta property="og:title" content="One &#x2014; Two"></head></html>`,
      PAGE,
    );
    assert.equal(preview?.title, "One — Two");
  });

  test("description and site name decode too", () => {
    const preview = parseOpenGraph(
      `<html><head><meta property="og:description" content="Calm &mdash; accessible apps."><meta property="og:site_name" content="Tom &amp; Jerry"></head></html>`,
      PAGE,
    );
    assert.equal(preview?.description, "Calm — accessible apps.");
    assert.equal(preview?.siteName, "Tom & Jerry");
  });

  test("&amp;middot; decodes ONCE to the literal &middot;", () => {
    const preview = parseOpenGraph(
      `<html><head><meta property="og:title" content="A &amp;middot; B"></head></html>`,
      PAGE,
    );
    assert.equal(preview?.title, "A &middot; B");
  });

  test("an unknown entity stays as-is", () => {
    const preview = parseOpenGraph(
      `<html><head><meta property="og:title" content="A &nosuchentity; B"></head></html>`,
      PAGE,
    );
    assert.equal(preview?.title, "A &nosuchentity; B");
  });

  test("quotes and dashes decode in the title", () => {
    const preview = parseOpenGraph(
      `<html><head><meta property="og:title" content="&ldquo;Hi&rdquo; &ndash; there"></head></html>`,
      PAGE,
    );
    assert.equal(preview?.title, "“Hi” – there");
  });
});

describe("collectWarmPreviewImageUrls (round 60, item t)", () => {
  test("returns [] for bodies with no URL", () => {
    assert.deepEqual(
      collectWarmPreviewImageUrls(["hello", ""], () => "https://x.invalid/i.png"),
      [],
    );
  });

  test("returns [] when the resolver has no image for the URL", () => {
    assert.deepEqual(
      collectWarmPreviewImageUrls(
        ["see https://example.com/page"],
        () => undefined,
      ),
      [],
    );
  });

  test("returns the resolver's image URL for each previewed body", () => {
    assert.deepEqual(
      collectWarmPreviewImageUrls(
        [
          "see https://a.example/page",
          "no link here",
          "and https://b.example/other",
        ],
        (pageUrl) =>
          pageUrl === "https://a.example/page"
            ? "https://a.example/og.png"
            : pageUrl === "https://b.example/other"
              ? "https://b.example/og.png"
              : undefined,
      ),
      ["https://a.example/og.png", "https://b.example/og.png"],
    );
  });

  test("a repeated image URL is returned once", () => {
    assert.deepEqual(
      collectWarmPreviewImageUrls(
        [
          "first https://a.example/one",
          "again https://a.example/one",
          "same image https://b.example/two",
        ],
        (pageUrl) =>
          pageUrl === "https://a.example/one"
            ? "https://shared.invalid/og.png"
            : "https://shared.invalid/og.png",
      ),
      ["https://shared.invalid/og.png"],
    );
  });
});
