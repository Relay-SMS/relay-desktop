/**
 * Sticker packs, Round B (desktop) — the pure pack logic: the Relay
 * pack manifest (the SAME format the phone writes, so a pack exported
 * on either side imports on the other), per-sticker validation,
 * ZIP read/write, pack-link classification, the Signal pack
 * cryptography + manifest protobuf, and the phone→desktop pack-sync
 * wire shapes.
 *
 * No Tauri imports here: persistence lives in `stickerPackStore.ts`,
 * the install UI glue (file dialogs, canvas normalization, the CDN
 * fetch) in `stickerPackImport.ts`. Everything in this file runs in
 * plain node for the unit tests (`tests/stickerPacks.test.ts`).
 *
 * Format contract (shared with mobile, Round A):
 *   manifest.json: {"format":"relay-sticker-pack","version":1,
 *     "id":"<uuid or signal pack_id>","title":"…","author":"…",
 *     "cover":"0.webp","stickers":[{"file":"0.webp","emoji":"😂"}]}
 * Limits: ≤200 stickers, ≤300 KB each, longest side exactly 512px,
 * transparent background — except Signal-link imports, which may
 * carry opaque stickers (ZIP / own-image imports keep the
 * transparency rule). Desktop additionally accepts animated
 * stickers the phone's Round A rejected as static-only: animated
 * WebP, APNG (a `.png` with an acTL chunk), and Telegram `.tgs`
 * (gzipped Lottie JSON, rendered with lottie-web). `.webm` stickers
 * are NOT accepted (paused on both sides).
 */
import { pngDimensions, webpDimensions } from "./stickers.ts";

export const STICKER_PACK_FORMAT = "relay-sticker-pack";
export const STICKER_PACK_VERSION = 1;
export const MAX_STICKERS_PER_PACK = 200;
export const MAX_STICKER_BYTES = 300 * 1024;
export const STICKER_SIDE_PX = 512;
/** Whole-pack download cap: 200 stickers × 300 KB, with headroom. */
export const MAX_PACK_DOWNLOAD_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STICKER_EMOJI = "😀";
/** Suggested pack sources listed in the install flow (mobile's list). */
export const SUGGESTED_STICKER_SOURCES: string[] = [
  "https://signalstickers.org/",
  "https://mssgs-stickers.com/",
  "https://stickers.cloud/en",
  "https://z.tools/t/telegram-stickers-downloader",
  "https://emojipedia.org/stickers",
];

export type StickerFormat = "webp" | "png" | "tgs";
export type StickerPackSource = "imported" | "received" | "phone";

export interface StickerPackItemMeta {
  /** File name inside the pack dir, e.g. `0.webp`. Never a path. */
  file: string;
  /** The single emoji mapped to this sticker. */
  emoji: string;
  sizeBytes: number;
  /** Hex SHA-256 of the file, when known (synced packs carry it). */
  sha256?: string;
}

export interface StickerPackMeta {
  /** UUID at import, or the Signal pack_id (hex) — the dedup key. */
  id: string;
  title: string;
  author: string | null;
  coverFile: string;
  source: StickerPackSource;
  createdAt: number;
  items: StickerPackItemMeta[];
}

/** A validated pack ready to install: metadata + bytes by file name. */
export interface ParsedStickerPack {
  meta: StickerPackMeta;
  files: Map<string, Uint8Array>;
  /**
   * True when the pack itself carried no name and `meta.title` was
   * derived instead (from the zip file name, or the generic
   * fallback): the import UI offers that title in an editable
   * name field before installing. A pack with its own name
   * (Relay / Signal manifest title) installs as-is, no prompt.
   */
  titleIsDerived?: boolean;
}

export type PackImportErrorCode =
  | "invalid"
  | "empty"
  | "too_many"
  | "no_valid"
  | "too_large"
  | "not_transparent"
  | "bad_dimensions"
  | "unsupported"
  | "download_failed"
  | "decrypt_failed"
  | "io";

/** User-facing words for an import failure (mobile's strings). */
export function packImportErrorMessage(code: PackImportErrorCode): string {
  switch (code) {
    case "invalid":
      return "That doesn't look like a sticker pack.";
    case "empty":
      return "This pack has no stickers.";
    case "too_many":
      return `This pack has more than ${MAX_STICKERS_PER_PACK} stickers.`;
    case "no_valid":
      return "No usable stickers were found.";
    case "too_large":
      return "A sticker in this pack is larger than 300 KB.";
    case "not_transparent":
      return "A sticker in this pack doesn't have a transparent background.";
    case "bad_dimensions":
      return "A sticker in this pack isn't 512px on its longest side.";
    case "unsupported":
      return "A sticker in this pack isn't WebP, PNG or TGS.";
    case "download_failed":
      return "This pack couldn't be downloaded. Check your connection and try again.";
    case "decrypt_failed":
      return "This Signal pack couldn't be opened. The link may be wrong or expired.";
    case "io":
      return "Something went wrong adding this pack.";
  }
}

export type AssembleResult =
  | { ok: true; pack: ParsedStickerPack }
  | { ok: false; code: PackImportErrorCode };

/**
 * Optional rescue for a static raster sticker that fails only on
 * size/dimensions: scale to 512px on the longest side and re-encode
 * under the cap (the canvas implementation lives in
 * `stickerPackImport.ts`; mobile does the same on-device). Returns
 * the normalized bytes + their format, or null when it cannot help.
 * Never called for animated stickers — flattening one to rescue it
 * would silently kill the animation.
 */
export type StickerNormalizer = (
  bytes: Uint8Array,
  format: StickerFormat,
) => Promise<{ bytes: Uint8Array; format: StickerFormat } | null>;

/** Title of the built-in Relay pack's picker section. */
export const BUILT_IN_RELAY_PACK_TITLE = "Relay";

/** Pack-title order in the picker: alphabetical, case-insensitive. */
export function compareStickerPackTitles(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

/** Packs in picker order: alphabetical by title (case-insensitive). */
export function sortStickerPacks<T extends { title: string }>(
  packs: readonly T[],
): T[] {
  return [...packs].sort((a, b) => compareStickerPackTitles(a.title, b.title));
}

/**
 * Packs in display order: a manual drag order (pack ids, mobile's
 * reorder) wins for the packs it names; packs it doesn't name
 * (newly installed) follow alphabetically until reordered.
 */
export function orderStickerPacks<T extends { id: string; title: string }>(
  packs: readonly T[],
  orderIds: readonly string[],
): T[] {
  if (orderIds.length === 0) return sortStickerPacks(packs);
  const rank = new Map(orderIds.map((id, i) => [id, i]));
  return [...packs].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return compareStickerPackTitles(a.title, b.title);
  });
}

/** One picker section: the built-in Relay pack, or an installed pack. */
export type StickerPackSection<T> =
  | { kind: "built-in"; title: string }
  | { kind: "pack"; title: string; pack: T };

/**
 * Picker sections in display order: alphabetical by title with the
 * built-in Relay pack sorted in among the installed packs (mobile's
 * order — a "Custom" pack sits above "Relay"), never pinned first.
 * `includeBuiltIn` is false when search filters the Relay stickers
 * out entirely.
 */
export function stickerPackSections<T extends { title: string }>(
  packs: readonly T[],
  includeBuiltIn = true,
  manualOrder = false,
): StickerPackSection<T>[] {
  const packSections = packs.map((pack) => ({
    kind: "pack" as const,
    title: pack.title,
    pack,
  }));
  if (!manualOrder) {
    const sections: StickerPackSection<T>[] = [
      ...(includeBuiltIn
        ? [{ kind: "built-in" as const, title: BUILT_IN_RELAY_PACK_TITLE }]
        : []),
      ...packSections,
    ];
    return sections.sort((a, b) => compareStickerPackTitles(a.title, b.title));
  }
  // Manual order overrides alphabetical for installed packs; the
  // built-in Relay section still slots in by title (mobile).
  if (!includeBuiltIn) return packSections;
  const at = packSections.findIndex(
    (section) =>
      compareStickerPackTitles(BUILT_IN_RELAY_PACK_TITLE, section.title) < 0,
  );
  const builtIn = { kind: "built-in" as const, title: BUILT_IN_RELAY_PACK_TITLE };
  return at === -1
    ? [...packSections, builtIn]
    : [...packSections.slice(0, at), builtIn, ...packSections.slice(at)];
}

/** The MIME type a sticker file sends/renders as. */
export function stickerMimeType(file: string): string {
  const ext = fileExtension(file);
  if (ext === "webp") return "image/webp";
  if (ext === "tgs") return "application/x-tgsticker";
  return "image/png";
}

export function fileExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/**
 * The send-time file name: always `sticker-<stem>.<ext>` (the prefix
 * desktop sticker detection, the Photos tab and the phone's staging
 * all match on). An input already carrying the prefix is never
 * doubled. Mirrors mobile's `stickerSendFileName`.
 */
export function stickerSendFileName(fileName: string, forcePng = false): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const dot = base.lastIndexOf(".");
  const stem = (dot > 0 ? base.slice(0, dot) : base).replace(/^sticker-/, "");
  const ext = forcePng ? "png" : fileExtension(base) || "png";
  return `sticker-${stem || "sticker"}.${ext}`;
}

// ---------------------------------------------------------------------------
// Per-sticker validation (headers only — no pixel decode)
// ---------------------------------------------------------------------------

export interface StickerImageInfo {
  format: StickerFormat;
  width: number;
  height: number;
  hasAlpha: boolean;
  animated: boolean;
}

/** Detect the sticker format from magic bytes; null for anything else. */
export function detectStickerFormat(bytes: Uint8Array): StickerFormat | null {
  if (
    bytes.length >= 12 &&
    asciiAt(bytes, 0, "RIFF") &&
    asciiAt(bytes, 8, "WEBP")
  ) {
    return "webp";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "png";
  }
  // .tgs is gzipped Lottie JSON.
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return "tgs";
  }
  return null;
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** WebP header facts: canvas size, alpha flag, animation flag. */
export function webpInfo(
  bytes: Uint8Array,
): { width: number; height: number; hasAlpha: boolean; animated: boolean } | null {
  return webpDimensions(bytes);
}

/** True when a PNG carries an acTL chunk (it is an APNG). */
export function pngIsAnimated(bytes: Uint8Array): boolean {
  let pos = 8;
  for (let scanned = 0; scanned < 64; scanned++) {
    if (pos + 8 > bytes.length) return false;
    const length =
      (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    if (length < 0) return false;
    const type = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7],
    );
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
    if (pos + 12 + length > bytes.length) return false;
    pos += 12 + length;
  }
  return false;
}

/** Gunzip bytes (`.tgs` payloads, deflate ZIP entries share the path). */
export async function gunzip(bytes: Uint8Array): Promise<Uint8Array | null> {
  return inflate(bytes, "gzip");
}

async function inflate(
  bytes: Uint8Array,
  format: "gzip" | "deflate-raw",
): Promise<Uint8Array | null> {
  try {
    const stream = new DecompressionStream(format);
    const writer = stream.writable.getWriter();
    void writer.write(bytes as BufferSource).catch(() => {});
    void writer.close().catch(() => {});
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = stream.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.length;
        // A hostile payload must not balloon in memory.
        if (total > MAX_PACK_DOWNLOAD_BYTES) return null;
      }
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Parse a `.tgs` payload: gzipped Lottie JSON. Returns the animation
 * object + its canvas size, or null when it is not a Lottie file.
 */
export async function parseTgs(
  bytes: Uint8Array,
): Promise<{ animation: Record<string, unknown>; width: number; height: number } | null> {
  const json = await gunzip(bytes);
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(json));
    if (typeof parsed !== "object" || parsed === null) return null;
    const animation = parsed as Record<string, unknown>;
    const width = animation.w;
    const height = animation.h;
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      width <= 0 ||
      height <= 0 ||
      !Array.isArray(animation.layers)
    ) {
      return null;
    }
    return { animation, width, height };
  } catch {
    return null;
  }
}

/** Header facts for one sticker's bytes; null when unreadable/foreign. */
export async function stickerImageInfo(
  bytes: Uint8Array,
): Promise<StickerImageInfo | null> {
  const format = detectStickerFormat(bytes);
  if (format === null) return null;
  if (format === "png") {
    const dims = pngDimensions(bytes);
    if (dims === null) return null;
    return {
      format,
      width: dims.width,
      height: dims.height,
      hasAlpha: dims.hasAlpha,
      animated: pngIsAnimated(bytes),
    };
  }
  if (format === "webp") {
    const info = webpInfo(bytes);
    if (info === null) return null;
    return { format, ...info };
  }
  const tgs = await parseTgs(bytes);
  if (tgs === null) return null;
  // Lottie vectors carry their own transparency; there is no opaque
  // background to reject.
  return {
    format,
    width: tgs.width,
    height: tgs.height,
    hasAlpha: true,
    animated: true,
  };
}

/**
 * Validate one sticker against the pack spec. Returns the failing
 * rule's code, or null when the sticker is installable. Order
 * matches mobile: format → size → dimensions → transparency.
 * `.tgs` is vector: its canvas may be under 512 (it scales), never
 * over.
 *
 * `allowOpaque` waives only the transparency rule, and only the
 * Signal-link import sets it (mobile's rule): ZIP and own-image
 * imports keep requiring a transparent header.
 */
export async function validateStickerImage(
  bytes: Uint8Array,
  options: { allowOpaque?: boolean } = {},
): Promise<PackImportErrorCode | null> {
  const info = await stickerImageInfo(bytes);
  if (info === null) return "unsupported";
  if (bytes.length > MAX_STICKER_BYTES) return "too_large";
  const longest = Math.max(info.width, info.height);
  const shortest = Math.min(info.width, info.height);
  if (info.format === "tgs") {
    if (longest > STICKER_SIDE_PX || shortest <= 0) return "bad_dimensions";
  } else if (longest !== STICKER_SIDE_PX || shortest > STICKER_SIDE_PX) {
    return "bad_dimensions";
  }
  if (!info.hasAlpha && !options.allowOpaque) return "not_transparent";
  return null;
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface RelayPackManifest {
  format: string;
  version: number;
  id?: string | null;
  title: string;
  author?: string | null;
  cover?: string | null;
  stickers: { file: string; emoji: string }[];
}

/** Parse a `manifest.json`; null when it is not valid JSON / shape. */
export function parseRelayManifest(bytes: Uint8Array): RelayPackManifest | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed !== "object" || parsed === null) return null;
    const m = parsed as Record<string, unknown>;
    if (typeof m.title !== "string" || !Array.isArray(m.stickers)) return null;
    const stickers: { file: string; emoji: string }[] = [];
    for (const entry of m.stickers) {
      if (typeof entry !== "object" || entry === null) return null;
      const s = entry as Record<string, unknown>;
      if (typeof s.file !== "string" || typeof s.emoji !== "string") return null;
      stickers.push({ file: s.file, emoji: s.emoji });
    }
    return {
      format: typeof m.format === "string" ? m.format : "",
      version: typeof m.version === "number" ? m.version : 0,
      id: typeof m.id === "string" ? m.id : null,
      title: m.title,
      author: typeof m.author === "string" ? m.author : null,
      cover: typeof m.cover === "string" ? m.cover : null,
      stickers,
    };
  } catch {
    return null;
  }
}

export function relayManifestBytes(manifest: RelayPackManifest): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(manifest));
}

/** A pack id / file name safe to use as one path component. */
export function isSafePackComponent(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 128 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    name !== "." &&
    name !== ".." &&
    !name.startsWith(".")
  );
}

// ---------------------------------------------------------------------------
// Assembling packs (zip / loose images / Signal download)
// ---------------------------------------------------------------------------

interface CandidateSticker {
  file: string;
  emoji: string;
  bytes: Uint8Array;
}

/**
 * Validate every candidate (normalizing static rasters that fail
 * only on size/dimensions when a normalizer is supplied), then build
 * the installable pack. The first sticker that cannot be made valid
 * rejects the whole pack — never a half-installed pack.
 */
async function validateAndAssemble(
  meta: Omit<StickerPackMeta, "items" | "coverFile"> & { coverFile?: string },
  candidates: CandidateSticker[],
  normalize?: StickerNormalizer,
  options: { allowOpaque?: boolean; titleIsDerived?: boolean } = {},
): Promise<AssembleResult> {
  if (candidates.length === 0) return { ok: false, code: "empty" };
  if (candidates.length > MAX_STICKERS_PER_PACK) {
    return { ok: false, code: "too_many" };
  }
  const files = new Map<string, Uint8Array>();
  const items: StickerPackItemMeta[] = [];
  const renames = new Map<string, string>();
  for (const candidate of candidates) {
    if (!isSafePackComponent(candidate.file)) {
      return { ok: false, code: "invalid" };
    }
    let bytes = candidate.bytes;
    let file = candidate.file;
    let error = await validateStickerImage(bytes, options);
    if (error !== null && normalize && (error === "too_large" || error === "bad_dimensions")) {
      const info = await stickerImageInfo(bytes);
      // Animated stickers are never flattened to rescue them.
      if (info !== null && !info.animated && info.format !== "tgs") {
        const rescued = await normalize(bytes, info.format).catch(() => null);
        if (rescued !== null) {
          const recheck = await validateStickerImage(rescued.bytes, options);
          if (recheck === null) {
            bytes = rescued.bytes;
            const stem = file.slice(0, file.length - fileExtension(file).length - 1);
            file = `${stem}.${rescued.format}`;
            error = null;
          }
        }
      }
    }
    if (error !== null) return { ok: false, code: error };
    if (files.has(file)) return { ok: false, code: "invalid" };
    renames.set(candidate.file, file);
    files.set(file, bytes);
    items.push({
      file,
      emoji: candidate.emoji.trim() || DEFAULT_STICKER_EMOJI,
      sizeBytes: bytes.length,
    });
  }
  const cover =
    meta.coverFile && renames.has(meta.coverFile)
      ? (renames.get(meta.coverFile) as string)
      : items[0].file;
  return {
    ok: true,
    pack: {
      meta: { ...meta, coverFile: cover, items },
      files,
      titleIsDerived: options.titleIsDerived === true,
    },
  };
}

function newPackId(): string {
  return crypto.randomUUID();
}

/**
 * Assemble a pack from loose images (a bare-image zip, or images
 * picked one by one). Files are renamed `0.webp`, `1.png`, … in
 * name order so the pack dir never carries a hostile or colliding
 * name. Non-image files are ignored silently (a zip's readme.txt,
 * a stray .DS_Store): only sticker-extension files and files whose
 * bytes are a WebP/PNG image (extensionless Signal-zip stickers, a
 * misnamed file) take part. `.tgs` is extension-only — its gzip
 * magic would also match any .gz archive. `.webm` is skipped too
 * (paused — never imported).
 */
export async function assembleFromImages(
  images: Map<string, Uint8Array>,
  title: string,
  author: string | null,
  normalize?: StickerNormalizer,
  emojis: Map<string, string> = new Map(),
  options: { titleIsDerived?: boolean } = {},
): Promise<AssembleResult> {
  const sorted = [...images.entries()]
    .filter(([name, bytes]) => {
      const base = name.split(/[\\/]/).pop() ?? name;
      if (base.startsWith(".")) return false;
      if (["webp", "png", "tgs"].includes(fileExtension(name))) return true;
      const detected = detectStickerFormat(bytes);
      return detected === "webp" || detected === "png";
    })
    .sort(([a], [b]) => a.localeCompare(b));
  if (sorted.length === 0) return { ok: false, code: "no_valid" };
  if (sorted.length > MAX_STICKERS_PER_PACK) {
    return { ok: false, code: "too_many" };
  }
  const candidates = sorted.map(([name, bytes], index) => {
    // The stored extension follows the bytes for rasters, so an
    // extensionless or misnamed image is filed correctly.
    const detected = detectStickerFormat(bytes);
    const ext =
      detected === "webp" || detected === "png"
        ? detected
        : fileExtension(name);
    return {
      file: `${index}.${ext}`,
      emoji: emojis.get(name) ?? DEFAULT_STICKER_EMOJI,
      bytes,
    };
  });
  return validateAndAssemble(
    {
      id: newPackId(),
      title: title.trim() || "Stickers",
      author: author?.trim() || null,
      source: "imported",
      createdAt: Date.now(),
    },
    candidates,
    normalize,
    { titleIsDerived: options.titleIsDerived === true },
  );
}

/** The fallback title for a nameless zip: its file name without the extension. */
function derivedZipTitle(zipFileName: string): string {
  const base = (zipFileName.split(/[\\/]/).pop() ?? zipFileName)
    .replace(/\.[^.]*$/, "")
    .trim();
  return base || "Stickers";
}

/**
 * Import a `.zip`: a Relay pack zip (a `manifest.json` in Relay's
 * format) installs from the manifest; any other zip of sticker
 * images assembles a pack (title from the zip file name, default
 * emoji per image). Non-image entries (readme.txt, LICENSE,
 * .DS_Store, a foreign pack's manifest.json, …) are ignored
 * silently — never an error — and a zip with no usable sticker at
 * all is `no_valid`, never an empty pack.
 */
export async function assembleFromZip(
  zipBytes: Uint8Array,
  zipFileName: string,
  normalize?: StickerNormalizer,
): Promise<AssembleResult> {
  const entries = await readZipEntries(zipBytes);
  if (entries === null) return { ok: false, code: "io" };
  const manifestBytes = entries.get("manifest.json");
  const manifest =
    manifestBytes === undefined ? null : parseRelayManifest(manifestBytes);
  if (manifest === null || manifest.format !== STICKER_PACK_FORMAT) {
    // No manifest, or a foreign pack's manifest.json — just
    // another non-image auxiliary file. Assemble from the images.
    // No name in the pack: the title is derived from the zip file
    // name and flagged, so the import UI can offer it in an
    // editable name field before installing.
    return assembleFromImages(
      entries,
      derivedZipTitle(zipFileName),
      null,
      normalize,
      new Map(),
      { titleIsDerived: true },
    );
  }
  if (manifest.version !== STICKER_PACK_VERSION) {
    return { ok: false, code: "invalid" };
  }
  // A manifest with a blank title is a nameless pack, not a
  // broken one: derive the title from the zip file name and
  // flag it for the import UI's name field.
  const titleIsDerived = manifest.title.trim() === "";
  if (manifest.stickers.length === 0) return { ok: false, code: "empty" };
  if (manifest.stickers.length > MAX_STICKERS_PER_PACK) {
    return { ok: false, code: "too_many" };
  }
  const seen = new Set<string>();
  const candidates: CandidateSticker[] = [];
  for (const sticker of manifest.stickers) {
    if (seen.has(sticker.file)) return { ok: false, code: "invalid" };
    seen.add(sticker.file);
    const bytes = entries.get(sticker.file);
    if (bytes === undefined) return { ok: false, code: "invalid" };
    candidates.push({ file: sticker.file, emoji: sticker.emoji, bytes });
  }
  const id =
    manifest.id && isSafePackComponent(manifest.id) ? manifest.id : newPackId();
  return validateAndAssemble(
    {
      id,
      title: titleIsDerived
        ? derivedZipTitle(zipFileName)
        : manifest.title.trim(),
      author: manifest.author?.trim() || null,
      source: "imported",
      createdAt: Date.now(),
      coverFile: manifest.cover ?? undefined,
    },
    candidates,
    normalize,
    { titleIsDerived },
  );
}

/**
 * Assemble a pack downloaded from Signal's CDN: the decrypted
 * manifest + sticker bytes keyed by sticker id. The pack id is the
 * Signal `pack_id` (hex) — re-installing the same link dedups.
 * This is the one import that allows opaque stickers (mobile's
 * rule); every other limit still applies.
 */
export async function assembleFromSignal(
  packId: string,
  manifest: SignalManifest,
  stickerBytesById: Map<number, Uint8Array>,
  normalize?: StickerNormalizer,
): Promise<AssembleResult> {
  const candidates: CandidateSticker[] = [];
  for (const id of manifest.stickerIds) {
    const bytes = stickerBytesById.get(id);
    if (bytes === undefined) continue;
    const format = detectStickerFormat(bytes);
    if (format === null) continue;
    candidates.push({
      file: `${id}.${format}`,
      emoji: manifest.emojiById.get(id)?.trim() || DEFAULT_STICKER_EMOJI,
      bytes,
    });
  }
  if (candidates.length === 0) return { ok: false, code: "no_valid" };
  const coverCandidate =
    manifest.coverId !== null
      ? candidates.find((c) => c.file.startsWith(`${manifest.coverId}.`))
      : undefined;
  // A Signal manifest with a blank title is a nameless pack:
  // flag the generic fallback so the import UI offers its
  // name field instead of silently installing "Stickers".
  const titleIsDerived = manifest.title.trim() === "";
  return validateAndAssemble(
    {
      id: packId,
      title: titleIsDerived ? "Stickers" : manifest.title.trim(),
      author: manifest.author,
      source: "imported",
      createdAt: Date.now(),
      coverFile: coverCandidate?.file,
    },
    candidates,
    normalize,
    { allowOpaque: true, titleIsDerived },
  );
}

/** The Relay manifest for a stored pack (export / share). */
export function manifestForPack(meta: StickerPackMeta): RelayPackManifest {
  return {
    format: STICKER_PACK_FORMAT,
    version: STICKER_PACK_VERSION,
    id: meta.id,
    title: meta.title,
    author: meta.author,
    cover: meta.coverFile,
    stickers: meta.items.map((item) => ({ file: item.file, emoji: item.emoji })),
  };
}

// ---------------------------------------------------------------------------
// ZIP (read: store + deflate; write: store — stickers are already
// compressed, deflating them again buys nothing)
// ---------------------------------------------------------------------------

const MAX_ZIP_ENTRIES = 512;
const MAX_ZIP_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;

/**
 * Read a zip's sticker entries, flattened to basenames (a pack
 * zip's files sit at the root; a nested folder's files still
 * import, and no entry name can ever become a path). Non-image
 * entries are skipped without decompressing or counting toward
 * the size caps — a readme.txt or LICENSE can never fail or bloat
 * the import — as are `__MACOSX/…` resource forks and other
 * dotfiles (a `._cat.webp` fork carries a sticker extension but
 * no image). Kept: the manifest, sticker-extension files, `.webm`
 * (skipped later, like mobile's paused format), and extensionless
 * files (a Signal zip names stickers by id; the assembler then
 * keeps only the ones whose bytes are an image). Null on a
 * malformed archive.
 */
export async function readZipEntries(
  bytes: Uint8Array,
): Promise<Map<string, Uint8Array> | null> {
  // End of central directory: scan back from the tail (the comment
  // can be up to 64 KiB).
  let eocd = -1;
  const scanFloor = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= scanFloor; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entryCount = view.getUint16(eocd + 10, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (entryCount > MAX_ZIP_ENTRIES) return null;
  const entries = new Map<string, Uint8Array>();
  let total = 0;
  let pos = directoryOffset;
  for (let n = 0; n < entryCount; n++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) {
      return null;
    }
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = new TextDecoder().decode(
      bytes.subarray(pos + 46, pos + 46 + nameLength),
    );
    pos += 46 + nameLength + extraLength + commentLength;
    const base = name.split(/[\\/]/).pop() ?? "";
    if (base === "" || name.endsWith("/") || name.includes("__MACOSX")) {
      continue;
    }
    if (base.startsWith(".")) continue;
    const ext = fileExtension(base);
    if (
      base !== "manifest.json" &&
      ext !== "" &&
      !["webp", "png", "tgs", "webm"].includes(ext)
    ) {
      continue;
    }
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) return null;
    total += uncompressedSize;
    if (total > MAX_ZIP_TOTAL_BYTES) return null;
    // The local header repeats name/extra with its own lengths.
    if (
      localOffset + 30 > bytes.length ||
      view.getUint32(localOffset, true) !== 0x04034b50
    ) {
      return null;
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    if (compressed.length !== compressedSize) return null;
    let data: Uint8Array | null;
    if (method === 0) {
      data = new Uint8Array(compressed);
    } else if (method === 8) {
      data = await inflate(new Uint8Array(compressed), "deflate-raw");
    } else {
      return null;
    }
    if (data === null || data.length !== uncompressedSize) return null;
    // First entry wins on a basename collision (manifest at the
    // root beats a nested copy).
    if (!entries.has(base)) entries.set(base, data);
  }
  return entries;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Build a stored (uncompressed) zip from name → bytes. */
export function buildZip(entries: Map<string, Uint8Array>): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBytes = encoder.encode(name);
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true); // UTF-8 names
    localView.setUint16(8, 0, true); // store
    localView.setUint32(14, crc, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    chunks.push(local, data);

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    directory.push(central);
    offset += local.length + data.length;
  }
  const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.size, true);
  eocdView.setUint16(10, entries.size, true);
  eocdView.setUint32(12, directorySize, true);
  eocdView.setUint32(16, offset, true);
  const all = [...chunks, ...directory, eocd];
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pack links
// ---------------------------------------------------------------------------

export type PackLink =
  | { kind: "signal"; packId: string; packKeyHex: string }
  | { kind: "telegram"; url: string }
  | { kind: "unknown" };

/**
 * Classify pasted install text (mobile's `classifyPackLink`): a
 * Signal link downloads from Signal's CDN; a Telegram link cannot
 * be fetched directly (no public download) — the UI guides the
 * user to convert it to a ZIP first.
 */
export function classifyPackLink(rawText: string): PackLink {
  const text = rawText.trim();
  if (text === "") return { kind: "unknown" };
  const signal = parseSignalLink(text);
  if (signal !== null) return signal;
  const lower = text.toLowerCase();
  if (lower.includes("t.me/addstickers") || lower.includes("telegram.me/addstickers")) {
    return { kind: "telegram", url: text };
  }
  return { kind: "unknown" };
}

function parseSignalLink(text: string): PackLink | null {
  const lower = text.toLowerCase();
  const isSignal =
    lower.startsWith("https://signal.art/addstickers/") ||
    lower.startsWith("http://signal.art/addstickers/") ||
    lower.startsWith("signal.art/addstickers/") ||
    lower.startsWith("sgnl://addstickers/");
  if (!isSignal) return null;
  const hashAt = text.indexOf("#");
  const queryAt = text.indexOf("?");
  const paramsPart =
    hashAt >= 0 ? text.slice(hashAt + 1) : queryAt >= 0 ? text.slice(queryAt + 1) : "";
  const params = new Map<string, string>();
  for (const part of paramsPart.split("&")) {
    const eq = part.indexOf("=");
    if (eq > 0) params.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const packId = params.get("pack_id");
  const packKey = params.get("pack_key");
  if (packId === undefined || packKey === undefined) return null;
  if (!/^[0-9a-fA-F]{32}$/.test(packId) || !/^[0-9a-fA-F]{64}$/.test(packKey)) {
    return null;
  }
  return {
    kind: "signal",
    packId: packId.toLowerCase(),
    packKeyHex: packKey.toLowerCase(),
  };
}


/** A Relay-sent Signal-origin pack message (mobile twin). */
export interface SignalPackMessage {
  title: string | null;
  packId: string;
  packKeyHex: string;
}

const MAX_SIGNAL_PACK_TITLE_CHARS = 160;

/**
 * Parses a whole message body as a Signal pack offer: Relay's
 * exact title-line + install-link shape, or a legacy link-only
 * message. A link embedded in ordinary prose is not a pack card.
 * The link is internal install payload only — renderers show the
 * pack name/card and never render or linkify the URL. A legacy
 * message's real name is not fetched until Add Stickers is tapped.
 */
export function parseSignalPackMessage(body: string): SignalPackMessage | null {
  const lines = body
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length === 1) {
    const link = parseSignalLink(lines[0]);
    return link?.kind === "signal"
      ? { title: null, packId: link.packId, packKeyHex: link.packKeyHex }
      : null;
  }
  if (lines.length !== 2) return null;
  const [title, rawLink] = lines;
  const link = parseSignalLink(rawLink);
  if (
    link?.kind !== "signal" ||
    title.length > MAX_SIGNAL_PACK_TITLE_CHARS ||
    title.toLowerCase().includes("signal.art/addstickers") ||
    title.toLowerCase().includes("sgnl://addstickers")
  ) {
    return null;
  }
  return { title, packId: link.packId, packKeyHex: link.packKeyHex };
}

/** Preview/notification label for a Signal pack message, or null. */
export function signalPackPreviewLabel(body: string): string | null {
  const pack = parseSignalPackMessage(body);
  if (pack === null) return null;
  return pack.title === null || pack.title.trim() === ""
    ? "🏷️ Sticker pack"
    : `🏷️ Sticker pack: ${pack.title}`;
}

/** `text` with a Signal pack message replaced by its safe label. */
export function hideSignalPackLink(text: string): string {
  return signalPackPreviewLabel(text) ?? text;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Signal pack cryptography (WebCrypto; same scheme as mobile)
// ---------------------------------------------------------------------------

/**
 * HKDF-SHA256 split of the 32-byte pack key into AES + HMAC keys.
 * Info is "Sticker Pack" (with a space — verified against the
 * reference client; mobile's pinned-keys test locks the same
 * value), salt 32 zero bytes.
 */
export async function deriveSignalKeys(
  packKey: Uint8Array,
): Promise<{ aesKey: CryptoKey; hmacKey: CryptoKey } | null> {
  if (packKey.length !== 32) return null;
  try {
    const material = await crypto.subtle.importKey(
      "raw",
      packKey as BufferSource,
      "HKDF",
      false,
      ["deriveBits"],
    );
    const okm = new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new Uint8Array(32) as BufferSource,
          info: new TextEncoder().encode("Sticker Pack") as BufferSource,
        },
        material,
        512,
      ),
    );
    const aesKey = await crypto.subtle.importKey(
      "raw",
      okm.subarray(0, 32) as BufferSource,
      { name: "AES-CBC" },
      false,
      ["decrypt"],
    );
    const hmacKey = await crypto.subtle.importKey(
      "raw",
      okm.subarray(32, 64) as BufferSource,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return { aesKey, hmacKey };
  } catch {
    return null;
  }
}

/**
 * Decrypt one Signal attachment ciphertext
 * (`IV (16) || AES-256-CBC ciphertext || HMAC-SHA256 (32)` over
 * IV+ciphertext). Null on any failure.
 */
export async function decryptSignalAttachment(
  blob: Uint8Array,
  keys: { aesKey: CryptoKey; hmacKey: CryptoKey },
): Promise<Uint8Array | null> {
  if (blob.length < 16 + 32 + 16) return null;
  try {
    const iv = blob.subarray(0, 16);
    const mac = blob.subarray(blob.length - 32);
    const ciphertext = blob.subarray(16, blob.length - 32);
    const signed = blob.subarray(0, blob.length - 32);
    const valid = await crypto.subtle.verify(
      "HMAC",
      keys.hmacKey,
      mac as BufferSource,
      signed as BufferSource,
    );
    if (!valid) return null;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: iv as BufferSource },
      keys.aesKey,
      ciphertext as BufferSource,
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

export interface SignalManifest {
  title: string;
  author: string | null;
  stickerIds: number[];
  emojiById: Map<number, string>;
  coverId: number | null;
}

/**
 * Minimal protobuf reader for the Signal sticker manifest:
 * `StickerPackManifest { title = 1, author = 2, cover = 3,
 * stickers = 4 }`, `Sticker { id = 1, emoji = 2 }`. Null on
 * malformed input or no stickers. A missing/blank title parses
 * as an empty title — a nameless pack, which the assembler flags
 * so the import UI can offer a name field.
 */
export function parseSignalManifestProto(bytes: Uint8Array): SignalManifest | null {
  let pos = 0;
  const readVarint = (): number | null => {
    let result = 0;
    let shift = 0;
    while (shift < 35) {
      if (pos >= bytes.length) return null;
      const byte = bytes[pos++];
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
    }
    return null;
  };
  const readBytes = (): Uint8Array | null => {
    const length = readVarint();
    if (length === null || length < 0 || pos + length > bytes.length) return null;
    const out = bytes.subarray(pos, pos + length);
    pos += length;
    return out;
  };
  const skipField = (wireType: number): boolean => {
    if (wireType === 0) return readVarint() !== null;
    if (wireType === 1) {
      pos += 8;
      return pos <= bytes.length;
    }
    if (wireType === 2) return readBytes() !== null;
    if (wireType === 5) {
      pos += 4;
      return pos <= bytes.length;
    }
    return false;
  };
  const parseSticker = (data: Uint8Array): { id: number | null; emoji: string | null } => {
    let subPos = 0;
    let id: number | null = null;
    let emoji: string | null = null;
    const subVarint = (): number | null => {
      let result = 0;
      let shift = 0;
      while (shift < 35) {
        if (subPos >= data.length) return null;
        const byte = data[subPos++];
        result += (byte & 0x7f) * 2 ** shift;
        if ((byte & 0x80) === 0) return result;
        shift += 7;
      }
      return null;
    };
    while (subPos < data.length) {
      const tag = subVarint();
      if (tag === null) break;
      const field = Math.floor(tag / 8);
      const wireType = tag % 8;
      if (field === 1 && wireType === 0) {
        id = subVarint();
      } else if (field === 2 && wireType === 2) {
        const length = subVarint();
        if (length === null || subPos + length > data.length) break;
        emoji = new TextDecoder().decode(data.subarray(subPos, subPos + length));
        subPos += length;
      } else if (wireType === 0) {
        if (subVarint() === null) break;
      } else if (wireType === 2) {
        const length = subVarint();
        if (length === null) break;
        subPos += length;
      } else if (wireType === 1) {
        subPos += 8;
      } else if (wireType === 5) {
        subPos += 4;
      } else {
        break;
      }
    }
    return { id, emoji };
  };

  let title: string | null = null;
  let author: string | null = null;
  let coverId: number | null = null;
  const stickerIds: number[] = [];
  const emojiById = new Map<number, string>();
  while (pos < bytes.length) {
    const tag = readVarint();
    if (tag === null) return null;
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (field <= 0 || wireType > 5) return null;
    if (field === 1 && wireType === 2) {
      const data = readBytes();
      if (data === null) return null;
      title = new TextDecoder().decode(data);
    } else if (field === 2 && wireType === 2) {
      const data = readBytes();
      if (data === null) return null;
      author = new TextDecoder().decode(data);
    } else if (field === 3 && wireType === 2) {
      const data = readBytes();
      if (data === null) return null;
      coverId = parseSticker(data).id;
    } else if (field === 4 && wireType === 2) {
      const data = readBytes();
      if (data === null) return null;
      const sticker = parseSticker(data);
      if (sticker.id !== null) {
        stickerIds.push(sticker.id);
        emojiById.set(sticker.id, sticker.emoji ?? "");
      }
    } else if (!skipField(wireType)) {
      return null;
    }
  }
  const cleanTitle = (title ?? "").trim();
  if (stickerIds.length === 0) return null;
  return {
    title: cleanTitle,
    author: author?.trim() || null,
    stickerIds,
    emojiById,
    coverId,
  };
}

// ---------------------------------------------------------------------------
// Phone → desktop pack sync (proposed protocol — see the report /
// SYNC_PROTOCOL contract note in stickerPackStore.ts)
// ---------------------------------------------------------------------------

/**
 * One pack in a `sticker_packs` snapshot frame. The phone sends the
 * full set after every sync and on any pack change (install /
 * remove on the phone); file bytes move only on request
 * (`sticker_pack_file_request` → `sticker_pack_file_chunk` ×N,
 * 64 KiB raw per chunk, base64url, final chunk carries sha256 +
 * size_bytes — the attachment_chunk shape).
 */
export interface SyncedStickerPack {
  id: string;
  title: string;
  author: string | null;
  coverFile: string;
  createdAt: number;
  items: StickerPackItemMeta[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Parse a `sticker_packs` frame payload; null when malformed. */
export function parseStickerPacksFrame(
  payload: Record<string, unknown>,
): SyncedStickerPack[] | null {
  if (!Array.isArray(payload.packs)) return null;
  const packs: SyncedStickerPack[] = [];
  for (const entry of payload.packs) {
    if (!isRecord(entry)) continue;
    const id = asString(entry.id);
    const title = asString(entry.title).trim();
    if (!isSafePackComponent(id) || title === "") continue;
    if (!Array.isArray(entry.stickers)) continue;
    const items: StickerPackItemMeta[] = [];
    for (const raw of entry.stickers) {
      if (!isRecord(raw)) continue;
      const file = asString(raw.file);
      if (!isSafePackComponent(file)) continue;
      if (!["webp", "png", "tgs"].includes(fileExtension(file))) continue;
      items.push({
        file,
        emoji: asString(raw.emoji).trim() || DEFAULT_STICKER_EMOJI,
        sizeBytes: typeof raw.size_bytes === "number" ? raw.size_bytes : 0,
        ...(typeof raw.sha256 === "string" && raw.sha256 !== ""
          ? { sha256: raw.sha256 }
          : {}),
      });
      if (items.length >= MAX_STICKERS_PER_PACK) break;
    }
    if (items.length === 0) continue;
    const cover = asString(entry.cover_file);
    packs.push({
      id,
      title,
      author: asString(entry.author).trim() || null,
      coverFile: items.some((item) => item.file === cover) ? cover : items[0].file,
      createdAt:
        typeof entry.created_at === "number" ? entry.created_at : Date.now(),
      items,
    });
  }
  return packs;
}

export interface StickerPackFileChunk {
  packId: string;
  file: string;
  offset: number;
  dataBase64url: string;
  final: boolean;
  sha256?: string;
  sizeBytes?: number;
}

/** Parse a `sticker_pack_file_chunk` frame payload; null when malformed. */
export function parseStickerPackFileChunk(
  payload: Record<string, unknown>,
): StickerPackFileChunk | null {
  const packId = asString(payload.pack_id);
  const file = asString(payload.file);
  if (!isSafePackComponent(packId) || !isSafePackComponent(file)) return null;
  if (typeof payload.offset !== "number" || payload.offset < 0) return null;
  if (typeof payload.data_base64url !== "string") return null;
  return {
    packId,
    file,
    offset: payload.offset,
    dataBase64url: payload.data_base64url,
    final: payload.final === true,
    ...(typeof payload.sha256 === "string" ? { sha256: payload.sha256 } : {}),
    ...(typeof payload.size_bytes === "number"
      ? { sizeBytes: payload.size_bytes }
      : {}),
  };
}

/**
 * Merge a phone snapshot into the local pack list (metadata only;
 * the store fetches missing files and deletes removed dirs).
 * - A snapshot pack upserts as source "phone", unless the user
 *   removed it on this desktop (tombstone) — a removal here is
 *   local-only and must not resurrect on the next snapshot.
 * - A local "phone" pack absent from the snapshot was removed on
 *   the phone: it leaves the list (its id is returned for the
 *   store to delete the files).
 * - Locally imported packs are never touched by a snapshot, even
 *   on an id collision (the same Signal pack imported on both
 *   sides stays the local copy).
 */
export function mergeSyncedPacks(
  local: readonly StickerPackMeta[],
  removedSyncedIds: readonly string[],
  snapshot: readonly SyncedStickerPack[],
): { packs: StickerPackMeta[]; removedPackIds: string[] } {
  const tombstones = new Set(removedSyncedIds);
  const snapshotIds = new Set(snapshot.map((pack) => pack.id));
  const packs: StickerPackMeta[] = [];
  const removedPackIds: string[] = [];
  const localById = new Map(local.map((pack) => [pack.id, pack]));
  for (const pack of local) {
    if (pack.source !== "phone") {
      packs.push(pack);
    } else if (!snapshotIds.has(pack.id)) {
      removedPackIds.push(pack.id);
    }
    // Phone packs still in the snapshot are re-added below with
    // the snapshot's metadata.
  }
  for (const synced of snapshot) {
    if (tombstones.has(synced.id)) continue;
    const existing = localById.get(synced.id);
    if (existing !== undefined && existing.source !== "phone") continue;
    packs.push({
      id: synced.id,
      title: synced.title,
      author: synced.author,
      coverFile: synced.coverFile,
      source: "phone",
      createdAt: synced.createdAt,
      items: synced.items,
    });
  }
  return { packs, removedPackIds };
}

/** Hex SHA-256 of bytes (chunk verification); null when unavailable. */
export async function sha256HexOf(bytes: Uint8Array): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}
