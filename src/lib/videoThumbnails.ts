/**
 * Video thumbnails for the Videos tab: one frame captured from the
 * downloaded file with an off-DOM `<video>` + `<canvas>` (no new
 * dependency, no Rust — the browser does the decode).
 *
 * SAFETY — video loading is the suspected thread-freeze path, so
 * capture is deliberately narrow:
 * - only for ALREADY-DOWNLOADED videos (the caller passes the
 *   cached path — never a download trigger),
 * - only when the tile is VISIBLE (the caller gates on
 *   `useNearViewport`, like the tile's own download),
 * - ONE at a time (a FIFO queue — never all at once),
 * - a TIMEOUT (~5 s per video: metadata/seek that never completes
 *   is abandoned),
 * - ANY failure resolves `null` — the tile stays the plain dark
 *   tile + play button, never a spinner forever and never a block.
 * Thumbnails are cached per attachment id (generated once).
 *
 * 3GP/3GPP IS NEVER PROBED (standing decision, round 3): opening
 * the Videos tab on a conversation with a 3GP video froze the app
 * with the probe on the asset URL (2026-11-16, conversation 7),
 * and froze it again with the probe on a blob URL (round 2's fix
 * failed on device — the log stops at the tile render and nothing
 * runs until the force-quit relaunch). The timeout guards async
 * stalls only; the freeze is a synchronous hang inside the media
 * stack, so no timeout can save it. A 3GP tile renders the plain
 * placeholder + play button and never attempts a probe — by sync
 * MIME and, after the read, by content sniff alike (a 3GP misfiled
 * as MP4 is still 3GP bytes). MP4 and WebM keep capturing.
 * Thread tiles do NOT capture at all (capture must never run during
 * thread scroll).
 *
 * The probe reads the cached bytes and plays them from a BLOB URL,
 * never the `asset://` URL. A 0-byte file (or an unreadable one —
 * a tile whose file was never cached) resolves null without ever
 * creating a video element: there is no frame in an empty file,
 * and an empty blob URL is a probe with nothing to probe.
 */
import { readCachedFile } from "./attachments";
import {
  is3gpMimeType,
  isThumbnailableVideoMime,
  sniffVideoMimeType,
  videoBlobUrl,
} from "./videoMime";

const THUMBNAIL_TIMEOUT_MS = 5000;
/** Longest thumbnail side — the tab tiles are ~90px wide. */
const THUMBNAIL_MAX_DIM = 320;

/** Attachment id → JPEG data URL, or null when capture failed. */
const cache = new Map<string, string | null>();
/** In-flight captures, deduped by attachment id. */
const pending = new Map<string, Promise<string | null>>();
/** FIFO chain: one capture at a time. */
let queue: Promise<void> = Promise.resolve();

/**
 * The thumbnail for a downloaded video, or null when no frame could
 * be captured (unsupported codec, corrupt file, timeout — the tile
 * falls back to the plain dark tile). Cached per attachment id. The
 * probe reads the cached file and plays it from a blob URL (see the
 * module doc — never the asset URL).
 *
 * 3GP/3GPP (and anything outside MP4/WebM) never reaches the queue:
 * null is cached and returned without reading a byte or creating a
 * video element — a placeholder tile beats a freeze.
 */
export function getVideoThumbnail(
  attachmentId: string,
  localPath: string,
  mimeType: string,
): Promise<string | null> {
  const cached = cache.get(attachmentId);
  if (cached !== undefined) return Promise.resolve(cached);
  if (!isThumbnailableVideoMime(mimeType)) {
    cache.set(attachmentId, null);
    return Promise.resolve(null);
  }
  const inflight = pending.get(attachmentId);
  if (inflight) return inflight;
  const job = queue.then(() => captureFrame(localPath, mimeType));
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
 * One capture: read the cached bytes, probe them from a blob URL
 * (metadata → seek to an early frame → draw → JPEG), revoke the URL.
 * Any failure — including an unreadable file — resolves null. A
 * 0-byte file resolves null before any video element exists, and
 * bytes that sniff as 3GP resolve null even when the sync metadata
 * filed them as MP4 (the freeze is about the bytes, not the label).
 */
async function captureFrame(
  localPath: string,
  mimeType: string,
): Promise<string | null> {
  let bytes: Uint8Array;
  try {
    bytes = await readCachedFile(localPath);
  } catch {
    return null;
  }
  if (bytes.length === 0) return null;
  if (is3gpMimeType(sniffVideoMimeType(bytes, mimeType))) return null;
  const src = videoBlobUrl(bytes, mimeType);
  try {
    return await probeVideo(src);
  } finally {
    URL.revokeObjectURL(src);
  }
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
