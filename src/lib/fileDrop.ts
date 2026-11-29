/**
 * Round 62, item 15 — file drops via Tauri's drag-drop events.
 *
 * Round 57 added drag-and-drop as a plain DOM drop (`onDrop` on the
 * thread pane), but it never fired: Tauri's drag-drop handler is
 * ENABLED by default (`dragDropEnabled`, default true — see the
 * vendored config schema), so Tauri claims every file drop at the
 * window level and emits a `DragDropEvent` instead, and the webview
 * never sees a DOM `drop` at all, on any platform. Disabling the
 * handler would not save the DOM path on Kristin's machine either:
 * WebKitGTK 2.50.3+ (the CVE-2025-13947 workaround, WebKit bug
 * 323277) hands a page no dropped file's contents — `dataTransfer`
 * holds `files=0` and only `text/uri-list` — so the DOM gate
 * (`dragCarriesFiles`, "Files" only) never matches there either.
 *
 * So the drop comes in through `getCurrentWindow().onDragDropEvent`
 * (ThreadView) with real OS paths, and each path is read back
 * through the `read_dropped_file` Rust command — the same shape as
 * the contact-avatar picker's `read_picked_photo`: a dedicated
 * command (not the fs plugin, which is scoped to $APPDATA and
 * cannot read outside it), the same 25 MB cap, bytes as base64url.
 * The path comes from the user's own drag onto the window, so
 * reading it is user-authorized by construction — exactly the
 * `read_picked_photo` reasoning. The bytes become real `File`
 * objects here, so the drop takes the identical staged-attachment
 * path as the picker and the paste (the same `splitPastedFiles`
 * split, the same `stageFiles` staging, the same send path).
 *
 * Pure helpers are covered by `tests/fileDrop.test.ts`; the
 * `invoke` call is answered by the test stub (`setInvokeImpl`).
 */
import { invoke } from "@tauri-apps/api/core";
import { base64urlDecode } from "./attachments";

/** Extension → MIME for dropped paths. Only types the composer can
 * stage meaningfully: images split to the "photo" kind (the
 * `image/` prefix is what `splitPastedFiles` keys on), everything
 * else stages as a plain file. Unknown extensions fall through to
 * `application/octet-stream`, which stages as a file. */
const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  pdf: "application/pdf",
  txt: "text/plain",
  zip: "application/zip",
};

/** The MIME type for a dropped path, inferred from its extension
 * (case-insensitive). A path with no extension — or a hidden file
 * like `.gitignore`, whose "extension" is its whole name and matches
 * nothing — reads as a generic binary file. */
export function mimeTypeForDroppedPath(path: string): string {
  const dot = path.lastIndexOf(".");
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (dot <= slash) return "application/octet-stream";
  const ext = path.slice(dot + 1).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

/** The file name for a dropped path: the basename after the last
 * `/` or `\` (either separator — the drag can come from a Windows
 * path too). A path with no name at all (a bare `/`, a trailing
 * separator) falls back to `dropped-file`. */
export function fileNameForDroppedPath(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const name = slash === -1 ? trimmed : trimmed.slice(slash + 1);
  return name === "" ? "dropped-file" : name;
}

/**
 * Read one dropped path into a `File`, through the
 * `read_dropped_file` Rust command (bytes as base64url, 25 MB cap —
 * see `src-tauri/src/lib.rs`). Rejects when the file cannot be read
 * (gone, a directory, over the cap); the caller counts the failure
 * instead of failing the whole drop.
 */
export async function readDroppedFile(path: string): Promise<File> {
  const base64url = await invoke<string>("read_dropped_file", { path });
  const bytes = base64urlDecode(base64url);
  return new File([bytes as BlobPart], fileNameForDroppedPath(path), {
    type: mimeTypeForDroppedPath(path),
  });
}

/**
 * Read every dropped path into `File`s. Unreadable paths are
 * counted in `failed`, not thrown — one bad file must not drop the
 * rest of the drag. The order of `files` follows the drop order.
 */
export async function droppedPathsToFiles(paths: readonly string[]): Promise<{
  files: File[];
  failed: number;
}> {
  const files: File[] = [];
  let failed = 0;
  for (const path of paths) {
    try {
      files.push(await readDroppedFile(path));
    } catch {
      failed++;
    }
  }
  return { files, failed };
}
