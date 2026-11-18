/**
 * node:test for the video-thumbnail dispatch in
 * `src/lib/videoThumbnails.ts` — the ffmpeg route for 3GP and other
 * non-native containers, and the native route's fallbacks.
 *
 * The native `<video>` probe can't run in node (no DOM, no media
 * stack), so these tests cover what is unit-testable: routing by
 * label and by content sniff, the ffmpeg invoke contract, failure
 * behavior (never throws, always null), caching, and the
 * one-at-a-time queue. The probe itself is covered on device.
 *
 * videoThumbnails.ts imports Tauri modules, so this test runs
 * behind the resolve hook that stubs them (real fs, rooted at a
 * temp dir per test) and resolves extensionless relative imports
 * to `.ts`:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/videoThumbnails.test.ts
 *
 * The thread-tile wiring itself (SyncAttachmentView's effect) is a
 * React effect and can't mount in node — its decision is the
 * `shouldCaptureVideoThumbnail` gate, tested below, and the
 * pipeline it calls is tested above. Together they cover the
 * thread tile's contract: a downloaded, visible video gets a
 * capture; anything else gets the plain dark tile.
 */
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getVideoThumbnail,
  shouldCaptureVideoThumbnail,
  type ThumbnailInvoke,
} from "../src/lib/videoThumbnails.ts";
import { setFsRoot } from "./stubs/root.mjs";

// The thumbnail timeouts use `window.setTimeout` — in node the
// global object stands in (it has setTimeout/clearTimeout).
(globalThis as unknown as { window: unknown }).window = globalThis;

/** A minimal ftyp box with the given 4-byte major brand. */
function ftypBytes(brand: string): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes[4] = 0x66; // f
  bytes[5] = 0x74; // t
  bytes[6] = 0x79; // y
  bytes[7] = 0x70; // p
  for (let i = 0; i < 4; i++) bytes[8 + i] = brand.charCodeAt(i);
  return bytes;
}

const FAKE_JPEG_BASE64 = "aGVsbG8="; // "hello" — the TS side only needs non-empty base64
const FAKE_DATA_URL = `data:image/jpeg;base64,${FAKE_JPEG_BASE64}`;

/** A fresh app-data root for one test (removed afterwards). */
async function freshRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "relay-thumbnails-"));
  setFsRoot(root);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeCached(
  root: string,
  relativePath: string,
  bytes: Uint8Array,
): Promise<void> {
  const dir = relativePath.slice(0, relativePath.lastIndexOf("/"));
  await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, relativePath), bytes);
}

describe("ffmpeg route (3GP and other non-native containers)", () => {
  test("a 3GP label goes to the sidecar and returns a JPEG data URL", async (t) => {
    await freshRoot(t);
    const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    const invokeFn: ThumbnailInvoke = async (cmd, args) => {
      calls.push({ cmd, args: args ?? {} });
      return FAKE_JPEG_BASE64 as never;
    };
    const thumb = await getVideoThumbnail(
      "att-3gp-1",
      "attachments/hub1/vid.3gp",
      "video/3gpp",
      { invoke: invokeFn },
    );
    assert.equal(thumb, FAKE_DATA_URL);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cmd, "extract_video_thumbnail");
    // The Rust command takes a filesystem path, not the relative cache path.
    assert.equal(
      typeof calls[0]?.args["path"],
      "string",
      "invoke carries an absolute path",
    );
    assert.ok(
      (calls[0]?.args["path"] as string).endsWith("attachments/hub1/vid.3gp"),
    );
  });

  test("unknown containers go to the sidecar too, never the webview probe", async (t) => {
    await freshRoot(t);
    let calls = 0;
    const invokeFn: ThumbnailInvoke = async () => {
      calls++;
      return FAKE_JPEG_BASE64 as never;
    };
    for (const [i, mime] of [
      "video/quicktime",
      "video/x-msvideo",
      "video/x-matroska",
      "application/octet-stream",
    ].entries()) {
      const thumb = await getVideoThumbnail(
        `att-unknown-${i}`,
        "attachments/hub1/vid.bin",
        mime,
        { invoke: invokeFn },
      );
      assert.equal(thumb, FAKE_DATA_URL, mime);
    }
    assert.equal(calls, 4);
  });

  test("an invoke rejection resolves null, never throws", async (t) => {
    await freshRoot(t);
    const invokeFn: ThumbnailInvoke = async () => {
      throw new Error("the video player is missing from this install");
    };
    const thumb = await getVideoThumbnail(
      "att-3gp-reject",
      "attachments/hub1/vid.3gp",
      "video/3gpp",
      { invoke: invokeFn },
    );
    assert.equal(thumb, null);
  });

  test("an empty payload resolves null (no broken data URL)", async (t) => {
    await freshRoot(t);
    const invokeFn: ThumbnailInvoke = async () => "" as never;
    const thumb = await getVideoThumbnail(
      "att-3gp-empty",
      "attachments/hub1/vid.3gp",
      "video/3gpp",
      { invoke: invokeFn },
    );
    assert.equal(thumb, null);
  });

  test("a hung invoke resolves null once the timeout fires", async (t) => {
    await freshRoot(t);
    const invokeFn: ThumbnailInvoke = () => new Promise(() => {});
    const thumb = await getVideoThumbnail(
      "att-3gp-hang",
      "attachments/hub1/vid.3gp",
      "video/3gpp",
      { invoke: invokeFn, ffmpegTimeoutMs: 10 },
    );
    assert.equal(thumb, null);
  });

  test("a second call for the same attachment reuses the cache, no second invoke", async (t) => {
    await freshRoot(t);
    let calls = 0;
    const invokeFn: ThumbnailInvoke = async () => {
      calls++;
      return FAKE_JPEG_BASE64 as never;
    };
    const first = await getVideoThumbnail(
      "att-3gp-cache",
      "attachments/hub1/vid.3gp",
      "video/3gpp",
      { invoke: invokeFn },
    );
    const second = await getVideoThumbnail(
      "att-3gp-cache",
      "attachments/hub1/vid.3gp",
      "video/3gpp",
      { invoke: invokeFn },
    );
    assert.equal(first, FAKE_DATA_URL);
    assert.equal(second, FAKE_DATA_URL);
    assert.equal(calls, 1);
  });

  test("concurrent captures run one at a time through the queue", async (t) => {
    await freshRoot(t);
    let running = 0;
    let maxRunning = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const invokeFn: ThumbnailInvoke = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      if (running === 1) await firstGate;
      running--;
      return FAKE_JPEG_BASE64 as never;
    };
    const a = getVideoThumbnail("att-q-1", "attachments/hub1/a.3gp", "video/3gpp", {
      invoke: invokeFn,
    });
    const b = getVideoThumbnail("att-q-2", "attachments/hub1/b.3gp", "video/3gpp", {
      invoke: invokeFn,
    });
    // Let both jobs enqueue, then release the first — the second
    // must not have started while the first was in flight.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(maxRunning, 1);
    releaseFirst();
    assert.equal(await a, FAKE_DATA_URL);
    assert.equal(await b, FAKE_DATA_URL);
    assert.equal(maxRunning, 1);
  });
});

describe("native route fallbacks (MP4/WebM labels)", () => {
  test("a 3GP misfiled as MP4 routes to ffmpeg, never the webview probe", async (t) => {
    const root = await freshRoot(t);
    await writeCached(
      root,
      "attachments/hub1/misfiled.mp4",
      ftypBytes("3gp4"),
    );
    let calls = 0;
    const invokeFn: ThumbnailInvoke = async () => {
      calls++;
      return FAKE_JPEG_BASE64 as never;
    };
    // The label says MP4, the bytes say 3GP — the sniff decides.
    const thumb = await getVideoThumbnail(
      "att-misfiled",
      "attachments/hub1/misfiled.mp4",
      "video/mp4",
      { invoke: invokeFn },
    );
    assert.equal(thumb, FAKE_DATA_URL);
    assert.equal(calls, 1);
  });

  test("a failed native probe falls back to ffmpeg", async (t) => {
    const root = await freshRoot(t);
    await writeCached(
      root,
      "attachments/hub1/clip.mp4",
      ftypBytes("isom"),
    );
    let calls = 0;
    const invokeFn: ThumbnailInvoke = async () => {
      calls++;
      return FAKE_JPEG_BASE64 as never;
    };
    // Node has no DOM, so the native probe always fails here — which
    // is exactly the fallback under test: the sidecar still answers.
    const thumb = await getVideoThumbnail(
      "att-fallback",
      "attachments/hub1/clip.mp4",
      "video/mp4",
      { invoke: invokeFn },
    );
    assert.equal(thumb, FAKE_DATA_URL);
    assert.equal(calls, 1);
  });

  test("a 0-byte file resolves null without invoking anything", async (t) => {
    const root = await freshRoot(t);
    await writeCached(root, "attachments/hub1/empty.mp4", new Uint8Array(0));
    let calls = 0;
    const invokeFn: ThumbnailInvoke = async () => {
      calls++;
      return FAKE_JPEG_BASE64 as never;
    };
    const thumb = await getVideoThumbnail(
      "att-empty",
      "attachments/hub1/empty.mp4",
      "video/mp4",
      { invoke: invokeFn },
    );
    assert.equal(thumb, null);
    assert.equal(calls, 0);
  });

  test("an unreadable file resolves null without invoking anything", async (t) => {
    await freshRoot(t);
    let calls = 0;
    const invokeFn: ThumbnailInvoke = async () => {
      calls++;
      return FAKE_JPEG_BASE64 as never;
    };
    const thumb = await getVideoThumbnail(
      "att-missing",
      "attachments/hub1/not-there.mp4",
      "video/mp4",
      { invoke: invokeFn },
    );
    assert.equal(thumb, null);
    assert.equal(calls, 0);
  });
});

describe("capture logging (TEMP-DIAG)", () => {
  test("a capture logs its route and its success", async (t) => {
    await freshRoot(t);
    const lines: string[] = [];
    const log = (_level: string, message: string) => {
      lines.push(message);
    };
    const invokeFn: ThumbnailInvoke = async () =>
      FAKE_JPEG_BASE64 as never;
    const thumb = await getVideoThumbnail(
      "log-route",
      "attachments/hub1/vid.3gp",
      "video/3gpp",
      { invoke: invokeFn, log },
    );
    assert.equal(thumb, FAKE_DATA_URL);
    assert.ok(
      lines.some((line) => line.includes("capture via ffmpeg")),
      `route line missing in: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((line) => line.includes("captured")),
      `success line missing in: ${lines.join(" | ")}`,
    );
  });

  test("an invoke rejection logs the ffmpeg failure", async (t) => {
    await freshRoot(t);
    const lines: string[] = [];
    const log = (_level: string, message: string) => {
      lines.push(message);
    };
    const invokeFn: ThumbnailInvoke = async () => {
      throw new Error("the video player is missing from this install");
    };
    const thumb = await getVideoThumbnail(
      "log-reject",
      "attachments/hub1/vid.3gp",
      "video/3gpp",
      { invoke: invokeFn, log },
    );
    assert.equal(thumb, null);
    assert.ok(
      lines.some((line) =>
        line.includes(
          "ffmpeg invoke failed: the video player is missing from this install",
        ),
      ),
      `failure line missing in: ${lines.join(" | ")}`,
    );
  });

  test("a cached failure logs instead of invoking again", async (t) => {
    await freshRoot(t);
    const lines: string[] = [];
    const log = (_level: string, message: string) => {
      lines.push(message);
    };
    let calls = 0;
    const invokeFn: ThumbnailInvoke = async () => {
      calls += 1;
      throw new Error("boom");
    };
    const deps = { invoke: invokeFn, log };
    assert.equal(
      await getVideoThumbnail(
        "log-cached",
        "attachments/hub1/vid.3gp",
        "video/3gpp",
        deps,
      ),
      null,
    );
    assert.equal(
      await getVideoThumbnail(
        "log-cached",
        "attachments/hub1/vid.3gp",
        "video/3gpp",
        deps,
      ),
      null,
    );
    assert.equal(calls, 1);
    assert.ok(
      lines.some((line) => line.includes("cached failure returned")),
      `cached-failure line missing in: ${lines.join(" | ")}`,
    );
  });
});

describe("thread-tile wiring gate (shouldCaptureVideoThumbnail)", () => {
  test("a downloaded video whose tile is visible may capture", () => {
    assert.equal(
      shouldCaptureVideoThumbnail({
        isVideo: true,
        downloaded: true,
        nearViewport: true,
      }),
      true,
    );
  });

  test("an undownloaded video never captures (a capture must not trigger a download)", () => {
    assert.equal(
      shouldCaptureVideoThumbnail({
        isVideo: true,
        downloaded: false,
        nearViewport: true,
      }),
      false,
    );
  });

  test("an off-screen video never captures (scrolling starts no burst)", () => {
    assert.equal(
      shouldCaptureVideoThumbnail({
        isVideo: true,
        downloaded: true,
        nearViewport: false,
      }),
      false,
    );
  });

  test("a non-video never captures, even downloaded and visible", () => {
    assert.equal(
      shouldCaptureVideoThumbnail({
        isVideo: false,
        downloaded: true,
        nearViewport: true,
      }),
      false,
    );
  });

  test("nothing captures when every arm is off", () => {
    assert.equal(
      shouldCaptureVideoThumbnail({
        isVideo: false,
        downloaded: false,
        nearViewport: false,
      }),
      false,
    );
  });
});
