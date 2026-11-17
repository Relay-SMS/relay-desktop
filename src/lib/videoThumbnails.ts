/**
 * Video thumbnails for the Videos tab: one frame captured from the
 * downloaded file. Two routes, chosen by container:
 *
 * - MP4/WebM: the native route — an off-DOM `<video>` + `<canvas>`
 *   reading the cached bytes from a blob URL (no new dependency,
 *   no Rust — the browser does the decode). If the probe fails
 *   (a missing system codec looks exactly like a corrupt file
 *   from here), the ffmpeg route below gets one attempt before
 *   the tile gives up.
 * - Everything else (3GP/3GPP above all, plus QuickTime, AVI,
 *   Matroska, and anything unrecognized): the ffmpeg route — the
 *   `extract_video_thumbnail` Rust command decodes one frame with
 *   the bundled sidecar and returns it as base64 JPEG. The
 *   webview's media stack never touches these bytes.
 *
 * SAFETY — video loading is the suspected thread-freeze path, so
 * capture is deliberately narrow:
 * - only for ALREADY-DOWNLOADED videos (the caller passes the
 *   cached path — never a download trigger),
 * - only when the tile is VISIBLE (the caller gates on
 *   `useNearViewport`, like the tile's own download),
 * - ONE at a time (a FIFO queue — never all at once, both routes),
 * - a TIMEOUT per attempt (~5 s native, 15 s ffmpeg — the Rust
 *   side kills its own ffmpeg at 10 s, so the frontend timeout
 *   is the backstop, not the enforcer),
 * - ANY failure resolves `null` — the tile stays the plain dark
 *   tile + play button, never a spinner forever and never a block.
 * Thumbnails are cached per attachment id (generated once).
 *
 * 3GP/3GPP IS NEVER PROBED IN THE WEBVIEW (standing decision,
 * round 3): opening the Videos tab on a conversation with a 3GP
 * video froze the app with the probe on the asset URL (2026-11-16,
 * conversation 7), and froze it again with the probe on a blob URL
 * (round 2's fix failed on device — the log stops at the tile
 * render and nothing runs until the force-quit relaunch). The
 * timeout guards async stalls only; the freeze is a synchronous
 * hang inside the media stack, so no timeout can save it. A 3GP
 * tile gets its frame from the ffmpeg sidecar instead — out of
 * process, one at a time, killed on timeout — by sync MIME and,
 * after the read, by content sniff alike (a 3GP misfiled as MP4
 * is still 3GP bytes, and routes to ffmpeg, not the probe).
 * Thread tiles do NOT capture at all (capture must never run
 * during thread scroll).
 *
 * The native probe reads the cached bytes and plays them from a
 * BLOB URL, never the `asset://` URL. A 0-byte file (or an
 * unreadable one — a tile whose file was never cached) resolves
 * null without ever creating a video element: there is no frame
 * in an empty file, and an empty blob URL is a probe with nothing
 * to probe. The ffmpeg route reads the file straight from disk
 * (absolute path) — it never re-downloads from the phone.
 */
import { invoke } from "@tauri-apps/api/core";
import { absolutePathFor, readCachedFile } from "./attachments";
import {
  is3gpMimeType,
  isThumbnailableVideoMime,
  sniffVideoMimeType,
  videoBlobUrl,
} from "./videoMime";

const THUMBNAIL_TIMEOUT_MS = 5000;
/**
 * Frontend backstop for the ffmpeg invoke — the Rust side kills
 * its own ffmpeg at 10 s, so a healthy failure arrives as an
 * `Err` well before this; only a hung bridge ever hits it.
 */
const THUMBNAIL_FFMPEG_TIMEOUT_MS = 15000;
/** Longest thumbnail side — the tab tiles are ~90px wide. */
const THUMBNAIL_MAX_DIM = 320;

/** Attachment id → JPEG data URL, or null when capture failed. */
const cache = new Map<string, string | null>();
/** In-flight captures, deduped by attachment id. */
const pending = new Map<string, Promise<string | null>>();
/** FIFO chain: one capture at a time. */
let queue: Promise<void> = Promise.resolve();

/** The `invoke` shape the thumbnail capture needs (the real one, or a test mock). */
export type ThumbnailInvoke = <T>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

/** Test seams: the bridge and the ffmpeg timeout. */
export interface VideoThumbnailDeps {
  invoke?: ThumbnailInvoke;
  /** Milliseconds before the ffmpeg invoke is abandoned (default 15 s). */
  ffmpegTimeoutMs?: number;
}

/** Resolved capture dependencies, carried into the queued job. */
interface CaptureContext {
  invokeFn: ThumbnailInvoke;
  ffmpegTimeoutMs: number;
}

/**
 * The thumbnail for a downloaded video, or null when no frame could
 * be captured (unsupported codec, corrupt file, timeout — the tile
 * falls back to the plain dark tile). Cached per attachment id.
 * Never rejects: every failure path resolves null.
 *
 * MP4/WebM go through the native blob probe (`captureFrame`); a
 * 3GP misfiled as MP4 is caught by the content sniff inside and
 * handed to ffmpeg instead. Anything else — 3GP/3GPP, QuickTime,
 * AVI, Matroska, unrecognized — goes straight to the ffmpeg
 * sidecar (`captureFrameFfmpeg`) without reading a byte or
 * creating a video element.
 */
export function getVideoThumbnail(
  attachmentId: string,
  localPath: string,
  mimeType: string,
  deps: VideoThumbnailDeps = {},
): Promise<string | null> {
  const cached = cache.get(attachmentId);
  if (cached !== undefined) return Promise.resolve(cached);
  const inflight = pending.get(attachmentId);
  if (inflight) return inflight;
  const context: CaptureContext = {
    invokeFn: deps.invoke ?? invoke,
    ffmpegTimeoutMs: deps.ffmpegTimeoutMs ?? THUMBNAIL_FFMPEG_TIMEOUT_MS,
  };
  const job = isThumbnailableVideoMime(mimeType)
    ? queue.then(() => captureFrame(localPath, mimeType, context))
    : queue.then(() => captureFrameFfmpeg(localPath, context));
  queue = job.then(
    () => undefined,
    () => undefined,
  );
  const result = job.then((thumb) => {
    cache.set(attachmentId, thumb);
    pending.delete(attachmentId);
    return thumb;
  });
  pending.set(attachmentId, result);
  return result;
}

/**
 * One ffmpeg capture: the Rust `extract_video_thumbnail` command
 * decodes a single frame from the cached file on disk and returns
 * it as base64 JPEG. The file is already cached — nothing is
 * re-downloaded from the phone. Any failure (sidecar missing, no
 * frame, timeout, bad payload) resolves null.
 */
async function captureFrameFfmpeg(
  localPath: string,
  context: CaptureContext,
): Promise<string | null> {
  let absolutePath: string;
  try {
    absolutePath = await absolutePathFor(localPath);
  } catch {
    return null;
  }
  let base64: string;
  try {
    base64 = await withTimeout(
      context.invokeFn<string>("extract_video_thumbnail", {
        path: absolutePath,
      }),
      context.ffmpegTimeoutMs,
    );
  } catch {
    return null;
  }
  if (typeof base64 !== "string" || base64.length === 0) return null;
  return `data:image/jpeg;base64,${base64}`;
}

/** A promise that rejects after `ms` (the invoke itself keeps running — the caller just stops waiting). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error("thumbnail timeout")),
      ms,
    );
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * One native capture: read the cached bytes, probe them from a blob
 * URL (metadata → seek to an early frame → draw → JPEG), revoke
 * the URL. Any failure — including an unreadable file — resolves
 * null. A 0-byte file resolves null before any video element
 * exists, and bytes that sniff as 3GP resolve via the ffmpeg
 * route instead, even when the sync metadata filed them as MP4
 * (the freeze is about the bytes, not the label). A failed probe
 * also falls back to ffmpeg once: the webview failing to decode
 * says nothing about whether the sidecar can.
 */
async function captureFrame(
  localPath: string,
  mimeType: string,
  context: CaptureContext,
): Promise<string | null> {
  let bytes: Uint8Array;
  try {
    bytes = await readCachedFile(localPath);
  } catch {
    return null;
  }
  if (bytes.length === 0) return null;
  if (is3gpMimeType(sniffVideoMimeType(bytes, mimeType))) {
    return captureFrameFfmpeg(localPath, context);
  }
  const src = videoBlobUrl(bytes, mimeType);
  let thumb: string | null = null;
  try {
    thumb = await probeVideo(src);
  } catch {
    thumb = null;
  } finally {
    URL.revokeObjectURL(src);
  }
  if (thumb !== null) return thumb;
  return captureFrameFfmpeg(localPath, context);
}

/** One probe: metadata → seek to an early frame → draw → JPEG. */
function probeVideo(src: string): Promise<string | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    let done = false;
    const finish = (result: string | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(null), THUMBNAIL_TIMEOUT_MS);
    video.addEventListener("loadedmetadata", () => {
      // An early frame (~0.1 s, or 10% in for a very short clip) —
      // the opening frame of a phone video is usually black.
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      video.currentTime = duration > 0 ? Math.min(0.1, duration * 0.1) : 0.1;
    });
    video.addEventListener("seeked", () => {
      try {
        if (video.videoWidth === 0 || video.videoHeight === 0) {
          finish(null);
          return;
        }
        const scale = Math.min(
          1,
          THUMBNAIL_MAX_DIM / Math.max(video.videoWidth, video.videoHeight),
        );
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL("image/jpeg", 0.8));
      } catch {
        finish(null);
      }
    });
    video.addEventListener("error", () => finish(null));
    video.src = src;
  });
}
