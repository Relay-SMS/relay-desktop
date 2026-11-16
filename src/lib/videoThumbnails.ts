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
 * The probe reads the cached bytes and plays them from a BLOB URL,
 * never the `asset://` URL: opening the Videos tab on a conversation
 * with an MMS 3GP froze the app with the probe on the asset URL
 * (2026-11-16, conversation 7 — the log stops at the avatar download
 * and nothing runs until the force-quit relaunch), the same
 * synchronous GStreamer hang as the thread video freeze. A blob URL
 * keeps the probe on the webview's own in-memory source instead of
 * the Tauri custom scheme; the bytes are read once per capture and
 * the URL is revoked when the capture finishes.
 *
 * Honest limit: the timeout guards ASYNC stalls (events that never
 * fire). A synchronous GStreamer hang inside the video element
 * would still block until it clears — if the Videos tab still
 * freezes on a 3GP with blob URLs, the next step is disabling
 * capture for 3GP/3GPP (keep MP4/WebM), not a longer timeout.
 * Thread tiles do NOT capture at all (capture must never run during
 * thread scroll).
 */
import { readCachedFile } from "./attachments";
import { videoBlobUrl } from "./videoMime";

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
 */
export function getVideoThumbnail(
  attachmentId: string,
  localPath: string,
  mimeType: string,
): Promise<string | null> {
  const cached = cache.get(attachmentId);
  if (cached !== undefined) return Promise.resolve(cached);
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
 * Any failure — including an unreadable file — resolves null.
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
