/**
 * Chat-background image files (round 71, item 15 — covered by
 * `tests/chatBackgroundFiles.test.ts`).
 *
 * The image bytes live in the app data dir, `chat_backgrounds/
 * <conversationId>.jpg` — one file per conversation, written by the
 * fs plugin (same pattern as the avatar / link-preview caches).
 * localStorage (`chatBackground.ts`) holds only the `file:<path>`
 * reference, never the bytes.
 *
 * The fs-plugin scopes for `chat_backgrounds/**` (write, mkdir,
 * remove) live in `src-tauri/capabilities/default.json`, mirroring
 * the `avatars/**` entries — without them the writes fail at
 * runtime (a missing scope is NOT a build error, so this is a
 * device-verified step: pick an image, reopen the thread, confirm
 * the background is still there).
 */
import { BaseDirectory } from "@tauri-apps/api/path";
import { exists, mkdir, remove, writeFile } from "@tauri-apps/plugin-fs";
import {
  blobDisplayUrlFor,
  cachedDisplayUrl,
  displayUrlFor,
} from "./attachments";
import {
  CHAT_BACKGROUND_DIR,
  chatBackgroundRelativePath,
} from "./chatBackground";

/**
 * Save background image bytes for one conversation (already
 * downscaled — see `downscaleBackgroundImage` in chatBackground.ts).
 * Returns the relative path to store, or null when the write failed
 * (the caller keeps the old background then).
 */
export async function saveChatBackgroundImage(
  conversationId: string,
  bytes: Uint8Array,
): Promise<string | null> {
  try {
    await mkdir(CHAT_BACKGROUND_DIR, {
      baseDir: BaseDirectory.AppData,
      recursive: true,
    });
    const relativePath = chatBackgroundRelativePath(conversationId);
    await writeFile(relativePath, bytes, { baseDir: BaseDirectory.AppData });
    return relativePath;
  } catch {
    return null;
  }
}

/**
 * Delete one conversation's background image file (when the
 * background is cleared or replaced). Fail-soft — a missing file
 * is already gone.
 */
export async function deleteChatBackgroundFile(
  relativePath: string,
): Promise<void> {
  try {
    await remove(relativePath, { baseDir: BaseDirectory.AppData });
  } catch {
    // Already gone — nothing to do.
  }
}

/**
 * True when a stored background image file is present — or when the
 * check itself fails (a denied scope, a transient disk error), so
 * the caller NEVER clears a good background on an unknown result.
 * False only when the file is confirmed absent: a dangling store
 * reference (an older build that stored a path without writing the
 * file, or a file deleted outside the app). The caller uses it to
 * self-heal a dangling entry — distinct from a URL-probe failure,
 * which can be transient (the asset protocol not serving the file
 * yet) and must never clobber the store.
 */
export async function chatBackgroundFileExists(
  relativePath: string,
): Promise<boolean> {
  try {
    return await exists(relativePath, { baseDir: BaseDirectory.AppData });
  } catch {
    return true;
  }
}

/**
 * Probe whether a URL actually loads (a `new Image()` load test).
 * A CSS `background-image` fails SILENTLY — there is no `onerror`
 * — so the background URL is verified before it is handed to a
 * background. Resolves false on any load error, or on a load that
 * never settles within the timeout. In a non-DOM environment (the
 * node tests) there is no `Image` — the asset URL is assumed to
 * load, so the node tests keep asserting the asset URL.
 */
function preloadImage(url: string): Promise<boolean> {
  if (typeof Image === "undefined") return Promise.resolve(true);
  return new Promise((resolve) => {
    const img = new Image();
    const done = (ok: boolean) => {
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 5000);
    img.onload = () => done(true);
    img.onerror = () => done(false);
    img.src = url;
  });
}

/**
 * The display URL for a stored background image.
 *
 * The `asset://` URL is preferred (the webview loads it natively,
 * no file read) — but whether the asset protocol serves app-data
 * files is a device check, and a CSS `background-image` fails
 * SILENTLY when it doesn't (no `onerror`). So the asset URL is
 * preloaded with a JS `Image` first: when it loads, the asset URL
 * is used; when it doesn't, the Blob-URL fallback
 * (`blobDisplayUrlFor`, backgrounds are downscaled JPEGs) is used
 * instead — the same fallback every media element carries, which
 * is why message images and avatars show while a background
 * picture never did. A path that already fell back to a blob URL
 * keeps it (the fallback is recorded as the path's display URL, so
 * a remount goes straight to the blob). Null when the file cannot
 * be read at all (the caller falls back to no background).
 *
 * `probe` is injectable for the node tests (the real preload needs
 * a DOM `Image`); callers pass nothing.
 */
export async function chatBackgroundImageUrl(
  relativePath: string,
  probe: (url: string) => Promise<boolean> = preloadImage,
): Promise<string | null> {
  try {
    const cached = cachedDisplayUrl(relativePath);
    if (cached !== null && cached.startsWith("blob:")) return cached;
    let assetUrl: string;
    try {
      assetUrl = await displayUrlFor(relativePath);
    } catch {
      assetUrl = "";
    }
    if (assetUrl === "") {
      return await blobDisplayUrlFor(relativePath, "image/jpeg");
    }
    if (assetUrl.startsWith("blob:")) return assetUrl;
    if (await probe(assetUrl)) return assetUrl;
    return await blobDisplayUrlFor(relativePath, "image/jpeg");
  } catch {
    return null;
  }
}
