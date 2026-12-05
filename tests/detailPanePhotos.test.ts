/**
 * node:test for the Photos-tab first-open fix — some thumbnails
 * didn't load until a tab switch (2026-11-18).
 *
 * Root cause: a photo tile's whole load path (download request +
 * display-URL resolution) is one-shot and gated on `nearViewport`,
 * and the IntersectionObserver can miss the first intersection
 * when tiles mount while the detail pane is mid-transition
 * (`.detail-wrap` animating width 0 → 315px, overflow hidden) —
 * with no recovery until a remount. The fix is fourfold:
 *
 * - `useNearViewport` checks the rect synchronously in a layout
 *   effect on mount: a tile mounting into settled layout flips
 *   near before its first paint, with no observer delivery and no
 *   timer to reset — added after the timer fallback alone did NOT
 *   rescue the tiles on device (2026-11-18, second report);
 * - the hook still falls back to a rect check past the transition
 *   (600ms, then 2s), so a missed observer delivery still wakes
 *   the tile (`isRectNearViewport`, tested below);
 * - the tile re-fires a dropped download request on a bounded
 *   backoff while it sits idle (`shouldRequestPhotoDownload`,
 *   tested below — the gate both the initial request and the
 *   retry share), and the downloader re-queues an interrupted id
 *   on re-request (tested below);
 * - a failed display-URL resolve retries once (a React effect —
 *   not unit-testable here; the URL cache itself is covered by
 *   tests/attachments.test.ts).
 *
 * The hook itself (observer + layout effect + timers) has no DOM
 * harness in this repo, so its behavior is device-verified; the
 * tests below pin the pure geometry and the rescue classification
 * (`classifyNearViewportRescue`) it decides on.
 *
 * This is NOT the video-thumbnail session-cache poisoning
 * (`getVideoThumbnail` caches a failed capture as null for the
 * session): a tab switch does not cure that one, and photos have
 * no failure cache — `displayUrlByPath` stores successes only.
 *
 * attachments.ts imports Tauri modules, so this test runs behind
 * the resolve hook that stubs them (real fs, rooted at a temp dir
 * per test) and resolves extensionless relative imports to `.ts`:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/detailPanePhotos.test.ts
 */
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentDownloader,
  base64urlEncode,
  shouldRequestPhotoDownload,
} from "../src/lib/attachments.ts";
import type { SyncAttachment } from "../src/lib/types.ts";
import {
  classifyNearViewportRescue,
  isRectNearViewport,
  NEAR_VIEWPORT_MARGIN_PX,
} from "../src/lib/useNearViewport.ts";
import { setFsRoot } from "./stubs/root.mjs";
import { resetLocalPathWrites } from "./stubs/db.mjs";

// The downloader's stall timer uses `window.setTimeout` — in node the
// global object stands in (it has setTimeout/clearTimeout).
(globalThis as unknown as { window: unknown }).window = globalThis;

const VIEWPORT_WIDTH = 1440;
const VIEWPORT_HEIGHT = 900;
const MARGIN = NEAR_VIEWPORT_MARGIN_PX; // 200

describe("isRectNearViewport (the observer fallback's geometry)", () => {
  test("a rect inside the viewport is near", () => {
    assert.equal(
      isRectNearViewport(
        { top: 100, bottom: 200, left: 100, right: 200 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      true,
    );
  });

  test("a rect just below the viewport, within the margin, is near", () => {
    assert.equal(
      isRectNearViewport(
        {
          top: VIEWPORT_HEIGHT + MARGIN - 10,
          bottom: VIEWPORT_HEIGHT + MARGIN + 90,
          left: 100,
          right: 200,
        },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      true,
    );
  });

  test("a rect below the viewport, past the margin, is not near", () => {
    assert.equal(
      isRectNearViewport(
        {
          top: VIEWPORT_HEIGHT + MARGIN + 1,
          bottom: VIEWPORT_HEIGHT + MARGIN + 101,
          left: 100,
          right: 200,
        },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      false,
    );
  });

  test("a rect just above the viewport, within the margin, is near", () => {
    assert.equal(
      isRectNearViewport(
        { top: -MARGIN - 90, bottom: -MARGIN + 10, left: 100, right: 200 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      true,
    );
  });

  test("a rect above the viewport, past the margin, is not near", () => {
    assert.equal(
      isRectNearViewport(
        { top: -MARGIN - 101, bottom: -MARGIN - 1, left: 100, right: 200 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      false,
    );
  });

  test("a rect past the left and right edges, within the margin, is near", () => {
    assert.equal(
      isRectNearViewport(
        { top: 100, bottom: 200, left: -MARGIN - 90, right: -MARGIN + 10 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      true,
    );
    assert.equal(
      isRectNearViewport(
        {
          top: 100,
          bottom: 200,
          left: VIEWPORT_WIDTH + MARGIN - 10,
          right: VIEWPORT_WIDTH + MARGIN + 90,
        },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      true,
    );
  });

  test("a rect past the left edge, beyond the margin, is not near", () => {
    assert.equal(
      isRectNearViewport(
        { top: 100, bottom: 200, left: -MARGIN - 101, right: -MARGIN - 1 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      false,
    );
  });

  test("a zero-area rect is never near, even inside the viewport", () => {
    assert.equal(
      isRectNearViewport(
        { top: 100, bottom: 100, left: 100, right: 200 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      false,
    );
    assert.equal(
      isRectNearViewport(
        { top: 100, bottom: 200, left: 150, right: 150 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      false,
    );
  });

  test("a rect touching the margin edge exactly counts as near", () => {
    assert.equal(
      isRectNearViewport(
        {
          top: VIEWPORT_HEIGHT + MARGIN,
          bottom: VIEWPORT_HEIGHT + MARGIN + 100,
          left: 100,
          right: 200,
        },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      true,
    );
  });

  test("a custom margin of 0 keeps a just-outside rect out", () => {
    assert.equal(
      isRectNearViewport(
        {
          top: VIEWPORT_HEIGHT + 1,
          bottom: VIEWPORT_HEIGHT + 101,
          left: 100,
          right: 200,
        },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
        0,
      ),
      false,
    );
  });
});

describe("classifyNearViewportRescue (the timer check's decision)", () => {
  test("a rect in the viewport is rescued", () => {
    assert.equal(
      classifyNearViewportRescue(
        { top: 100, bottom: 200, left: 100, right: 200 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      "rescued",
    );
    // Within the margin counts too — the same geometry as the
    // observer's rootMargin.
    assert.equal(
      classifyNearViewportRescue(
        {
          top: VIEWPORT_HEIGHT + 100,
          bottom: VIEWPORT_HEIGHT + 200,
          left: 100,
          right: 200,
        },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      "rescued",
    );
  });

  test("a zero-area rect is zero-rect, never rescued", () => {
    // A clipped mount (the pane mid-transition) or a display:none
    // element: no layout, so the tile can't be near yet.
    assert.equal(
      classifyNearViewportRescue(
        { top: 100, bottom: 100, left: 100, right: 200 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      "zero-rect",
    );
    assert.equal(
      classifyNearViewportRescue(
        { top: 100, bottom: 200, left: 100, right: 100 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      "zero-rect",
    );
    assert.equal(
      classifyNearViewportRescue(
        { top: 0, bottom: 0, left: 0, right: 0 },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      "zero-rect",
    );
  });

  test("a real rect far outside the viewport is offscreen (silent)", () => {
    // A tile below the fold is legitimately not near — the hook
    // stays silent for these, or a long grid would flood the log.
    assert.equal(
      classifyNearViewportRescue(
        {
          top: VIEWPORT_HEIGHT + MARGIN + 1,
          bottom: VIEWPORT_HEIGHT + MARGIN + 101,
          left: 100,
          right: 200,
        },
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      ),
      "offscreen",
    );
  });
});

describe("shouldRequestPhotoDownload (the tile's request gate)", () => {
  const idlePhoto = {
    isVideo: false,
    downloaded: false,
    failed: false,
    downloading: false,
    isConnected: true,
    nearViewport: true,
  };

  test("an idle visible undownloaded photo may request", () => {
    assert.equal(shouldRequestPhotoDownload(idlePhoto), true);
  });

  test("a video requests too (download once, Kristin 2026-12-04)", () => {
    assert.equal(
      shouldRequestPhotoDownload({ ...idlePhoto, isVideo: true }),
      true,
    );
  });

  test("a downloaded photo never requests", () => {
    assert.equal(
      shouldRequestPhotoDownload({ ...idlePhoto, downloaded: true }),
      false,
    );
  });

  test("a failed download never auto-requests (it waits for tap-to-retry)", () => {
    assert.equal(
      shouldRequestPhotoDownload({ ...idlePhoto, failed: true }),
      false,
    );
  });

  test("a downloading photo never re-requests", () => {
    assert.equal(
      shouldRequestPhotoDownload({ ...idlePhoto, downloading: true }),
      false,
    );
  });

  test("nothing requests while disconnected", () => {
    assert.equal(
      shouldRequestPhotoDownload({ ...idlePhoto, isConnected: false }),
      false,
    );
  });

  test("an off-screen photo never requests", () => {
    assert.equal(
      shouldRequestPhotoDownload({ ...idlePhoto, nearViewport: false }),
      false,
    );
  });
});

describe("the tile retry's downloader contract", () => {
  /** A fresh app-data root for one test (removed afterwards). */
  async function freshRoot(t: TestContext): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "relay-detail-photos-"));
    setFsRoot(root);
    resetLocalPathWrites();
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });
    return root;
  }

  function makePhoto(id: string, sizeBytes: number): SyncAttachment {
    return {
      id,
      messageId: "m1",
      mimeType: "image/jpeg",
      fileName: `${id}.jpg`,
      sizeBytes,
      width: 800,
      height: 600,
      durationMs: null,
      localPath: null,
    };
  }

  /** Let a rejected send's `.catch` (the interrupt) land. */
  async function tick(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  test("a re-request rescues a download whose first send failed", async (t) => {
    await freshRoot(t);
    const ready: string[] = [];
    const failed: string[] = [];
    const requests: string[] = [];
    let calls = 0;
    const downloader = new AttachmentDownloader(
      {
        onReady: (attachmentId) => {
          ready.push(attachmentId);
        },
        onProgress: () => {},
        onFailed: (attachmentId) => {
          failed.push(attachmentId);
        },
        onEmpty: () => {},
      },
      async (attachmentId) => {
        calls += 1;
        requests.push(attachmentId);
        // The first send fails while connected (the invoke
        // rejected) — the download parks itself interrupted, with
        // no reconnect coming to re-queue it.
        if (calls === 1) throw new Error("not connected");
      },
    );
    t.after(() => downloader.reset());
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const attachment = makePhoto("photo-1", bytes.length);
    await downloader.request("hub1", attachment);
    await tick();
    // Interrupted, not failed: no failure surfaced, nothing cached.
    assert.equal(requests.length, 1);
    assert.deepEqual(ready, []);
    assert.deepEqual(failed, []);
    // The tile's idle retry re-fires the request — the manager
    // clears the interrupted mark and queues it again.
    await downloader.request("hub1", attachment);
    await tick();
    assert.equal(requests.length, 2);
    await downloader.handleChunk(
      "photo-1",
      0,
      base64urlEncode(bytes),
      true,
      createHash("sha256").update(bytes).digest("hex"),
      bytes.length,
    );
    assert.deepEqual(ready, ["photo-1"]);
    assert.deepEqual(failed, []);
  });

  test("a re-request for a failed id stays a no-op (the retry never revives a refusal)", async (t) => {
    await freshRoot(t);
    const failed: string[] = [];
    const requests: string[] = [];
    const downloader = new AttachmentDownloader(
      {
        onReady: () => {},
        onProgress: () => {},
        onFailed: (attachmentId) => {
          failed.push(attachmentId);
        },
        onEmpty: () => {},
      },
      async (attachmentId) => {
        requests.push(attachmentId);
      },
    );
    t.after(() => downloader.reset());
    const bytes = new Uint8Array([9, 9, 9]);
    const attachment = makePhoto("photo-2", bytes.length);
    await downloader.request("hub1", attachment);
    // Two bad transfers (wrong size): the one automatic retry, then
    // failed for good.
    const chunk = base64urlEncode(bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await downloader.handleChunk("photo-2", 0, chunk, true, digest, 999);
    await downloader.handleChunk("photo-2", 0, chunk, true, digest, 999);
    assert.deepEqual(failed, ["photo-2"]);
    assert.equal(requests.length, 2);
    // The tile's retry (or a remount's initial request) re-fires —
    // the manager refuses a failed id without touching the wire.
    await downloader.request("hub1", attachment);
    await tick();
    assert.equal(requests.length, 2);
    assert.deepEqual(failed, ["photo-2"]);
  });
});
