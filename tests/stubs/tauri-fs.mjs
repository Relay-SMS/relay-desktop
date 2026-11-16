/**
 * Stub for `@tauri-apps/plugin-fs`: the real node fs, rooted at the
 * test's temp dir (see root.mjs). Only the surface `attachments.ts`
 * uses is implemented; `baseDir` is accepted and ignored — there is
 * one root. Missing files throw, like the real plugin.
 */
import { mkdir as nodeMkdir, readFile as nodeReadFile, rename as nodeRename, rm, stat as nodeStat, writeFile as nodeWriteFile } from "node:fs/promises";
import { join } from "node:path";
import { fsRoot } from "./root.mjs";

function resolvePath(relativePath) {
  return join(fsRoot(), relativePath);
}

export async function mkdir(relativePath, options) {
  await nodeMkdir(resolvePath(relativePath), {
    recursive: options?.recursive ?? false,
  });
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
  return { size: info.size };
}

export async function writeFile(relativePath, bytes) {
  await nodeWriteFile(resolvePath(relativePath), bytes);
}
