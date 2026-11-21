/**
 * The on-disk cache for link-preview (Open Graph) images, keyed by
 * image URL — the desktop mirror of mobile's `LinkPreviewImageCache`
 * (round 33). The preview metadata was already cached per process
 * (`linkPreview.ts`), and the session blob cache (`imageCache`) made
 * re-entry instant — but after a restart every preview image
 * downloaded again. This cache downloads each image once, stores it
 * under the SHA-256 of its URL in `link_previews/` under the app
 * data dir (a sibling of `attachments/` and `avatars/`), and serves
 * the file from then on — no revalidation, no expiry, just a bounded
 * directory.
 *
 * Mirrors mobile exactly on: SHA-256-of-URL keys (extensionless —
 * the bytes are served as a Blob, so no extension is needed and the
 * browser sniffs the image type from the magic bytes), temp-file +
 * rename on write (a killed process never leaves a truncated image
 * under the cache key), the caps (100 files / 50 MB, 8 MB per
 * image), prune-on-write, and fail-soft everywhere (a cache failure
 * never breaks the card — the caller falls back to the remote URL).
 *
 * One deliberate divergence: mobile touches a file on read
 * (`setLastModified`), so its eviction is true LRU. The Tauri fs
 * plugin has no utime/touch API, so eviction here is by mtime —
 * which is the download time, i.e. least-recently-downloaded first.
 * In practice the difference is negligible (the 100-file cap is
 * generous and the session blob cache serves repeats), and a
 * rewrite-to-touch would cost a full file write per view.
 *
 * Local-only: this module does no network — the caller
 * (`linkPreview.ts`) fetches the bytes with the same timeouts and
 * UA as the preview fetcher and hands them to `storePreviewImage`.
 * A failed download stores nothing, so the next mount retries.
 */
import { BaseDirectory } from "@tauri-apps/api/path";
import {
  mkdir,
  readDir,
  readFile,
  remove,
  rename,
  stat,
  writeFile,
} from "@tauri-apps/plugin-fs";
import { sha256Hex } from "./mediaPrep";

/** App-data dir for the cached images (see the module comment). */
export const LINK_PREVIEW_IMAGE_CACHE_DIR = "link_previews";

/** How many preview images the cache keeps (mobile's `MAX_FILES`). */
export const MAX_PREVIEW_IMAGE_CACHE_FILES = 100;

/** How many bytes of preview images the cache keeps (mobile's `MAX_BYTES`). */
export const MAX_PREVIEW_IMAGE_CACHE_BYTES = 50 * 1024 * 1024;

/** The largest single image the cache accepts (mobile's `MAX_IMAGE_BYTES`). */
export const MAX_PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;

/** Temp-file suffix for the write-then-rename (mobile's `TMP_SUFFIX`). */
const TMP_SUFFIX = ".tmp";

/**
 * The cache key for `url`: the SHA-256 of the trimmed URL, lowercase
 * hex — the file name, extensionless (mobile's `sha256Hex`). `null`
 * when Web Crypto is unavailable, which the caller treats as "no
 * cache" (fail-soft, never a throw).
 */
export async function previewImageCacheKey(url: string): Promise<string | null> {
  const clean = url.trim();
  return sha256Hex(new TextEncoder().encode(clean));
}

/** The app-data-relative path of the cached file for `key`. */
function filePathForKey(key: string): string {
  return `${LINK_PREVIEW_IMAGE_CACHE_DIR}/${key}`;
}

/**
 * The cached bytes for `url`, or `null` when missing, empty, or on
 * any failure (no network involved — a miss just means the caller
 * fetches from the network and stores the result).
 */
export async function readPreviewImage(url: string): Promise<Uint8Array | null> {
  try {
    const key = await previewImageCacheKey(url);
    if (key === null) return null;
    const bytes = await readFile(filePathForKey(key), {
      baseDir: BaseDirectory.AppData,
    });
    return bytes.length === 0 ? null : bytes;
  } catch {
    return null;
  }
}

/**
 * Stores `bytes` under `url`'s key (temp file + rename), then
 * prunes. Skips empty and oversized images (mobile's download
 * returns null for those, so nothing is cached). Never throws —
 * a storage failure just means the next mount re-downloads.
 */
export async function storePreviewImage(
  url: string,
  bytes: Uint8Array,
): Promise<void> {
  try {
    if (bytes.length === 0 || bytes.length > MAX_PREVIEW_IMAGE_BYTES) return;
    const key = await previewImageCacheKey(url);
    if (key === null) return;
    await mkdir(LINK_PREVIEW_IMAGE_CACHE_DIR, {
      baseDir: BaseDirectory.AppData,
      recursive: true,
    });
    const filePath = filePathForKey(key);
    const tmpPath = `${filePath}${TMP_SUFFIX}`;
    await writeFile(tmpPath, bytes, { baseDir: BaseDirectory.AppData });
    try {
      await rename(tmpPath, filePath, {
        oldPathBaseDir: BaseDirectory.AppData,
        newPathBaseDir: BaseDirectory.AppData,
      });
    } catch {
      // A failed rename leaves the temp file behind — remove it so
      // it never accumulates (the remove itself is fail-soft).
      await remove(tmpPath, { baseDir: BaseDirectory.AppData }).catch(
        () => undefined,
      );
      return;
    }
    await prunePreviewImageCache();
  } catch {
    // Fail-soft: the image just isn't cached.
  }
}

/**
 * Evicts the least-recently-downloaded files (mtime ascending —
 * see the module comment on why this isn't a true LRU touch) while
 * the cache is over its caps. Temp files are neither counted nor
 * evicted (a crashed write's `.tmp` is inert, and the next store
 * for that key overwrites it). Never throws. The caps are
 * parameters so tests can exercise eviction with small numbers
 * (mobile's class takes them as constructor params for the same
 * reason); production always uses the defaults.
 */
export async function prunePreviewImageCache(options?: {
  maxFiles?: number;
  maxBytes?: number;
}): Promise<void> {
  const maxFiles = options?.maxFiles ?? MAX_PREVIEW_IMAGE_CACHE_FILES;
  const maxBytes = options?.maxBytes ?? MAX_PREVIEW_IMAGE_CACHE_BYTES;
  try {
    const entries = await readDir(LINK_PREVIEW_IMAGE_CACHE_DIR, {
      baseDir: BaseDirectory.AppData,
    });
    const files = entries.filter(
      (entry) => entry.isFile && !entry.name.endsWith(TMP_SUFFIX),
    );
    // A missing dir (or an unreadable one) reads as an empty cache.
    const infos = await Promise.all(
      files.map(async (entry) => {
        try {
          const info = await stat(
            `${LINK_PREVIEW_IMAGE_CACHE_DIR}/${entry.name}`,
            { baseDir: BaseDirectory.AppData },
          );
          return {
            name: entry.name,
            size: info.size,
            mtime: info.mtime instanceof Date ? info.mtime.getTime() : 0,
          };
        } catch {
          // An unreadable file is skipped, not evicted — deleting
          // what can't be measured would be guessing.
          return null;
        }
      }),
    );
    const measured = infos.filter(
      (info): info is { name: string; size: number; mtime: number } =>
        info !== null,
    );
    measured.sort((a, b) => a.mtime - b.mtime);
    let total = measured.reduce((sum, file) => sum + file.size, 0);
    let count = measured.length;
    for (const file of measured) {
      if (count <= maxFiles && total <= maxBytes) break;
      total -= file.size;
      count -= 1;
      await remove(`${LINK_PREVIEW_IMAGE_CACHE_DIR}/${file.name}`, {
        baseDir: BaseDirectory.AppData,
      }).catch(() => undefined);
    }
  } catch {
    // Fail-soft: an unprunable cache just keeps growing until the
    // next successful prune.
  }
}
