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
import { mkdir, remove, writeFile } from "@tauri-apps/plugin-fs";
import { displayUrlFor } from "./attachments";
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
 * The display URL for a stored background image (an `asset://` URL,
 * memoized per path by `displayUrlFor`). Null when the path cannot
 * be resolved (the caller falls back to no background).
 */
export async function chatBackgroundImageUrl(
  relativePath: string,
): Promise<string | null> {
  try {
    return await displayUrlFor(relativePath);
  } catch {
    return null;
  }
}
