/**
 * Attachment transfers (Slice 4): the download manager (phone → desktop,
 * lazy only), the upload manager (desktop → phone, one file per send
 * step), and the on-disk cache helpers. Rust stays a pipe — the whole
 * transfer engine lives here in TypeScript, where the sync state
 * machine already lives.
 *
 * Cache layout (files on disk, SQLite holds only the path):
 * `<appData>/attachments/<hub_id>/<attachment_id>.<ext>` — the id is
 * the phone's Room id (decimal), the extension comes from the MIME type
 * so the system viewer picks the right app. `local_path` stores the
 * relative path (`attachments/<hub_id>/<id>.jpg`), resolved against
 * `appDataDir()` at render time. Contact avatars (Slice 5) share the
 * manager with namespaced ids (`avatar:<normalized-number>`) and a
 * sibling dir, `avatars/<hub_id>/<sha256hex(number)>.<ext>` — the
 * extension is sniffed from the bytes' magic, since the phone sends
 * no MIME for a contact photo.
 *
 * Integrity: every download is verified (size + SHA-256) before the
 * file enters the cache, and written to `<id>.part` + renamed — a
 * crash mid-write leaves a `.part` file the render path ignores.
 * Nothing unverified ever enters the cache. A verified empty
 * transfer is a confirmed-empty file on the phone (its bytes are
 * gone from the phone's store) — it reports `onEmpty` instead of
 * failing, so the UI can say "this file is empty" rather than
 * "couldn't download" (and no retry is attempted: an empty file
 * won't grow). When the metadata size is known the received byte
 * count is cross-checked against it — the final chunk's own size +
 * digest are self-consistent by construction, so they can't catch a
 * truncated stream on the phone side.
 */
import { convertFileSrc } from "@tauri-apps/api/core";
import { appDataDir, BaseDirectory, join } from "@tauri-apps/api/path";
import {
  mkdir,
  readFile,
  remove,
  rename,
  stat,
  writeFile,
} from "@tauri-apps/plugin-fs";
import { setAttachmentLocalPath } from "./db";
import { diag, sanitizeAttachmentId } from "./diag"; // Error log (local-only, see src/lib/diag.ts)
import { sha256Hex } from "./mediaPrep";
import {
  decryptNoteBytes,
  encryptNoteBytes,
  NOTE_ENVELOPE_OVERHEAD_BYTES,
} from "./notesCrypto";
import type { SyncAttachment } from "./types";

/** Raw bytes per chunk, both directions (matches the phone's copy buffer). */
export const ATTACHMENT_CHUNK_BYTES = 64 * 1024;
/** At most this many downloads run at once; the rest queue FIFO. */
const MAX_CONCURRENT_DOWNLOADS = 3;
/** No chunk for this long fails the download as interrupted. */
const STALL_TIMEOUT_MS = 30_000;
/** No `ready` / `done` within this long of the last frame fails the upload. */
const UPLOAD_ACK_TIMEOUT_MS = 30_000;
/**
 * Progress callbacks are throttled to one per download per this long.
 * Every callback is an App-level state update that re-renders the whole
 * thread (and the detail pane's media grid), so per-chunk progress on a
 * media-heavy conversation is a render storm in WebKitGTK — the spinner
 * UI does not need finer precision than this. The final chunk always
 * reports (see `handleChunk`), and completion/failure always fire.
 */
const PROGRESS_THROTTLE_MS = 250;
/** First try + one automatic retry (integrity mismatch or stall). */
const MAX_DOWNLOAD_ATTEMPTS = 2;

// ---------------------------------------------------------------------------
// Base64url (chunk payloads ride as base64url in JSON, no binary frames)
// ---------------------------------------------------------------------------

/** Decode a base64url string to bytes. Throws on malformed input. */
export function base64urlDecode(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLength));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Encode bytes as base64url (no padding). Chunked so a big file never blows the argument stack. */
export function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---------------------------------------------------------------------------
// Cache helpers
// ---------------------------------------------------------------------------

const MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/3gpp": "3gp",
  "audio/amr": "amr",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/webm": "webm",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/html": "html",
  "text/vcard": "vcf",
  "application/zip": "zip",
};

/** File extension for a MIME type — known types from the table, else the sanitized subtype, else `bin`. */
export function extensionForMime(mimeType: string): string {
  const known = MIME_EXTENSIONS[mimeType.toLowerCase()];
  if (known) return known;
  const subtype = mimeType.split("/")[1] ?? "";
  const clean = subtype.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 10);
  return clean.length > 0 ? clean : "bin";
}

/** The relative cache path for an attachment: `attachments/<hub>/<id>.<ext>`. */
export function cacheRelativePath(
  hubId: string,
  attachmentId: string,
  mimeType: string,
): string {
  return `attachments/${hubId}/${attachmentId}.${extensionForMime(mimeType)}`;
}

// ---------------------------------------------------------------------------
// Round 36: note attachments on the shared download manager
// ---------------------------------------------------------------------------

/**
 * Download ids for note attachments are namespaced: `note:<id>`.
 * The note-attachment id space can collide with MMS attachment ids
 * (both are phone Room ids from different tables), so the raw id
 * alone is ambiguous in the downloader's maps and in App's
 * progress/failed sets. The wire request carries the PREFIXED ids
 * on BOTH fields — the phone routes on the `note:` prefix and
 * strips it there (chunk frames echo the prefixed id).
 */
export const NOTE_ATTACHMENT_ID_PREFIX = "note:";

/** True when a download id is a note-attachment transfer. */
export function isNoteAttachmentId(id: string): boolean {
  return id.startsWith(NOTE_ATTACHMENT_ID_PREFIX);
}

/** The namespaced download id for a note attachment's raw id. */
export function noteAttachmentId(rawId: string): string {
  return `${NOTE_ATTACHMENT_ID_PREFIX}${rawId}`;
}

/** The raw note-attachment id a namespaced download id carries. */
export function rawNoteAttachmentId(id: string): string {
  return id.slice(NOTE_ATTACHMENT_ID_PREFIX.length);
}

/**
 * The relative cache path for a note attachment:
 * `attachments/<hub>/note-<id>.<ext>` — a distinct file name (a
 * note attachment and an MMS attachment can share the raw id, so
 * they must not share the file), with a `-` instead of the `:`
 * (a colon is illegal in a Windows file name). The file holds the
 * AES-256-GCM envelope (§3.3), so it is `sizeBytes + 29` bytes.
 */
export function noteCacheRelativePath(
  hubId: string,
  rawId: string,
  mimeType: string,
): string {
  return `attachments/${hubId}/note-${rawId}.${extensionForMime(mimeType)}`;
}

/**
 * Decrypt a cached note-attachment file to a TEMPORARY plaintext
 * file beside it (`<path>.plain`) — video/audio players need a file,
 * not bytes. The caller wipes the temp file when playback closes
 * (`deleteAttachmentFile`) — the plaintext window is transient by
 * design, like the phone's cache-file playback. Images never use
 * this: they decrypt to bytes in memory instead.
 */
export async function decryptNoteFileToTemp(
  localPath: string,
): Promise<string> {
  const envelope = await readCachedFile(localPath);
  const plaintext = await decryptNoteBytes(envelope);
  const tempPath = `${localPath}.plain`;
  await writeVerifiedFile(tempPath, plaintext);
  return tempPath;
}

// ---------------------------------------------------------------------------
// Slice 5: contact avatars on the shared download manager
// ---------------------------------------------------------------------------

/** Download ids for avatars are namespaced: `avatar:<normalized-number>`. */
export const AVATAR_ID_PREFIX = "avatar:";

/** True when a download id is an avatar transfer, not an attachment. */
export function isAvatarId(id: string): boolean {
  return id.startsWith(AVATAR_ID_PREFIX);
}

/** The normalized number an avatar download id carries. */
export function avatarNumber(id: string): string {
  return id.slice(AVATAR_ID_PREFIX.length);
}

/**
 * File extension for avatar bytes, sniffed from the magic — the phone
 * sends no MIME for a contact photo, and the desktop doesn't trust one
 * it wasn't given. JPEG `FF D8`, PNG `89 50`; anything else defaults
 * to `jpg` (the contacts provider serves JPEG thumbnails in practice,
 * and the extension is cosmetic for avatars — they only ever render
 * in an `<img>`, never in the system viewer).
 */
export function extensionForAvatarBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0x89 && bytes[1] === 0x50) {
    return "png";
  }
  return "jpg";
}

/** MIME type for avatar bytes, from the same sniff (the Blob-URL fallback). */
export function mimeForAvatarBytes(bytes: Uint8Array): string {
  return extensionForAvatarBytes(bytes) === "png"
    ? "image/png"
    : "image/jpeg";
}

/**
 * The relative cache path for an avatar:
 * `avatars/<hub>/<sha256hex(normalized-number)>.<ext>`. The file name
 * is a hash, not the number: `+`, `*`, `#` in file names are legal but
 * ugly, and the hash keeps the layout uniform. Without `crypto.subtle`
 * the name falls back to the sanitized number (digits only) — the
 * same number in +1 / no-+1 form then shares one file, which is the
 * same person anyway.
 */
export async function avatarRelativePath(
  hubId: string,
  normalizedNumber: string,
  extension: string,
): Promise<string> {
  const name = await avatarFileName(normalizedNumber);
  return `avatars/${hubId}/${name}.${extension}`;
}

/**
 * The relative cache path for a LOCALLY picked avatar (the detail
 * pane's camera badge): `avatars/<hub>/<hash>.local.jpg`. A different
 * name from the synced photo on purpose — a phone-photo download
 * already in flight when the user picks must not overwrite the local
 * choice (both would land at the same path), and the stale-clear
 * deletes exactly this file when the phone's photo replaces it.
 */
export async function localAvatarRelativePath(
  hubId: string,
  normalizedNumber: string,
): Promise<string> {
  const name = await avatarFileName(normalizedNumber);
  return `avatars/${hubId}/${name}.local.jpg`;
}

/** The hash (or sanitized-number fallback) every avatar file name hangs off. */
async function avatarFileName(normalizedNumber: string): Promise<string> {
  const digest = await sha256Hex(
    new TextEncoder().encode(normalizedNumber),
  );
  return digest ?? (normalizedNumber.replace(/[^0-9]/g, "") || "unknown");
}

/** True when the cached avatar file exists with a non-zero size. */
export async function cachedAvatarOk(relativePath: string): Promise<boolean> {
  try {
    const info = await stat(relativePath, { baseDir: BaseDirectory.AppData });
    return info.size > 0;
  } catch {
    return false;
  }
}

/** Delete one hub's whole avatars dir (the Re-sync wipe path). */
export async function deleteHubAvatars(hubId: string): Promise<void> {
  try {
    await remove(`avatars/${hubId}`, {
      baseDir: BaseDirectory.AppData,
      recursive: true,
    });
  } catch {
    // A missing dir is already wiped — nothing to do.
  }
}

let appDataDirPromise: Promise<string> | null = null;

/** The app data dir, resolved once (every cache path hangs off it). */
function appDataDirCached(): Promise<string> {
  if (!appDataDirPromise) appDataDirPromise = appDataDir();
  return appDataDirPromise;
}

/** Absolute filesystem path for a relative cache path. */
export async function absolutePathFor(relativePath: string): Promise<string> {
  return join(await appDataDirCached(), relativePath);
}

/**
 * Display URL for a cached file: the `asset://` URL the webview loads
 * natively. Whether the asset protocol serves app-data files under the
 * fs-plugin scope on all three platforms is a device check — every
 * media element carries a Blob-URL fallback (`blobDisplayUrlFor`) for
 * when it doesn't.
 *
 * Memoized per path (see the display-URL cache below): the async
 * work (app-data dir + join) runs once per path per session, and a
 * repeat call resolves at once — a remount reuses the URL instead
 * of re-resolving it.
 */
export async function displayUrlFor(relativePath: string): Promise<string> {
  const cached = displayUrlByPath.get(relativePath);
  if (cached !== undefined) {
    touchBlobUrl(relativePath);
    return cached;
  }
  const pending = displayUrlPending.get(relativePath);
  if (pending !== undefined) return pending;
  const resolving = (async () => {
    try {
      const url = convertFileSrc(await absolutePathFor(relativePath));
      displayUrlByPath.set(relativePath, url);
      return url;
    } finally {
      // A rejection clears too — a later mount retries instead of
      // reusing the same failed promise forever.
      displayUrlPending.delete(relativePath);
    }
  })();
  displayUrlPending.set(relativePath, resolving);
  return resolving;
}

// ---------------------------------------------------------------------------
// Display-URL cache
// ---------------------------------------------------------------------------

/**
 * Display URLs cached OUTSIDE component state, keyed by cache path —
 * so leaving a conversation (or switching a media tab) and coming
 * back does not reload every photo. Every media element used to hold
 * its `src` in local state, resolved in a mount effect, with the
 * blob fallback revoked on unmount: each revisit started at null
 * (placeholder flash), re-resolved async, and — on the blob path —
 * re-read the whole file from disk and minted a new blob URL.
 *
 * Two stores, one key:
 * - `displayUrlByPath`: the resolved display URL per path — the
 *   asset URL, or the blob fallback once the asset URL has failed
 *   for that path (an asset failure is per-path and stable, so a
 *   remount goes straight to the blob URL instead of failing again).
 *   Asset URLs are plain strings; they are never evicted.
 * - `displayBlobUrls`: the blob-fallback URLs, insertion-ordered
 *   for LRU eviction — the link-preview image cache's pattern
 *   (`linkPreview.ts`): at the bound the eldest entry is revoked
 *   and dropped (from BOTH maps, so a later mount re-resolves).
 *   Blob URLs are revoked ONLY on eviction, never on unmount.
 */
const MAX_DISPLAY_BLOB_ENTRIES = 64;
const displayUrlByPath = new Map<string, string>();
const displayUrlPending = new Map<string, Promise<string>>();
const displayBlobUrls = new Map<string, string>();
/** In-flight blob fallbacks, so concurrent mounts share one file read. */
const displayBlobPending = new Map<string, Promise<string>>();

/** The cached display URL for a path, if one is already known (sync — a remount's first paint). */
export function cachedDisplayUrl(relativePath: string): string | null {
  const url = displayUrlByPath.get(relativePath);
  if (url === undefined) return null;
  touchBlobUrl(relativePath);
  return url;
}

/** Refresh a blob entry's LRU position (a no-op for asset URLs). */
function touchBlobUrl(relativePath: string): void {
  const blob = displayBlobUrls.get(relativePath);
  if (blob === undefined) return;
  displayBlobUrls.delete(relativePath);
  displayBlobUrls.set(relativePath, blob);
}

/**
 * The Blob-URL fallback for a path whose asset URL didn't serve:
 * the cached bytes as a blob URL, minted once per path and reused
 * by every mount (thread, tile, lightbox) until evicted. Records
 * the blob URL as the path's display URL, so later mounts — and
 * `displayUrlFor` — go straight to it instead of retrying the
 * asset URL. Rejects when the file can't be read (the caller shows
 * its failed state then).
 */
export async function blobDisplayUrlFor(
  relativePath: string,
  mimeType: string,
): Promise<string> {
  const cached = displayBlobUrls.get(relativePath);
  if (cached !== undefined) {
    touchBlobUrl(relativePath);
    return cached;
  }
  const pending = displayBlobPending.get(relativePath);
  if (pending !== undefined) return pending;
  const resolving = (async () => {
    try {
      const bytes = await readCachedFile(relativePath);
      const url = URL.createObjectURL(
        new Blob([bytes as BlobPart], { type: mimeType }),
      );
      if (displayBlobUrls.size >= MAX_DISPLAY_BLOB_ENTRIES) {
        const eldest = displayBlobUrls.keys().next().value;
        if (eldest !== undefined) {
          URL.revokeObjectURL(displayBlobUrls.get(eldest) as string);
          displayBlobUrls.delete(eldest);
          displayUrlByPath.delete(eldest);
        }
      }
      displayBlobUrls.set(relativePath, url);
      displayUrlByPath.set(relativePath, url);
      return url;
    } finally {
      displayBlobPending.delete(relativePath);
    }
  })();
  displayBlobPending.set(relativePath, resolving);
  return resolving;
}

/**
 * True when the cached file is usable. An expected size of 0 means
 * "unknown" — imported attachments carry no size (the system store
 * exposes none), so any non-empty file counts and a 0-byte file is
 * stale, never cached: a 0-byte file is not a playable attachment,
 * and treating it as cached would strand the placeholder on an empty
 * file forever. A known size must match exactly.
 */
export async function cachedFileOk(
  relativePath: string,
  expectedSize: number,
): Promise<boolean> {
  try {
    const info = await stat(relativePath, { baseDir: BaseDirectory.AppData });
    return expectedSize === 0 ? info.size > 0 : info.size === expectedSize;
  } catch {
    return false;
  }
}

/**
 * Write verified bytes to the cache: `<name>.part` first, renamed to
 * the final name only after the write lands — the same `.tmp` + rename
 * shape the phone uses for incoming parts. A crash mid-write leaves a
 * `.part` file the render path ignores.
 */
export async function writeVerifiedFile(
  relativePath: string,
  bytes: Uint8Array,
): Promise<void> {
  const dir = relativePath.slice(0, relativePath.lastIndexOf("/"));
  await mkdir(dir, { baseDir: BaseDirectory.AppData, recursive: true });
  const partPath = `${relativePath}.part`;
  await writeFile(partPath, bytes, { baseDir: BaseDirectory.AppData });
  await rename(partPath, relativePath, {
    oldPathBaseDir: BaseDirectory.AppData,
    newPathBaseDir: BaseDirectory.AppData,
  });
}

/** Delete one hub's whole attachments dir (the Re-sync wipe path). */
export async function deleteHubAttachments(hubId: string): Promise<void> {
  try {
    await remove(`attachments/${hubId}`, {
      baseDir: BaseDirectory.AppData,
      recursive: true,
    });
  } catch {
    // A missing dir is already wiped — nothing to do.
  }
}

/**
 * Round 50 backups — delete the restored note-attachment dir (the
 * Re-sync / forget wipe path: restored rows go with `wipeCache`, so
 * their files go too — otherwise the wipe would orphan them, since
 * the dir belongs to no hub).
 */
export async function deleteRestoredAttachments(): Promise<void> {
  try {
    await remove("attachments/restored", {
      baseDir: BaseDirectory.AppData,
      recursive: true,
    });
  } catch {
    // A missing dir is already wiped — nothing to do.
  }
}

/** Delete one cached file (a local message delete). Missing is fine. */
export async function deleteAttachmentFile(relativePath: string): Promise<void> {
  try {
    await remove(relativePath, { baseDir: BaseDirectory.AppData });
  } catch {
    // Already gone — nothing to do.
  }
}

/** Read a cached file back as bytes (the Blob-URL display fallback). */
export async function readCachedFile(relativePath: string): Promise<Uint8Array> {
  return readFile(relativePath, { baseDir: BaseDirectory.AppData });
}

// ---------------------------------------------------------------------------
// Persistent thumbnail cache (Kristin 2026-12-04: download once onto
// disk, read cached thumbnails thereafter — tab switches and thread
// revisits must not reload full-size originals). Thumbs live under
// attachments/thumbs/v1/, keyed by a hash of the original's cache path (paths are
// stable per attachment; a re-download to a new path mints a new
// thumb). Versioned directory: bump v1 to invalidate wholesale.
// ---------------------------------------------------------------------------

function thumbHash(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Disk path of the persistent thumbnail for a cached original. */
export function thumbnailPathFor(localPath: string): string {
  return `attachments/thumbs/v1/${thumbHash(localPath)}.jpg`;
}

/** Sync peek: the thumb's display URL if already resolved this session. */
export function cachedThumbnailUrl(localPath: string): string | null {
  return cachedDisplayUrl(thumbnailPathFor(localPath));
}

const thumbPending = new Map<string, Promise<string | null>>();
const thumbFailed = new Set<string>();

/**
 * The persistent thumbnail display URL for a cached photo, generating
 * and writing it to disk on first use. JPEG/WebP only (PNG may carry
 * transparency/stickers, GIF animates — those render the original).
 * Null on any failure; the caller renders the original then.
 */
export async function ensurePhotoThumbnail(
  localPath: string,
  mimeType: string,
): Promise<string | null> {
  if (mimeType !== "image/jpeg" && mimeType !== "image/webp") return null;
  const thumbPath = thumbnailPathFor(localPath);
  const known = cachedDisplayUrl(thumbPath);
  if (known !== null) return known;
  if (thumbFailed.has(thumbPath)) return null;
  const pending = thumbPending.get(thumbPath);
  if (pending !== undefined) return pending;
  const job = (async (): Promise<string | null> => {
    try {
      if (await cachedFileOk(thumbPath, 0)) {
        return await displayUrlFor(thumbPath);
      }
      const bytes = await readCachedFile(localPath);
      const blobUrl = URL.createObjectURL(
        new Blob([bytes as BlobPart], { type: mimeType }),
      );
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("thumb decode failed"));
          el.src = blobUrl;
        });
        const scale = Math.min(
          1,
          720 / Math.max(img.naturalWidth, img.naturalHeight, 1),
        );
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext("2d");
        if (ctx === null) return null;
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const jpeg = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/jpeg", 0.82),
        );
        if (jpeg === null) return null;
        await writeVerifiedFile(
          thumbPath,
          new Uint8Array(await jpeg.arrayBuffer()),
        );
        return await displayUrlFor(thumbPath);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    } catch {
      thumbFailed.add(thumbPath);
      return null;
    } finally {
      thumbPending.delete(thumbPath);
    }
  })();
  thumbPending.set(thumbPath, job);
  return job;
}

/** Persist a captured video frame (JPEG bytes) into the thumb cache. */
export async function writeThumbnailBytes(
  key: string,
  jpeg: Uint8Array,
): Promise<string | null> {
  const thumbPath = `attachments/thumbs/v1/${thumbHash(key)}.jpg`;
  try {
    await writeVerifiedFile(thumbPath, jpeg);
    return await displayUrlFor(thumbPath);
  } catch {
    return null;
  }
}

/** The persisted video-frame thumb URL for a key, if it exists on disk. */
export async function persistedThumbnailUrl(
  key: string,
): Promise<string | null> {
  const thumbPath = `attachments/thumbs/v1/${thumbHash(key)}.jpg`;
  const known = cachedDisplayUrl(thumbPath);
  if (known !== null) return known;
  try {
    if (await cachedFileOk(thumbPath, 0)) {
      return await displayUrlFor(thumbPath);
    }
  } catch {
    // No disk cache available (tests/preview) — capture instead.
  }
  return null;
}

// ---------------------------------------------------------------------------
// Download manager
// ---------------------------------------------------------------------------

export interface DownloadCallbacks {
  /** Bytes verified + cached (`localPath: null` clears a stale path). */
  onReady(attachmentId: string, messageId: string, localPath: string | null): void;
  /** Progress, throttled (received bytes vs the metadata total). */
  onProgress(attachmentId: string, receivedBytes: number, totalBytes: number): void;
  /** Failed for good — the placeholder shows tap-to-retry. */
  onFailed(attachmentId: string, messageId: string): void;
  /**
   * A verified transfer of zero bytes: the phone's file is genuinely
   * empty. Not a failure — the UI shows the empty state, not a
   * retry. The id still lands in the failed set internally, so
   * auto-requests (which fire on every render while the file is
   * uncached) don't re-download it in a loop; a manual `retry()`
   * still re-checks, in case the file has grown since.
   */
  onEmpty(attachmentId: string, messageId: string): void;
}

interface KnownDownload {
  hubId: string;
  attachment: SyncAttachment;
  attempts: number;
  /**
   * Round 36: a note attachment — its bytes are encrypted before
   * the cache write, its cache file is `sizeBytes + 29`, and its
   * `local_path` lives in `note_attachments` (the ENGINE persists
   * it via `onReady`, not this manager's `setAttachmentLocalPath`).
   */
  note?: boolean;
}

interface ActiveDownload {
  chunks: Uint8Array[];
  receivedBytes: number;
  stallTimer: number | null;
  lastProgressAt: number;
}

/**
 * Whether a photo tile may (re-)request its download — the wiring gate
 * the detail pane's MediaTile shares between its initial request and
 * its idle retry: the attachment must be a photo (videos wait for a
 * tap — there is no frame to show until the file is on disk), its
 * bytes must be missing, the download must not have failed for good
 * (a failed download waits for an explicit tap-to-retry) nor be
 * already running, the phone must be connected, and the tile must be
 * near the viewport (off-screen tiles request nothing, so opening the
 * tab doesn't queue hundreds of downloads). A queued download has no
 * progress row yet, so `downloading` can't see it — the manager
 * itself dedupes active/queued ids, so a re-fire that races a start
 * is a no-op.
 */
export function shouldRequestPhotoDownload(args: {
  isVideo: boolean;
  downloaded: boolean;
  failed: boolean;
  downloading: boolean;
  isConnected: boolean;
  nearViewport: boolean;
}): boolean {
  return (
    !args.downloaded &&
    !args.failed &&
    !args.downloading &&
    args.isConnected &&
    args.nearViewport
  );
}

/**
 * The download manager: FIFO queue, max 3 concurrent, in-flight /
 * interrupted / failed sets, offset-checked chunk accumulation, size +
 * SHA-256 verification, write-to-`.part` + rename. An interrupted
 * download (socket dropped, or a 30 s stall) re-queues automatically
 * on reconnect (or once, immediately, for a stall — no render pass is
 * triggered by a stall, so waiting for one would strand the
 * placeholder); a failed download (the phone refused, or two bad
 * transfers in a row) waits for an explicit tap-to-retry.
 */
export class AttachmentDownloader {
  private readonly callbacks: DownloadCallbacks;
  private readonly sendRequest: (
    attachmentId: string,
    messageId: string,
  ) => Promise<void>;
  private readonly known = new Map<string, KnownDownload>();
  private readonly active = new Map<string, ActiveDownload>();
  private readonly queued: string[] = [];
  private readonly failed = new Set<string>();
  private readonly interrupted = new Set<string>();
  /**
   * Ids inside the async cache check of `request()`: the guard is set
   * synchronously, before the first await, so two overlapping
   * requests for the same id can't both enqueue (the second would
   * start a second download whose chunks would corrupt the first
   * one's offset-checked accumulator).
   */
  private readonly checking = new Set<string>();

  constructor(
    callbacks: DownloadCallbacks,
    sendRequest: (attachmentId: string, messageId: string) => Promise<void>,
  ) {
    this.callbacks = callbacks;
    this.sendRequest = sendRequest;
  }

  /**
   * Request an attachment's bytes. Dedupes (in-flight / queued /
   * failed are no-ops — failed ones only come back via `retry`), and
   * checks the cache first: a set `local_path` with a file of the
   * expected size means the bytes are already here. A stale path
   * (file gone, or the wrong size) is cleared and the download starts.
   * Avatars (Slice 5) share this path via `requestAvatar`: their
   * cache check is existence + non-zero size (no metadata size is
   * known in advance), and the stale-path clear goes through the
   * `onReady(null)` callback — the engine owns the `contact_phones`
   * write, not this manager. Note attachments (round 36) pass
   * `{ note: true }`: their cache file holds the AES-256-GCM
   * envelope, so the expected size is `sizeBytes + 29`, and the
   * `local_path` write belongs to the engine too (the
   * `note_attachments` table, via `onReady`).
   */
  async request(
    hubId: string,
    attachment: SyncAttachment,
    options?: { note?: boolean },
  ): Promise<void> {
    const id = attachment.id;
    if (this.failed.has(id)) return;
    if (
      this.active.has(id) ||
      this.queued.includes(id) ||
      this.checking.has(id)
    ) {
      return;
    }
    this.checking.add(id);
    try {
      this.interrupted.delete(id);
      const previous = this.known.get(id);
      this.known.set(id, {
        hubId,
        attachment,
        attempts: previous?.attempts ?? 0,
        ...(options?.note ? { note: true } : {}),
      });
      if (attachment.localPath) {
        const cached = isAvatarId(id)
          ? await cachedAvatarOk(attachment.localPath)
          : await cachedFileOk(
              attachment.localPath,
              options?.note && attachment.sizeBytes > 0
                ? attachment.sizeBytes + NOTE_ENVELOPE_OVERHEAD_BYTES
                : attachment.sizeBytes,
            );
        if (cached) return;
        // Stale path: clear it (React re-renders the placeholder /
        // initials) and fall through to the download. The stale file
        // itself is deleted too — a 0-byte or wrong-size file must
        // not linger on disk masquerading as a download if the
        // re-download then fails. Avatars skip the attachments-table
        // write — there is no row for them. Note attachments skip it
        // too — their row is in `note_attachments`, and the engine
        // clears it via `onReady(null)`.
        await deleteAttachmentFile(attachment.localPath);
        if (!isAvatarId(id) && !options?.note) {
          await setAttachmentLocalPath(id, null).catch(() => {});
        }
        this.callbacks.onReady(id, attachment.messageId, null);
      }
      if (this.active.has(id) || this.queued.includes(id)) return;
      this.queued.push(id);
      this.pump();
    } finally {
      this.checking.delete(id);
    }
  }

  /**
   * Request one contact photo (Slice 5, lazy/on-render). The download
   * is the shared manager with a namespaced id — same queue, same
   * 3-concurrent cap, same verification — and the response frames are
   * the Slice 4 `attachment_chunk` / `attachment_error` frames with
   * that id. `currentLocalPath` is the directory's stored path for
   * the number (null until downloaded): a current file short-circuits
   * here, a stale one is cleared and re-downloaded.
   */
  async requestAvatar(
    hubId: string,
    normalizedNumber: string,
    currentLocalPath: string | null,
  ): Promise<void> {
    await this.request(hubId, {
      id: `${AVATAR_ID_PREFIX}${normalizedNumber}`,
      // Avatars have no message — the membership guard doesn't apply.
      messageId: "",
      mimeType: "application/octet-stream",
      fileName: null,
      // No metadata size: the final chunk's count is authoritative.
      sizeBytes: 0,
      width: null,
      height: null,
      durationMs: null,
      localPath: currentLocalPath,
    });
  }

  /**
   * Un-fail a download WITHOUT re-queueing it (the next render-time
   * request starts it again). For avatars: a contact change (a new
   * photo version, a re-granted permission) is a fresh start for a
   * refused avatar — the render pass re-requests it, and a still-
   * refused one fails silently again instead of storming.
   */
  clearFailed(attachmentId: string): void {
    if (!this.failed.has(attachmentId)) return;
    this.failed.delete(attachmentId);
    const entry = this.known.get(attachmentId);
    if (entry) entry.attempts = 0;
  }

  /** Tap-to-retry a failed download. Unknown ids are no-ops. */
  retry(attachmentId: string): void {
    if (!this.failed.has(attachmentId)) return;
    const entry = this.known.get(attachmentId);
    if (!entry) return;
    this.failed.delete(attachmentId);
    // A manual retry gets its own automatic retry, like a fresh request.
    entry.attempts = 0;
    this.queued.push(attachmentId);
    this.pump();
  }

  /** One `attachment_chunk` frame. Unknown ids are late chunks — ignored. */
  async handleChunk(
    attachmentId: string,
    offset: number,
    dataBase64url: string,
    final: boolean,
    sha256?: string,
    sizeBytes?: number,
  ): Promise<void> {
    const state = this.active.get(attachmentId);
    const entry = this.known.get(attachmentId);
    if (!state || !entry) return;
    // Chunks are sequential per attachment — a gap is a protocol error.
    if (offset !== state.receivedBytes) {
      this.failDownload(attachmentId, false);
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64urlDecode(dataBase64url);
    } catch {
      this.failDownload(attachmentId, false);
      return;
    }
    state.chunks.push(bytes);
    state.receivedBytes += bytes.length;
    this.resetStallTimer(attachmentId, state);
    const now = Date.now();
    if (final || now - state.lastProgressAt >= PROGRESS_THROTTLE_MS) {
      state.lastProgressAt = now;
      this.callbacks.onProgress(
        attachmentId,
        state.receivedBytes,
        entry.attachment.sizeBytes,
      );
    }
    if (final) {
      await this.finish(attachmentId, sha256, sizeBytes);
    }
  }

  /** One `attachment_error` frame: the phone refused — no auto-retry. */
  handleError(attachmentId: string): void {
    const index = this.queued.indexOf(attachmentId);
    if (index !== -1) this.queued.splice(index, 1);
    if (!this.active.has(attachmentId) && index === -1) return;
    this.failDownload(attachmentId, false);
  }

  /** The socket dropped: in-flight + queued downloads become interrupted. */
  handleDisconnect(): void {
    for (const [id, state] of this.active) {
      this.clearStallTimer(state);
      this.interrupted.add(id);
    }
    for (const id of this.queued) this.interrupted.add(id);
    this.active.clear();
    this.queued.length = 0;
  }

  /** Reconnected: re-queue everything the drop interrupted. */
  handleReconnect(): void {
    if (this.interrupted.size === 0) return;
    for (const id of this.interrupted) {
      if (this.known.has(id)) this.queued.push(id);
    }
    this.interrupted.clear();
    this.pump();
  }

  /**
   * Forget one attachment entirely (its message was deleted): a
   * queued/active download stops, late chunks find no state and are
   * ignored, and the failed/interrupted marks go with it — nothing
   * re-queues a deleted message's media on reconnect.
   */
  cancelDownload(attachmentId: string): void {
    const state = this.active.get(attachmentId);
    if (state !== undefined) {
      this.clearStallTimer(state);
      this.active.delete(attachmentId);
    }
    const index = this.queued.indexOf(attachmentId);
    if (index !== -1) this.queued.splice(index, 1);
    this.known.delete(attachmentId);
    this.failed.delete(attachmentId);
    this.interrupted.delete(attachmentId);
    this.pump();
  }

  /** Drop all transfer state (the Re-sync wipe — the rows are gone too). */
  reset(): void {
    for (const state of this.active.values()) this.clearStallTimer(state);
    this.active.clear();
    this.queued.length = 0;
    this.failed.clear();
    this.interrupted.clear();
    this.known.clear();
  }

  private pump(): void {
    while (this.active.size < MAX_CONCURRENT_DOWNLOADS && this.queued.length > 0) {
      const id = this.queued.shift() as string;
      const entry = this.known.get(id);
      if (!entry) continue;
      const state: ActiveDownload = {
        chunks: [],
        receivedBytes: 0,
        stallTimer: null,
        lastProgressAt: 0,
      };
      this.active.set(id, state);
      this.resetStallTimer(id, state);
      // TEMP-DIAG: the id is sanitized — avatar ids carry a number.
      diag("info", `download started ${sanitizeAttachmentId(id)}`);
      // A failed invoke means the session dropped between the render
      // and the send — the download becomes interrupted, and the
      // reconnect re-queues it.
      this.sendRequest(id, entry.attachment.messageId).catch(() => {
        if (!this.active.has(id)) return;
        this.clearStallTimer(state);
        this.active.delete(id);
        this.interrupted.add(id);
        this.pump();
      });
    }
  }

  private async finish(
    attachmentId: string,
    sha256: string | undefined,
    sizeBytes: number | undefined,
  ): Promise<void> {
    const state = this.active.get(attachmentId);
    const entry = this.known.get(attachmentId);
    if (!state || !entry) return;
    this.clearStallTimer(state);
    this.active.delete(attachmentId);
    const total = state.receivedBytes;
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of state.chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    // Verify size first (the final chunk's count is authoritative),
    // then SHA-256 when the phone sent a digest and this webview can
    // hash — without `crypto.subtle` the size check is the whole
    // verification (a device check).
    let verified = sizeBytes === undefined || bytes.length === sizeBytes;
    if (verified && sha256 !== undefined) {
      const digest = await sha256Hex(bytes);
      if (digest !== null && digest !== sha256) verified = false;
    }
    // A verified empty transfer means the phone's file is genuinely
    // empty (its bytes are gone from the phone's store) — that is a
    // fact about the file, not a failed download, so it reports
    // `onEmpty` (the UI shows the empty state) instead of failing
    // and auto-retrying: an empty file won't grow on retry. The id
    // still lands in the failed set so auto-requests don't loop
    // re-downloading it; a manual retry still re-checks.
    if (verified && bytes.length === 0) {
      this.failed.add(attachmentId);
      this.callbacks.onEmpty(attachmentId, entry.attachment.messageId);
      this.pump();
      return;
    }
    // When the metadata size is known (non-zero — imported
    // attachments carry 0, "unknown"), the received count must match
    // it: the final chunk's size + digest only prove the transfer
    // wasn't corrupted in flight, not that the phone sent the whole
    // file — a truncated stream is self-consistent too.
    if (
      verified &&
      entry.attachment.sizeBytes > 0 &&
      bytes.length !== entry.attachment.sizeBytes
    ) {
      verified = false;
    }
    if (!verified) {
      this.retryOrFail(attachmentId);
      return;
    }
    // Avatars: the path is the hashed name under `avatars/<hub>/`,
    // with the extension sniffed from the bytes — and the
    // `contact_phones` write belongs to the engine (via `onReady`),
    // not to this manager. Attachments keep the MIME-based path and
    // the `local_path` write here. Note attachments (round 36): the
    // bytes are encrypted before the write (plaintext crosses the
    // link, ciphertext rests on disk), the path is the distinct
    // `note-<id>` name, and the `local_path` write belongs to the
    // engine (the `note_attachments` table, via `onReady`).
    const relativePath = isAvatarId(attachmentId)
      ? await avatarRelativePath(
          entry.hubId,
          avatarNumber(attachmentId),
          extensionForAvatarBytes(bytes),
        )
      : entry.note
        ? noteCacheRelativePath(
            entry.hubId,
            rawNoteAttachmentId(attachmentId),
            entry.attachment.mimeType,
          )
        : cacheRelativePath(
            entry.hubId,
            attachmentId,
            entry.attachment.mimeType,
          );
    try {
      const toWrite = entry.note ? await encryptNoteBytes(bytes) : bytes;
      await writeVerifiedFile(relativePath, toWrite);
      if (!isAvatarId(attachmentId) && !entry.note) {
        await setAttachmentLocalPath(attachmentId, relativePath);
      }
    } catch {
      // A disk error won't heal on retry — fail, tap-to-retry
      // (attachments) or silent initials (avatars — the engine
      // ignores avatar failures).
      this.failed.add(attachmentId);
      this.callbacks.onFailed(attachmentId, entry.attachment.messageId);
      this.pump();
      return;
    }
    this.callbacks.onReady(
      attachmentId,
      entry.attachment.messageId,
      relativePath,
    );
    this.pump();
  }

  /** A bad transfer: one automatic retry, then failed (tap-to-retry). */
  private retryOrFail(attachmentId: string): void {
    const entry = this.known.get(attachmentId);
    if (!entry) return;
    entry.attempts += 1;
    if (entry.attempts < MAX_DOWNLOAD_ATTEMPTS) {
      this.queued.push(attachmentId);
      this.pump();
      return;
    }
    this.failed.add(attachmentId);
    this.callbacks.onFailed(attachmentId, entry.attachment.messageId);
    this.pump();
  }

  /** Fail a download: interrupted (silent, auto re-queue) or failed (tap-to-retry). */
  private failDownload(attachmentId: string, interrupted: boolean): void {
    const state = this.active.get(attachmentId);
    const entry = this.known.get(attachmentId);
    if (state) this.clearStallTimer(state);
    this.active.delete(attachmentId);
    const index = this.queued.indexOf(attachmentId);
    if (index !== -1) this.queued.splice(index, 1);
    if (!entry) return;
    if (interrupted) {
      this.interrupted.add(attachmentId);
    } else {
      this.failed.add(attachmentId);
      this.callbacks.onFailed(attachmentId, entry.attachment.messageId);
    }
    this.pump();
  }

  private resetStallTimer(id: string, state: ActiveDownload): void {
    this.clearStallTimer(state);
    state.stallTimer = window.setTimeout(() => {
      // A stall is an interruption, not a refusal — one automatic
      // retry now (no render pass is triggered by a stall, so waiting
      // for one would strand the placeholder), then failed.
      if (!this.active.has(id)) return;
      this.clearStallTimer(state);
      this.active.delete(id);
      this.retryOrFail(id);
    }, STALL_TIMEOUT_MS);
  }

  private clearStallTimer(state: ActiveDownload): void {
    if (state.stallTimer !== null) {
      window.clearTimeout(state.stallTimer);
      state.stallTimer = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Upload manager
// ---------------------------------------------------------------------------

/** An upload failure, carrying the wire code so the send can report it. */
export class UploadError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "UploadError";
    this.code = code;
  }
}

export interface UploadInvoke {
  start(
    clientMessageId: string,
    index: number,
    mimeType: string,
    fileName: string | null,
    sizeBytes: number,
    sha256: string,
  ): Promise<void>;
  chunk(
    clientMessageId: string,
    index: number,
    offset: number,
    dataBase64url: string,
    final: boolean,
  ): Promise<void>;
}

interface PendingUpload {
  phase: "ready" | "done";
  resolve: () => void;
  reject: (err: UploadError) => void;
  timer: number | null;
}

/**
 * The upload manager: start → chunks → done orchestration per
 * attachment, sequential. The caller awaits `upload()`; the acks
 * (`attachment_upload_ready` / `attachment_upload_done` /
 * `attachment_upload_error`) arrive via the sync dispatch and resolve
 * the pending wait. A disconnect fails every pending upload at once
 * (the send fails with it — Slice 3 rule, no offline outbox).
 */
export class AttachmentUploader {
  private readonly invoke: UploadInvoke;
  private readonly pending = new Map<string, PendingUpload>();

  constructor(invoke: UploadInvoke) {
    this.invoke = invoke;
  }

  /**
   * Upload one prepared file: start (awaits `ready`), stream the 64 KiB
   * chunks (no per-chunk ack — TCP is the flow control), await `done`.
   * Throws `UploadError` on a phone refusal, a timeout, or a dropped
   * session.
   */
  async upload(
    clientMessageId: string,
    index: number,
    bytes: Uint8Array,
    mimeType: string,
    fileName: string | null,
  ): Promise<void> {
    const digest = await sha256Hex(bytes);
    if (digest === null) {
      throw new UploadError(
        "internal",
        "This device can't verify uploads — sending media needs SHA-256 support.",
      );
    }
    const key = `${clientMessageId}:${index}`;
    const entry: PendingUpload = {
      phase: "ready",
      resolve: () => {},
      reject: () => {},
      timer: null,
    };
    this.pending.set(key, entry);
    try {
      const readyWait = this.waitFor(entry);
      try {
        await this.invoke.start(
          clientMessageId,
          index,
          mimeType,
          fileName,
          bytes.length,
          digest,
        );
      } catch (err) {
        throw new UploadError(
          "not_connected",
          err instanceof Error ? err.message : "Couldn't reach your phone.",
        );
      }
      await readyWait;
      entry.phase = "done";
      const doneWait = this.waitFor(entry);
      // An empty file still sends one final (empty) chunk — the phone
      // waits for `final` before it verifies.
      const chunkCount = Math.max(
        1,
        Math.ceil(bytes.length / ATTACHMENT_CHUNK_BYTES),
      );
      try {
        for (let i = 0; i < chunkCount; i++) {
          const offset = i * ATTACHMENT_CHUNK_BYTES;
          const slice = bytes.subarray(
            offset,
            Math.min(offset + ATTACHMENT_CHUNK_BYTES, bytes.length),
          );
          await this.invoke.chunk(
            clientMessageId,
            index,
            offset,
            base64urlEncode(slice),
            i === chunkCount - 1,
          );
        }
      } catch (err) {
        throw new UploadError(
          "not_connected",
          err instanceof Error ? err.message : "Couldn't reach your phone.",
        );
      }
      await doneWait;
    } finally {
      this.clearTimer(entry);
      this.pending.delete(key);
    }
  }

  /** One `attachment_upload_ready` frame. */
  handleReady(clientMessageId: string, index: number): void {
    const entry = this.pending.get(`${clientMessageId}:${index}`);
    if (entry && entry.phase === "ready") entry.resolve();
  }

  /** One `attachment_upload_done` frame. */
  handleDone(clientMessageId: string, index: number): void {
    const entry = this.pending.get(`${clientMessageId}:${index}`);
    if (entry && entry.phase === "done") entry.resolve();
  }

  /** One `attachment_upload_error` frame: the phone refused this upload. */
  handleError(
    clientMessageId: string,
    index: number,
    code: string,
    message: string,
  ): void {
    const entry = this.pending.get(`${clientMessageId}:${index}`);
    if (entry) entry.reject(new UploadError(code, message));
  }

  /** The socket dropped: every pending upload fails at once. */
  failAllPending(): void {
    for (const entry of this.pending.values()) {
      entry.reject(
        new UploadError("not_connected", "Couldn't reach your phone."),
      );
    }
    this.pending.clear();
  }

  private waitFor(entry: PendingUpload): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      entry.resolve = () => {
        this.clearTimer(entry);
        resolve();
      };
      entry.reject = (err) => {
        this.clearTimer(entry);
        reject(err);
      };
      entry.timer = window.setTimeout(() => {
        entry.timer = null;
        reject(
          new UploadError(
            "timeout",
            "Your phone didn't answer the upload in time.",
          ),
        );
      }, UPLOAD_ACK_TIMEOUT_MS);
    });
  }

  private clearTimer(entry: PendingUpload): void {
    if (entry.timer !== null) {
      window.clearTimeout(entry.timer);
      entry.timer = null;
    }
  }
}
