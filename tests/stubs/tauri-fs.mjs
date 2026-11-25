/**
 * Stub for `@tauri-apps/plugin-fs`: the real node fs, rooted at the
 * test's temp dir (see root.mjs). Only the surface `attachments.ts`,
 * `notificationAvatar.ts`, `linkPreviewImageCache.ts` and
 * `calendarEvent.ts` use is implemented; `baseDir` is accepted and
 * ignored — there is one root. Missing files throw, like the real
 * plugin. `stat` returns the real `FileInfo` shape (`size` + `mtime`
 * as a Date + the kind flags); `readDir` returns the real `DirEntry`
 * shape (`name` + kind flags, no `path`).
 */
import { mkdir as nodeMkdir, readFile as nodeReadFile, readdir as nodeReaddir, rename as nodeRename, rm, stat as nodeStat, writeFile as nodeWriteFile } from "node:fs/promises";
import { join } from "node:path";
import { fsRoot } from "./root.mjs";

function resolvePath(relativePath) {
  return join(fsRoot(), relativePath);
}

export async function exists(relativePath) {
  try {
    await nodeStat(resolvePath(relativePath));
    return true;
  } catch {
    return false;
  }
}

export async function mkdir(relativePath, options) {
  await nodeMkdir(resolvePath(relativePath), {
    recursive: options?.recursive ?? false,
  });
}

export async function readDir(relativePath) {
  const entries = await nodeReaddir(resolvePath(relativePath), {
    withFileTypes: true,
  });
  return entries.map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
    isFile: entry.isFile(),
    isSymlink: entry.isSymbolicLink(),
  }));
}

export async function readFile(relativePath) {
  const buf = await nodeReadFile(resolvePath(relativePath));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export async function remove(relativePath, options) {
  await rm(resolvePath(relativePath), {
    recursive: options?.recursive ?? false,
    force: true,
  });
}

export async function rename(oldPath, newPath) {
  await nodeRename(resolvePath(oldPath), resolvePath(newPath));
}

export async function stat(relativePath) {
  const info = await nodeStat(resolvePath(relativePath));
  return {
    isFile: info.isFile(),
    isDirectory: info.isDirectory(),
    isSymlink: info.isSymbolicLink(),
    size: info.size,
    mtime: new Date(info.mtimeMs),
    atime: new Date(info.atimeMs),
    birthtime: new Date(info.birthtimeMs),
  };
}

export async function writeFile(relativePath, bytes) {
  await nodeWriteFile(resolvePath(relativePath), bytes);
}

export async function writeTextFile(relativePath, contents) {
  await nodeWriteFile(resolvePath(relativePath), contents, "utf8");
}
