/**
 * Sticker pack store, Round B (desktop) — persistence + the local
 * pack list the picker renders.
 *
 * Layout: `<appData>/attachments/sticker_packs/<pack_id>/<file>`
 * plus one `index.json` beside the pack dirs (metadata + the
 * removed-synced tombstones). The `attachments/` root is deliberate:
 * the fs-plugin capability scope and the Rust `save_cached_file`
 * command already cover `attachments/**`, so packs need no new
 * scope and pack export (Share) reuses the save-as copy. Pack dirs
 * are NOT hub-scoped — a pack installed on this desktop is this
 * desktop's, like a pack installed on the phone is the phone's;
 * phone-synced packs merge in by id (see `mergeSyncedPacks`).
 *
 * The store is a module singleton with subscribers (the picker, the
 * pack view): the sync engine feeds phone snapshots/chunks in, the
 * install flow feeds parsed packs in, and every change notifies.
 * Pure logic (validation, manifest, merge rules) lives in
 * `stickerPacks.ts`; this file is IO only.
 *
 * SYNC PROTOCOL CONTRACT (phone counterpart needed — packs do not
 * sync yet; mobile Round A is per-device):
 * - Phone → desktop `sticker_packs` {packs:[{id,title,author,
 *   cover_file,created_at,stickers:[{file,emoji,size_bytes,sha256}]}]}
 *   — the full set, after every sync and on any phone-side pack
 *   change (install/remove). Metadata only.
 * - Desktop → phone `sticker_pack_file_request` {pack_id,file} —
 *   one per file the desktop is missing (or whose sha256 differs).
 * - Phone → desktop `sticker_pack_file_chunk` {pack_id,file,offset,
 *   data_base64url,final,sha256?,size_bytes?} — 64 KiB raw chunks,
 *   the attachment_chunk shape; or `sticker_pack_file_error`
 *   {pack_id,file,code,message}.
 * Desktop-installed packs do NOT upload to the phone in this round
 * (no desktop→phone pack protocol yet); removing a phone-synced
 * pack here is local-only (tombstone) and does not remove it on
 * the phone.
 */
import { BaseDirectory } from "@tauri-apps/api/path";
import {
  exists,
  mkdir,
  readFile,
  remove,
  writeFile,
} from "@tauri-apps/plugin-fs";
import { base64urlDecode } from "./attachments";
import {
  buildZip,
  isSafePackComponent,
  manifestForPack,
  mergeSyncedPacks,
  relayManifestBytes,
  sha256HexOf,
  orderStickerPacks,
  type ParsedStickerPack,
  type StickerPackFileChunk,
  type StickerPackMeta,
  type SyncedStickerPack,
} from "./stickerPacks";

const PACKS_ROOT = "attachments/sticker_packs";
const INDEX_PATH = `${PACKS_ROOT}/index.json`;

interface PackIndex {
  version: 1;
  packs: StickerPackMeta[];
  removedSyncedIds: string[];
  /** Manual drag order (pack ids); empty/absent = alphabetical. */
  packOrder?: string[];
}

let index: PackIndex | null = null;
let loadPromise: Promise<PackIndex> | null = null;
const listeners = new Set<() => void>();
/** Blob display URLs by `<packId>/<file>`, minted once per session. */
const displayUrls = new Map<string, string>();
/** In-flight synced-file assemblies by `<packId>/<file>`. */
const chunkBuffers = new Map<string, Uint8Array[]>();

function packDir(packId: string): string {
  return `${PACKS_ROOT}/${packId}`;
}

export function stickerFilePath(packId: string, file: string): string {
  return `${packDir(packId)}/${file}`;
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to pack-list changes. Returns the unsubscribe. */
export function subscribeStickerPacks(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function loadIndex(): Promise<PackIndex> {
  if (index !== null) return index;
  if (loadPromise !== null) return loadPromise;
  loadPromise = (async () => {
    let loaded: PackIndex = { version: 1, packs: [], removedSyncedIds: [] };
    try {
      const bytes = await readFile(INDEX_PATH, {
        baseDir: BaseDirectory.AppData,
      });
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (typeof parsed === "object" && parsed !== null) {
        const raw = parsed as Record<string, unknown>;
        if (Array.isArray(raw.packs)) {
          loaded = {
            version: 1,
            packs: raw.packs.filter(isStoredPack),
            removedSyncedIds: Array.isArray(raw.removedSyncedIds)
              ? raw.removedSyncedIds.filter(
                  (id): id is string => typeof id === "string",
                )
              : [],
            packOrder: Array.isArray(raw.packOrder)
              ? raw.packOrder.filter(
                  (id): id is string => typeof id === "string",
                )
              : [],
          };
        }
      }
    } catch {
      // No index yet (first run) or unreadable — start empty; the
      // next install/sync rewrites it.
    }
    index = loaded;
    return loaded;
  })();
  return loadPromise;
}

function isStoredPack(value: unknown): value is StickerPackMeta {
  if (typeof value !== "object" || value === null) return false;
  const pack = value as Record<string, unknown>;
  return (
    typeof pack.id === "string" &&
    isSafePackComponent(pack.id) &&
    typeof pack.title === "string" &&
    typeof pack.coverFile === "string" &&
    Array.isArray(pack.items) &&
    pack.items.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>).file === "string" &&
        isSafePackComponent((item as Record<string, unknown>).file as string),
    )
  );
}

async function saveIndex(): Promise<void> {
  if (index === null) return;
  await mkdir(PACKS_ROOT, { baseDir: BaseDirectory.AppData, recursive: true });
  await writeFile(
    INDEX_PATH,
    new TextEncoder().encode(JSON.stringify(index)),
    { baseDir: BaseDirectory.AppData },
  );
}

/** Every installed pack in display order (manual order wins). */
export async function listStickerPacks(): Promise<StickerPackMeta[]> {
  const loaded = await loadIndex();
  return orderStickerPacks(loaded.packs, loaded.packOrder ?? []);
}

/** The current list without loading (empty until the first load lands). */
export function cachedStickerPacks(): StickerPackMeta[] {
  return index === null ? [] : orderStickerPacks(index.packs, index.packOrder ?? []);
}

/** True once the user has drag-reordered packs on this desktop. */
export function hasManualPackOrder(): boolean {
  return (index?.packOrder?.length ?? 0) > 0;
}

/** Persist a manual pack order (mobile's drag reorder, per-device). */
export async function reorderStickerPacks(ids: string[]): Promise<void> {
  const loaded = await loadIndex();
  loaded.packOrder = ids.filter((id) =>
    loaded.packs.some((pack) => pack.id === id),
  );
  await saveIndex();
  notify();
}

/**
 * Rename a pack locally. A phone-synced pack keeps the local name
 * until the next phone snapshot overwrites it (mobile's rule for
 * linked devices).
 */
export async function renameStickerPack(
  packId: string,
  title: string,
): Promise<void> {
  const trimmed = title.trim();
  if (trimmed === "") return;
  const loaded = await loadIndex();
  const pack = loaded.packs.find((p) => p.id === packId);
  if (pack === undefined || pack.title === trimmed) return;
  loaded.packs = loaded.packs.map((p) =>
    p.id === packId ? { ...p, title: trimmed } : p,
  );
  await saveIndex();
  notify();
}

export type InstallPackResult = "installed" | "already_installed";

/**
 * Install a validated pack: files first, then the index entry — a
 * crash between them leaves an orphan dir no list references, never
 * a listed pack with missing stickers. An id already installed
 * (the same Signal link twice) reports `already_installed` and
 * writes nothing.
 */
export async function installStickerPack(
  parsed: ParsedStickerPack,
): Promise<InstallPackResult> {
  const loaded = await loadIndex();
  if (loaded.packs.some((pack) => pack.id === parsed.meta.id)) {
    return "already_installed";
  }
  const dir = packDir(parsed.meta.id);
  await mkdir(dir, { baseDir: BaseDirectory.AppData, recursive: true });
  for (const [file, bytes] of parsed.files) {
    await writeFile(`${dir}/${file}`, bytes, {
      baseDir: BaseDirectory.AppData,
    });
  }
  loaded.packs = [...loaded.packs, parsed.meta];
  // Installing a pack the user once removed from the synced set
  // clears its tombstone — it is a deliberate local install now.
  loaded.removedSyncedIds = loaded.removedSyncedIds.filter(
    (id) => id !== parsed.meta.id,
  );
  await saveIndex();
  notify();
  return "installed";
}

/**
 * Remove a pack from this desktop. A phone-synced pack leaves a
 * tombstone so the next snapshot does not resurrect it; the pack
 * stays on the phone (removal does not sync back in this round).
 */
export async function removeStickerPack(packId: string): Promise<void> {
  const loaded = await loadIndex();
  const pack = loaded.packs.find((p) => p.id === packId);
  if (pack === undefined) return;
  loaded.packs = loaded.packs.filter((p) => p.id !== packId);
  loaded.packOrder = (loaded.packOrder ?? []).filter((id) => id !== packId);
  if (pack.source === "phone" && !loaded.removedSyncedIds.includes(packId)) {
    loaded.removedSyncedIds = [...loaded.removedSyncedIds, packId];
  }
  await saveIndex();
  for (const item of pack.items) {
    const key = `${packId}/${item.file}`;
    const url = displayUrls.get(key);
    if (url !== undefined) {
      URL.revokeObjectURL(url);
      displayUrls.delete(key);
    }
  }
  try {
    await remove(packDir(packId), {
      baseDir: BaseDirectory.AppData,
      recursive: true,
    });
  } catch {
    // Already gone — the index is the authority either way.
  }
  notify();
}

/** One sticker's bytes from the store; null when missing. */
export async function readStickerBytes(
  packId: string,
  file: string,
): Promise<Uint8Array | null> {
  if (!isSafePackComponent(packId) || !isSafePackComponent(file)) return null;
  try {
    return await readFile(stickerFilePath(packId, file), {
      baseDir: BaseDirectory.AppData,
    });
  } catch {
    return null;
  }
}

/**
 * A Blob display URL for one sticker image (webp/png — animated
 * formats animate natively in the webview `<img>`; a `.tgs` renders
 * through lottie-web from bytes instead, never this URL). Minted
 * once per session and reused by every mount.
 */
export async function stickerDisplayUrl(
  packId: string,
  file: string,
  mimeType: string,
): Promise<string | null> {
  const key = `${packId}/${file}`;
  const cached = displayUrls.get(key);
  if (cached !== undefined) return cached;
  const bytes = await readStickerBytes(packId, file);
  if (bytes === null) return null;
  const url = URL.createObjectURL(
    new Blob([bytes as BlobPart], { type: mimeType }),
  );
  displayUrls.set(key, url);
  return url;
}

/**
 * Build the pack's export zip (manifest.json + sticker files — the
 * same shape the phone exports) under the packs root and return
 * its relative path, for the save-as copy (`save_cached_file`
 * accepts `attachments/**` sources). Null when a file is missing.
 */
export async function exportStickerPackZip(
  packId: string,
): Promise<string | null> {
  const loaded = await loadIndex();
  const pack = loaded.packs.find((p) => p.id === packId);
  if (pack === undefined) return null;
  const entries = new Map<string, Uint8Array>();
  entries.set("manifest.json", relayManifestBytes(manifestForPack(pack)));
  for (const item of pack.items) {
    const bytes = await readStickerBytes(packId, item.file);
    if (bytes === null) return null;
    entries.set(item.file, bytes);
  }
  const safeTitle =
    pack.title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "stickers";
  const relativePath = `${PACKS_ROOT}/exports/${safeTitle}.zip`;
  await mkdir(`${PACKS_ROOT}/exports`, {
    baseDir: BaseDirectory.AppData,
    recursive: true,
  });
  await writeFile(relativePath, buildZip(entries), {
    baseDir: BaseDirectory.AppData,
  });
  return relativePath;
}

// ---------------------------------------------------------------------------
// Phone-synced packs
// ---------------------------------------------------------------------------

/**
 * Merge a phone snapshot; returns the files the desktop still
 * needs (missing on disk, or present with a different sha256 than
 * the snapshot claims) for the engine to request one by one.
 */
export async function applySyncedStickerPacks(
  snapshot: SyncedStickerPack[],
): Promise<{ packId: string; file: string }[]> {
  const loaded = await loadIndex();
  const { packs, removedPackIds } = mergeSyncedPacks(
    loaded.packs,
    loaded.removedSyncedIds,
    snapshot,
  );
  loaded.packs = packs;
  await saveIndex();
  for (const packId of removedPackIds) {
    try {
      await remove(packDir(packId), {
        baseDir: BaseDirectory.AppData,
        recursive: true,
      });
    } catch {
      // Already gone.
    }
  }
  notify();
  const missing: { packId: string; file: string }[] = [];
  for (const pack of packs) {
    if (pack.source !== "phone") continue;
    for (const item of pack.items) {
      if (await stickerFileNeedsFetch(pack.id, item.file, item.sha256)) {
        missing.push({ packId: pack.id, file: item.file });
      }
    }
  }
  return missing;
}

async function stickerFileNeedsFetch(
  packId: string,
  file: string,
  sha256: string | undefined,
): Promise<boolean> {
  const path = stickerFilePath(packId, file);
  try {
    const present = await exists(path, { baseDir: BaseDirectory.AppData });
    if (!present) return true;
  } catch {
    return true;
  }
  if (sha256 === undefined) return false;
  const bytes = await readStickerBytes(packId, file);
  if (bytes === null) return true;
  const digest = await sha256HexOf(bytes);
  return digest !== null && digest !== sha256.toLowerCase();
}

/**
 * One `sticker_pack_file_chunk`: append in offset order, verify
 * size + sha256 on the final chunk, then write the file. A gap or
 * a mismatch discards the assembly (the next snapshot re-requests).
 */
export async function applyStickerPackFileChunk(
  chunk: StickerPackFileChunk,
): Promise<void> {
  const key = `${chunk.packId}/${chunk.file}`;
  let parts = chunkBuffers.get(key);
  if (chunk.offset === 0 || parts === undefined) {
    parts = [];
    chunkBuffers.set(key, parts);
  }
  const received = parts.reduce((sum, part) => sum + part.length, 0);
  if (chunk.offset !== received) {
    chunkBuffers.delete(key);
    return;
  }
  let data: Uint8Array;
  try {
    data = base64urlDecode(chunk.dataBase64url);
  } catch {
    chunkBuffers.delete(key);
    return;
  }
  parts.push(data);
  if (!chunk.final) return;
  chunkBuffers.delete(key);
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  if (chunk.sizeBytes !== undefined && chunk.sizeBytes !== total) return;
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  if (chunk.sha256 !== undefined) {
    const digest = await sha256HexOf(bytes);
    if (digest !== null && digest !== chunk.sha256.toLowerCase()) return;
  }
  const loaded = await loadIndex();
  const pack = loaded.packs.find((p) => p.id === chunk.packId);
  if (pack === undefined || !pack.items.some((item) => item.file === chunk.file)) {
    return;
  }
  await mkdir(packDir(chunk.packId), {
    baseDir: BaseDirectory.AppData,
    recursive: true,
  });
  await writeFile(stickerFilePath(chunk.packId, chunk.file), bytes, {
    baseDir: BaseDirectory.AppData,
  });
  // A re-fetched file replaces the cached display URL.
  const stale = displayUrls.get(key);
  if (stale !== undefined) {
    URL.revokeObjectURL(stale);
    displayUrls.delete(key);
  }
  notify();
}
