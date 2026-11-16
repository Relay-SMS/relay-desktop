/**
 * Video thumbnails for the Videos tab: one frame captured from the
 * downloaded file with an off-DOM `<video>` + `<canvas>` (no new
 * dependency, no Rust — the browser does the decode).
 *
 * SAFETY — video loading is the suspected thread-freeze path, so
 * capture is deliberately narrow:
 * - only for ALREADY-DOWNLOADED videos (the caller passes the
 *   display URL of a cached file — never a download trigger),
 * - only when the tile is VISIBLE (the caller gates on
 *   `useNearViewport`, like the tile's own download),
 * - ONE at a time (a FIFO queue — never all at once),
 * - a TIMEOUT (~5 s per video: metadata/seek that never completes
 *   is abandoned),
 * - ANY failure resolves `null` — the tile stays the plain dark
 *   tile + play button, never a spinner forever and never a block.
 * Thumbnails are cached per attachment id (generated once).
 *
 * Honest limit: the timeout guards ASYNC stalls (events that never
 * fire). A synchronous GStreamer hang inside the video element
 * would still block until it clears — that risk is confined to one
 * video at a time in a tab the user opened deliberately, never
 * during thread scroll (the thread's video tiles do NOT capture).
 */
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
 * falls back to the plain dark tile). Cached per attachment id.
 */
export function getVideoThumbnail(
  attachmentId: string,
  src: string,
): Promise<string | null> {
  const cached = cache.get(attachmentId);
  if (cached !== undefined) return Promise.resolve(cached);
  const inflight = pending.get(attachmentId);
  if (inflight) return inflight;
  const job = queue.then(() => captureFrame(src));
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

/** One capture: metadata → seek to an early frame → draw → JPEG. */
function captureFrame(src: string): Promise<string | null> {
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
