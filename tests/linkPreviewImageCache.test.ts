/**
 * node:test for the on-disk preview-image cache in
 * `src/lib/linkPreviewImageCache.ts` (the mobile cache's mirror):
 * key derivation, hit/miss, the per-image cap, prune behavior, and
 * fail-soft on fs errors. The fs layer is the `tauri-fs` stub
 * (real node fs rooted at a fresh temp dir per test), so the store
 * path (temp file + rename) and the prune path (readDir + stat)
 * are exercised for real. Run with plain node (no test framework
 * in package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/linkPreviewImageCache.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile as nodeWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LINK_PREVIEW_IMAGE_CACHE_DIR,
  MAX_PREVIEW_IMAGE_BYTES,
  previewImageCacheKey,
  prunePreviewImageCache,
  readPreviewImage,
  storePreviewImage,
} from "../src/lib/linkPreviewImageCache.ts";
import { exists as stubExists, readDir as stubReadDir } from "./stubs/tauri-fs.mjs";
import { setFsRoot } from "./stubs/root.mjs";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "relay-preview-cache-"));
  setFsRoot(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A minimal valid PNG header, so the bytes look like an image. */
function pngBytes(size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return bytes;
}

/** Writes a file straight into the cache dir with a chosen mtime. */
async function writeCacheFile(
  name: string,
  bytes: Uint8Array,
  mtimeMs: number,
): Promise<void> {
  const dir = join(root, LINK_PREVIEW_IMAGE_CACHE_DIR);
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await nodeWriteFile(path, bytes);
  await utimes(path, new Date(mtimeMs), new Date(mtimeMs));
}

describe("previewImageCacheKey", () => {
  test("is 64 lowercase hex chars", async () => {
    const key = await previewImageCacheKey("https://example.com/og.png");
    assert.match(key ?? "", /^[0-9a-f]{64}$/);
  });

  test("is deterministic, and distinct per URL", async () => {
    const a = await previewImageCacheKey("https://example.com/a.png");
    const a2 = await previewImageCacheKey("https://example.com/a.png");
    const b = await previewImageCacheKey("https://example.com/b.png");
    assert.equal(a, a2);
    assert.notEqual(a, b);
  });

  test("trims whitespace around the URL", async () => {
    const plain = await previewImageCacheKey("https://example.com/og.png");
    const padded = await previewImageCacheKey("  https://example.com/og.png  ");
    assert.equal(padded, plain);
  });
});

describe("readPreviewImage / storePreviewImage", () => {
  test("a stored image reads back byte-identical", async () => {
    const url = "https://roundtrip.invalid/og.png";
    const bytes = pngBytes(128);
    await storePreviewImage(url, bytes);
    const read = await readPreviewImage(url);
    assert.ok(read !== null);
    assert.deepEqual([...read], [...bytes]);
  });

  test("a missing image reads null", async () => {
    assert.equal(await readPreviewImage("https://miss.invalid/og.png"), null);
  });

  test("an empty store stores nothing, and an empty file reads null", async () => {
    const url = "https://empty.invalid/og.png";
    await storePreviewImage(url, new Uint8Array(0));
    assert.equal(await readPreviewImage(url), null);
    // A zero-length file left by a crashed write reads as a miss too.
    const key = await previewImageCacheKey(url);
    await writeCacheFile(key as string, new Uint8Array(0), Date.now());
    assert.equal(await readPreviewImage(url), null);
  });

  test("a store leaves no temp file behind", async () => {
    const url = "https://notmp.invalid/og.png";
    await storePreviewImage(url, pngBytes());
    const key = await previewImageCacheKey(url);
    const names = (await stubReadDir(LINK_PREVIEW_IMAGE_CACHE_DIR)).map(
      (entry: { name: string }) => entry.name,
    );
    assert.deepEqual(names, [key]);
  });

  test("an image over the 8 MB cap is not stored", async () => {
    const url = "https://oversized.invalid/og.png";
    await storePreviewImage(url, new Uint8Array(MAX_PREVIEW_IMAGE_BYTES + 1));
    assert.equal(await readPreviewImage(url), null);
    assert.equal(await stubExists(LINK_PREVIEW_IMAGE_CACHE_DIR), false);
  });

  test("an image exactly at the 8 MB cap is stored", async () => {
    const url = "https://atsize.invalid/og.png";
    await storePreviewImage(url, new Uint8Array(MAX_PREVIEW_IMAGE_BYTES));
    const read = await readPreviewImage(url);
    assert.ok(read !== null);
    assert.equal(read.length, MAX_PREVIEW_IMAGE_BYTES);
  });
});

describe("prunePreviewImageCache", () => {
  test("evicts the oldest files past the file cap", async () => {
    const base = Date.now();
    for (let i = 0; i < 5; i++) {
      await writeCacheFile(`f${i}`, pngBytes(16), base + i * 1000);
    }
    await prunePreviewImageCache({ maxFiles: 3 });
    const names = (await stubReadDir(LINK_PREVIEW_IMAGE_CACHE_DIR))
      .map((entry: { name: string }) => entry.name)
      .sort();
    assert.deepEqual(names, ["f2", "f3", "f4"]);
  });

  test("evicts the oldest files past the byte cap", async () => {
    const base = Date.now();
    for (let i = 0; i < 3; i++) {
      await writeCacheFile(`g${i}`, pngBytes(100), base + i * 1000);
    }
    await prunePreviewImageCache({ maxBytes: 250 });
    const names = (await stubReadDir(LINK_PREVIEW_IMAGE_CACHE_DIR))
      .map((entry: { name: string }) => entry.name)
      .sort();
    assert.deepEqual(names, ["g1", "g2"]);
  });

  test("ignores temp files (neither counted nor evicted)", async () => {
    const base = Date.now();
    await writeCacheFile("h0", pngBytes(16), base);
    await writeCacheFile("h1", pngBytes(16), base + 1000);
    await writeCacheFile("h2.tmp", pngBytes(16), base + 2000);
    await prunePreviewImageCache({ maxFiles: 1 });
    const names = (await stubReadDir(LINK_PREVIEW_IMAGE_CACHE_DIR))
      .map((entry: { name: string }) => entry.name)
      .sort();
    assert.deepEqual(names, ["h1", "h2.tmp"]);
  });

  test("a missing directory prunes to nothing without throwing", async () => {
    await prunePreviewImageCache();
  });

  test("a store prunes: the 101st file evicts the oldest", async () => {
    // The store path prunes with the real caps, so 101 small files
    // leave 100 — the oldest-written one is gone.
    const urls = Array.from(
      { length: 101 },
      (_, i) => `https://prune-on-store.invalid/${i}.png`,
    );
    for (const url of urls) {
      await storePreviewImage(url, pngBytes(16));
    }
    const names = await stubReadDir(LINK_PREVIEW_IMAGE_CACHE_DIR);
    assert.equal(names.length, 100);
    assert.equal(await readPreviewImage(urls[0]), null);
    assert.notEqual(await readPreviewImage(urls[100]), null);
  });
});

describe("fail-soft", () => {
  test("read, store and prune never throw when the fs root is unset", async () => {
    setFsRoot("");
    assert.equal(await readPreviewImage("https://any.invalid/og.png"), null);
    await storePreviewImage("https://any.invalid/og.png", pngBytes());
    await prunePreviewImageCache();
  });
});
