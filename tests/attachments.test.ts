/**
 * node:test for the attachment downloader in `src/lib/attachments.ts`
 * — the 0-byte-transfer fix: a verified empty transfer is
 * confirmed-empty (`onEmpty`, never cached, never retried — the UI
 * shows the empty state, not a retry), the received byte count is
 * cross-checked against the metadata size when known, and a 0-byte
 * cached file is stale, never cached.
 *
 * attachments.ts imports Tauri modules, so this test runs behind a
 * resolve hook that stubs them (real fs, rooted at a temp dir per
 * test) and resolves extensionless relative imports to `.ts`:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/attachments.test.ts
 */
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentDownloader,
  base64urlEncode,
  blobDisplayUrlFor,
  cachedDisplayUrl,
  cacheRelativePath,
  displayUrlFor,
} from "../src/lib/attachments.ts";
import type { SyncAttachment } from "../src/lib/types.ts";
import { setFsRoot } from "./stubs/root.mjs";
import { localPathWrites, resetLocalPathWrites } from "./stubs/db.mjs";

// The downloader's stall timer uses `window.setTimeout` — in node the
// global object stands in (it has setTimeout/clearTimeout).
(globalThis as unknown as { window: unknown }).window = globalThis;

const HUB = "hub1";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const EMPTY_SHA256 = sha256Hex(new Uint8Array(0));

function makeAttachment(
  id: string,
  sizeBytes: number,
  localPath: string | null,
  mimeType = "video/3gpp",
): SyncAttachment {
  return {
    id,
    messageId: "m1",
    mimeType,
    fileName: `${id}.3gp`,
    sizeBytes,
    width: null,
    height: null,
    durationMs: null,
    localPath,
  };
}

interface Events {
  ready: Array<{
    attachmentId: string;
    messageId: string;
    localPath: string | null;
  }>;
  failed: Array<{ attachmentId: string; messageId: string }>;
  empty: Array<{ attachmentId: string; messageId: string }>;
}

function makeDownloader() {
  const events: Events = { ready: [], failed: [], empty: [] };
  const requests: Array<{ attachmentId: string; messageId: string }> = [];
  const downloader = new AttachmentDownloader(
    {
      onReady: (attachmentId, messageId, localPath) => {
        events.ready.push({ attachmentId, messageId, localPath });
      },
      onProgress: () => {},
      onFailed: (attachmentId, messageId) => {
        events.failed.push({ attachmentId, messageId });
      },
      onEmpty: (attachmentId, messageId) => {
        events.empty.push({ attachmentId, messageId });
      },
    },
    async (attachmentId, messageId) => {
      requests.push({ attachmentId, messageId });
    },
  );
  return { downloader, events, requests };
}

/** A fresh app-data root for one test (removed afterwards). */
async function freshRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "relay-attachments-"));
  setFsRoot(root);
  resetLocalPathWrites();
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeCacheFile(
  root: string,
  relativePath: string,
  bytes: Uint8Array,
): Promise<void> {
  const dir = relativePath.slice(0, relativePath.lastIndexOf("/"));
  await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, relativePath), bytes);
}

/** Feed one final chunk (a verified empty transfer needs just one). */
async function feedFinalOnce(
  downloader: AttachmentDownloader,
  attachmentId: string,
  bytes: Uint8Array,
  finalSize: number,
): Promise<void> {
  const chunk = base64urlEncode(bytes);
  const digest = sha256Hex(bytes);
  await downloader.handleChunk(attachmentId, 0, chunk, true, digest, finalSize);
}

/**
 * Feed one final chunk, twice: the first bad transfer earns the one
 * automatic retry, the second fails for good.
 */
async function feedFinalTwice(
  downloader: AttachmentDownloader,
  attachmentId: string,
  bytes: Uint8Array,
  finalSize: number,
): Promise<void> {
  await feedFinalOnce(downloader, attachmentId, bytes, finalSize);
  await feedFinalOnce(downloader, attachmentId, bytes, finalSize);
}

describe("empty transfers are confirmed-empty, never cached, never retried", () => {
  test("an empty transfer with unknown metadata size reports onEmpty, no file", async (t) => {
    const root = await freshRoot(t);
    const { downloader, events, requests } = makeDownloader();
    try {
      await downloader.request(HUB, makeAttachment("42", 0, null));
      assert.equal(requests.length, 1);
      await feedFinalOnce(downloader, "42", new Uint8Array(0), 0);
      // No automatic retry: an empty file won't grow.
      assert.equal(requests.length, 1);
      assert.deepEqual(events.empty, [
        { attachmentId: "42", messageId: "m1" },
      ]);
      assert.equal(events.failed.length, 0);
      assert.equal(events.ready.length, 0);
      assert.equal(localPathWrites.length, 0);
      assert.equal(
        await exists(join(root, cacheRelativePath(HUB, "42", "video/3gpp"))),
        false,
      );
    } finally {
      downloader.reset();
    }
  });

  test("an empty transfer with a known metadata size reports onEmpty too", async (t) => {
    await freshRoot(t);
    const { downloader, events } = makeDownloader();
    try {
      await downloader.request(HUB, makeAttachment("43", 100, null));
      await feedFinalOnce(downloader, "43", new Uint8Array(0), 0);
      assert.equal(events.empty.length, 1);
      assert.equal(events.failed.length, 0);
      assert.equal(events.ready.length, 0);
    } finally {
      downloader.reset();
    }
  });

  test("an empty avatar transfer reports onEmpty, no avatar file", async (t) => {
    const root = await freshRoot(t);
    const { downloader, events } = makeDownloader();
    try {
      await downloader.requestAvatar(HUB, "+15551234567", null);
      await feedFinalOnce(
        downloader,
        "avatar:+15551234567",
        new Uint8Array(0),
        0,
      );
      assert.equal(events.empty.length, 1);
      assert.equal(events.failed.length, 0);
      assert.equal(events.ready.length, 0);
      assert.equal(await exists(join(root, "avatars", HUB)), false);
    } finally {
      downloader.reset();
    }
  });

  test("after onEmpty, auto-requests stop but a manual retry re-checks", async (t) => {
    await freshRoot(t);
    const { downloader, events, requests } = makeDownloader();
    try {
      await downloader.request(HUB, makeAttachment("44", 0, null));
      await feedFinalOnce(downloader, "44", new Uint8Array(0), 0);
      assert.equal(events.empty.length, 1);
      // The render loop re-requests on every pass while the file is
      // uncached — the empty id must not re-download in a loop.
      await downloader.request(HUB, makeAttachment("44", 0, null));
      assert.equal(requests.length, 1);
      // A manual retry re-checks (the file may have grown since).
      downloader.retry("44");
      assert.equal(requests.length, 2);
    } finally {
      downloader.reset();
    }
  });
});

describe("the metadata size is cross-checked", () => {
  test("a short transfer fails even when its own size + digest agree", async (t) => {
    await freshRoot(t);
    const { downloader, events } = makeDownloader();
    try {
      // 50 of the 100 metadata bytes, with a final chunk that is
      // self-consistent (size 50 + the digest of those 50 bytes) —
      // wire verification alone would accept this.
      const bytes = new TextEncoder().encode("x".repeat(50));
      await downloader.request(HUB, makeAttachment("44", 100, null));
      await feedFinalTwice(downloader, "44", bytes, 50);
      assert.equal(events.failed.length, 1);
      assert.equal(events.ready.length, 0);
    } finally {
      downloader.reset();
    }
  });

  test("exact bytes with a known metadata size are cached", async (t) => {
    const root = await freshRoot(t);
    const { downloader, events } = makeDownloader();
    try {
      const bytes = new TextEncoder().encode("test");
      await downloader.request(HUB, makeAttachment("45", 4, null));
      await feedFinalTwice(downloader, "45", bytes, 4);
      // The second feed is a no-op: the download already finished.
      assert.equal(events.failed.length, 0);
      assert.equal(events.ready.length, 1);
      const relativePath = cacheRelativePath(HUB, "45", "video/3gpp");
      assert.equal(events.ready[0].localPath, relativePath);
      assert.deepEqual(
        await readFile(join(root, relativePath)),
        Buffer.from(bytes),
      );
      assert.deepEqual(localPathWrites, [
        { attachmentId: "45", localPath: relativePath },
      ]);
    } finally {
      downloader.reset();
    }
  });

  test("real bytes with an unknown metadata size are cached", async (t) => {
    const root = await freshRoot(t);
    const { downloader, events } = makeDownloader();
    try {
      const bytes = new TextEncoder().encode("test");
      await downloader.request(HUB, makeAttachment("46", 0, null));
      await downloader.handleChunk(
        "46",
        0,
        base64urlEncode(bytes),
        true,
        sha256Hex(bytes),
        4,
      );
      assert.equal(events.failed.length, 0);
      assert.equal(events.ready.length, 1);
      const relativePath = cacheRelativePath(HUB, "46", "video/3gpp");
      assert.equal(events.ready[0].localPath, relativePath);
      assert.deepEqual(
        await readFile(join(root, relativePath)),
        Buffer.from(bytes),
      );
    } finally {
      downloader.reset();
    }
  });
});

describe("the cache check treats 0-byte files as stale", () => {
  test("a 0-byte cached file is cleared, deleted, and re-downloaded", async (t) => {
    const root = await freshRoot(t);
    const { downloader, events, requests } = makeDownloader();
    try {
      const relativePath = cacheRelativePath(HUB, "47", "video/3gpp");
      await writeCacheFile(root, relativePath, new Uint8Array(0));
      await downloader.request(
        HUB,
        makeAttachment("47", 0, relativePath),
      );
      assert.deepEqual(events.ready, [
        { attachmentId: "47", messageId: "m1", localPath: null },
      ]);
      assert.deepEqual(localPathWrites, [
        { attachmentId: "47", localPath: null },
      ]);
      assert.equal(await exists(join(root, relativePath)), false);
      assert.equal(requests.length, 1);
    } finally {
      downloader.reset();
    }
  });

  test("a non-empty cached file with unknown metadata size is cached", async (t) => {
    const root = await freshRoot(t);
    const { downloader, events, requests } = makeDownloader();
    try {
      const relativePath = cacheRelativePath(HUB, "48", "video/3gpp");
      await writeCacheFile(
        root,
        relativePath,
        new TextEncoder().encode("test"),
      );
      await downloader.request(
        HUB,
        makeAttachment("48", 0, relativePath),
      );
      assert.equal(events.ready.length, 0);
      assert.equal(requests.length, 0);
      assert.equal(await exists(join(root, relativePath)), true);
    } finally {
      downloader.reset();
    }
  });

  test("a cached file with the exact metadata size is cached", async (t) => {
    const root = await freshRoot(t);
    const { downloader, events, requests } = makeDownloader();
    try {
      const relativePath = cacheRelativePath(HUB, "49", "video/3gpp");
      await writeCacheFile(
        root,
        relativePath,
        new TextEncoder().encode("x".repeat(100)),
      );
      await downloader.request(
        HUB,
        makeAttachment("49", 100, relativePath),
      );
      assert.equal(events.ready.length, 0);
      assert.equal(requests.length, 0);
      assert.equal(await exists(join(root, relativePath)), true);
    } finally {
      downloader.reset();
    }
  });

  test("a cached file with the wrong size is cleared and re-downloaded", async (t) => {
    const root = await freshRoot(t);
    const { downloader, events, requests } = makeDownloader();
    try {
      const relativePath = cacheRelativePath(HUB, "50", "video/3gpp");
      await writeCacheFile(
        root,
        relativePath,
        new TextEncoder().encode("x".repeat(50)),
      );
      await downloader.request(
        HUB,
        makeAttachment("50", 100, relativePath),
      );
      assert.deepEqual(events.ready, [
        { attachmentId: "50", messageId: "m1", localPath: null },
      ]);
      assert.equal(await exists(join(root, relativePath)), false);
      assert.equal(requests.length, 1);
    } finally {
      downloader.reset();
    }
  });
});

describe("display-URL cache", () => {
  test("displayUrlFor memoizes per path; cachedDisplayUrl reads it back", async (t) => {
    await freshRoot(t);
    // A unique path per test — the cache is module-level and shared
    // across tests in this file.
    const path = "cache/memo-a.jpg";
    assert.equal(cachedDisplayUrl(path), null);
    const first = await displayUrlFor(path);
    const second = await displayUrlFor(path);
    assert.equal(first, second);
    assert.equal(cachedDisplayUrl(path), first);
    assert.ok(first.startsWith("asset://localhost/"));
  });

  test("concurrent displayUrlFor calls share one resolution", async (t) => {
    await freshRoot(t);
    const path = "cache/memo-b.jpg";
    const [a, b] = await Promise.all([
      displayUrlFor(path),
      displayUrlFor(path),
    ]);
    assert.equal(a, b);
  });

  test("the blob fallback is minted once and reused", async (t) => {
    const root = await freshRoot(t);
    const path = "cache/blob-a.jpg";
    await writeCacheFile(
      root,
      path,
      new TextEncoder().encode("fake-jpeg-bytes"),
    );
    const first = await blobDisplayUrlFor(path, "image/jpeg");
    assert.ok(first.startsWith("blob:"));
    const second = await blobDisplayUrlFor(path, "image/jpeg");
    assert.equal(first, second);
    // The fallback becomes the path's display URL: a remount goes
    // straight to the blob URL instead of retrying the asset URL.
    assert.equal(cachedDisplayUrl(path), first);
    assert.equal(await displayUrlFor(path), first);
  });

  test("the blob fallback rejects when the file is missing", async (t) => {
    await freshRoot(t);
    const path = "cache/missing.jpg";
    await assert.rejects(blobDisplayUrlFor(path, "image/jpeg"));
    assert.equal(cachedDisplayUrl(path), null);
  });

  test("the blob cache evicts its eldest entry at the bound", async (t) => {
    const root = await freshRoot(t);
    const bytes = new TextEncoder().encode("x");
    const first = "cache/evict-0.jpg";
    await writeCacheFile(root, first, bytes);
    await blobDisplayUrlFor(first, "image/jpeg");
    // Fill past the 64-entry bound with distinct paths.
    for (let i = 1; i <= 64; i++) {
      const path = `cache/evict-${i}.jpg`;
      await writeCacheFile(root, path, bytes);
      await blobDisplayUrlFor(path, "image/jpeg");
    }
    // The eldest entry is gone (revoked + dropped); the newest stays.
    assert.equal(cachedDisplayUrl(first), null);
    assert.notEqual(cachedDisplayUrl("cache/evict-64.jpg"), null);
  });
});
