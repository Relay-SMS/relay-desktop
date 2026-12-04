/**
 * Sticker pack install glue, Round B (desktop) — the parts that
 * need the desktop shell: file dialogs, reading picked files
 * through the Rust command (the fs plugin is scoped to app data),
 * canvas normalization to the 512px/300 KB spec, and the Signal
 * CDN download. Pure pack logic lives in `stickerPacks.ts`,
 * persistence in `stickerPackStore.ts`.
 *
 * Signal CDN note: `cdn.signal.org` serves a self-signed
 * certificate issued by Signal itself, in no public trust store —
 * like the phone, the Rust side pins Signal's root CA for this
 * fetch only (`signal_stickers.rs`: that CA is the client's only
 * trust root, hostname verification kept). The frontend passes
 * just the pack/sticker ids; Rust builds the one CDN URL itself.
 */
import { invoke } from "@tauri-apps/api/core";
import { open as openFileDialog, save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { base64urlDecode } from "./attachments";
import {
  assembleFromImages,
  assembleFromSignal,
  assembleFromZip,
  classifyPackLink,
  decryptSignalAttachment,
  deriveSignalKeys,
  hexToBytes,
  MAX_PACK_DOWNLOAD_BYTES,
  MAX_STICKER_BYTES,
  packImportErrorMessage,
  parseSignalManifestProto,
  STICKER_SIDE_PX,
  type AssembleResult,
  type ParsedStickerPack,
  type SignalPackMessage,
  type StickerFormat,
  type StickerNormalizer,
} from "./stickerPacks";
import {
  exportStickerPackZip,
  installStickerPack,
} from "./stickerPackStore";

export type PackInstallOutcome =
  | { ok: true; message: string }
  | { ok: false; message: string }
  | { ok: false; cancelled: true; message: "" }
  | {
      ok: false;
      needsName: true;
      /** The derived title to prefill the name field with. */
      suggestedName: string;
      /** The assembled pack, NOT installed yet — see `installNamedPack`. */
      pending: ParsedStickerPack;
      message: "";
    };

const CANCELLED: PackInstallOutcome = { ok: false, cancelled: true, message: "" };

async function finishInstall(result: AssembleResult): Promise<PackInstallOutcome> {
  if (!result.ok) {
    return { ok: false, message: packImportErrorMessage(result.code) };
  }
  // A pack with its own name installs as-is. A nameless pack
  // (derived title — a bare-image zip, a blank manifest title)
  // waits for the name field: nothing is installed until the
  // caller confirms a name via `installNamedPack`, and dropping
  // `pending` aborts the import cleanly.
  if (result.pack.titleIsDerived) {
    return {
      ok: false,
      needsName: true,
      suggestedName: result.pack.meta.title,
      pending: result.pack,
      message: "",
    };
  }
  return installParsed(result.pack);
}

/** Completes a nameless pack's import under the name the user confirmed. */
export async function installNamedPack(
  pending: ParsedStickerPack,
  name: string,
): Promise<PackInstallOutcome> {
  const title = name.trim() || pending.meta.title;
  return installParsed({
    ...pending,
    meta: { ...pending.meta, title },
    titleIsDerived: false,
  });
}

async function installParsed(pack: ParsedStickerPack): Promise<PackInstallOutcome> {
  try {
    const installed = await installStickerPack(pack);
    return {
      ok: true,
      message:
        installed === "already_installed"
          ? "This pack is already installed."
          : "Pack added.",
    };
  } catch {
    return { ok: false, message: packImportErrorMessage("io") };
  }
}

/**
 * Read one picked file's bytes through the Rust command (25 MB cap
 * there — a pack zip over that is refused by the read, the same
 * cap every picked file in the app lives under).
 */
async function readPickedFile(path: string): Promise<Uint8Array | null> {
  try {
    const base64url = await invoke<string>("read_picked_photo", { path });
    return base64urlDecode(base64url);
  } catch {
    return null;
  }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/**
 * Install a pack received from a Relay contact (the pack bubble's
 * "Add Stickers" button, reassembled from its chunk messages).
 * Like mobile's received-pack path: never gated, and a nameless
 * pack keeps its derived title — no name prompt in the thread.
 * The stored source is `received`, so phone pack sync never
 * overwrites it.
 */
export async function installReceivedPackZip(
  zipBytes: Uint8Array,
): Promise<PackInstallOutcome> {
  const result = await assembleFromZip(
    zipBytes,
    "sticker-pack.zip",
    normalizeStickerImage,
  );
  if (!result.ok) {
    return { ok: false, message: packImportErrorMessage(result.code) };
  }
  return installParsed({
    ...result.pack,
    meta: { ...result.pack.meta, source: "received" },
    titleIsDerived: false,
  });
}

/** Install flow: pick a `.zip` pack. */
export async function installPackFromZipPick(): Promise<PackInstallOutcome> {
  let picked: string | string[] | null;
  try {
    picked = await openFileDialog({
      multiple: false,
      filters: [{ name: "Sticker pack", extensions: ["zip"] }],
    });
  } catch {
    return { ok: false, message: "Couldn't open the file picker — try again." };
  }
  const path = Array.isArray(picked) ? picked[0] : picked;
  if (path === undefined || path === null) return CANCELLED;
  const bytes = await readPickedFile(path);
  if (bytes === null) {
    return { ok: false, message: "Couldn't read that file — try another pack." };
  }
  return finishInstall(
    await assembleFromZip(bytes, baseName(path), normalizeStickerImage),
  );
}

/**
 * Install flow: pick loose sticker images and name the pack. The
 * name prompt is the caller's dialog; this takes the picked paths
 * after the name is known. Split in two so the picker UI can show
 * the name field between pick and install, like mobile.
 */
export async function pickStickerImages(): Promise<
  { paths: string[] } | { cancelled: true }
> {
  let picked: string | string[] | null;
  try {
    picked = await openFileDialog({
      multiple: true,
      filters: [
        { name: "Stickers", extensions: ["webp", "png", "tgs"] },
      ],
    });
  } catch {
    return { cancelled: true };
  }
  if (picked === null) return { cancelled: true };
  const paths = Array.isArray(picked) ? picked : [picked];
  return paths.length === 0 ? { cancelled: true } : { paths };
}

/** One picked image staged in the add-images rows (mobile's flow). */
export interface PickedStickerImage {
  name: string;
  bytes: Uint8Array;
  emoji: string;
}

/** Read picked image paths into staged rows for rename/emoji editing. */
export async function readPickedStickerImages(
  paths: string[],
): Promise<PickedStickerImage[]> {
  const picked: PickedStickerImage[] = [];
  for (const path of paths) {
    const bytes = await readPickedFile(path);
    if (bytes !== null) {
      picked.push({ name: baseName(path), bytes, emoji: "😀" });
    }
  }
  return picked;
}

export async function installPackFromImageEntries(
  entries: PickedStickerImage[],
  title: string,
): Promise<PackInstallOutcome> {
  if (entries.length === 0) {
    return { ok: false, message: packImportErrorMessage("no_valid") };
  }
  return finishInstall(
    await assembleFromImages(
      new Map(entries.map((e) => [e.name, e.bytes])),
      title,
      null,
      normalizeStickerImage,
      new Map(entries.map((e) => [e.name, e.emoji])),
    ),
  );
}

export async function installPackFromImages(
  paths: string[],
  title: string,
): Promise<PackInstallOutcome> {
  return installPackFromImageEntries(
    await readPickedStickerImages(paths),
    title,
  );
}

/**
 * Install flow: a pasted pack link. Signal downloads; Telegram
 * gets the convert-first guidance (mobile's words); anything else
 * is not a pack link.
 */
export async function installPackFromLink(
  rawText: string,
): Promise<PackInstallOutcome> {
  const link = classifyPackLink(rawText);
  if (link.kind === "telegram") {
    return {
      ok: false,
      message:
        "Telegram packs have to be converted first. Paste the Telegram link at z.tools or ConvertStickers.com, download the ZIP of WebP files, then choose that ZIP here.",
    };
  }
  if (link.kind !== "signal") {
    return { ok: false, message: "That doesn't look like a pack link." };
  }
  const packKey = hexToBytes(link.packKeyHex);
  const keys = packKey === null ? null : await deriveSignalKeys(packKey);
  if (keys === null) {
    return { ok: false, message: packImportErrorMessage("decrypt_failed") };
  }
  const manifestBlob = await fetchCapped(link.packId, null);
  if (manifestBlob === null) {
    return { ok: false, message: packImportErrorMessage("download_failed") };
  }
  const manifestBytes = await decryptSignalAttachment(manifestBlob, keys);
  const manifest =
    manifestBytes === null ? null : parseSignalManifestProto(manifestBytes);
  if (manifest === null) {
    return { ok: false, message: packImportErrorMessage("decrypt_failed") };
  }
  const stickerBytesById = new Map<number, Uint8Array>();
  let downloaded = 0;
  for (const stickerId of manifest.stickerIds) {
    const blob = await fetchCapped(link.packId, stickerId);
    if (blob === null) {
      return { ok: false, message: packImportErrorMessage("download_failed") };
    }
    downloaded += blob.length;
    if (downloaded > MAX_PACK_DOWNLOAD_BYTES) {
      return { ok: false, message: packImportErrorMessage("download_failed") };
    }
    const bytes = await decryptSignalAttachment(blob, keys);
    if (bytes === null) {
      return { ok: false, message: packImportErrorMessage("decrypt_failed") };
    }
    stickerBytesById.set(stickerId, bytes);
  }
  return finishInstall(
    await assembleFromSignal(
      link.packId,
      manifest,
      stickerBytesById,
      normalizeStickerImage,
    ),
  );
}

/**
 * Install a Signal-origin pack received in a thread (the pack
 * card's Add Stickers button). The download happens only on that
 * explicit tap. A nameless manifest installs under its derived
 * title instead of prompting in the thread, like mobile.
 */
export async function installReceivedSignalPack(
  pack: SignalPackMessage,
): Promise<PackInstallOutcome> {
  const outcome = await installPackFromLink(
    `https://signal.art/addstickers/#pack_id=${pack.packId}&pack_key=${pack.packKeyHex}`,
  );
  if ("needsName" in outcome && outcome.needsName) {
    return installNamedPack(outcome.pending, pack.title ?? outcome.suggestedName);
  }
  return outcome;
}

/**
 * One encrypted pack blob from Signal's CDN, through the Rust
 * command that pins Signal's root CA (see the header note).
 * `stickerId: null` is the manifest. Rust caps the blob and
 * times out at 30 s; the pack-total cap stays here.
 */
async function fetchCapped(
  packId: string,
  stickerId: number | null,
): Promise<Uint8Array | null> {
  try {
    const base64url = await invoke<string>("fetch_signal_sticker_blob", {
      packId,
      stickerId,
    });
    const bytes = base64urlDecode(base64url);
    return bytes.length > MAX_PACK_DOWNLOAD_BYTES ? null : bytes;
  } catch {
    return null;
  }
}

/**
 * Share a pack: build its export zip in the pack store, then the
 * native save dialog + the Rust copy (the fs plugin cannot write
 * outside app data; `save_cached_file` can, to a user-chosen path).
 */
export async function shareStickerPack(
  packId: string,
  title: string,
): Promise<PackInstallOutcome> {
  const relativePath = await exportStickerPackZip(packId).catch(() => null);
  if (relativePath === null) {
    return { ok: false, message: packImportErrorMessage("io") };
  }
  let dest: string | null;
  try {
    dest = await saveFileDialog({
      defaultPath: `${title.replace(/[\\/]/g, "-") || "stickers"}.zip`,
      title: "Share pack",
      filters: [{ name: "Sticker pack", extensions: ["zip"] }],
    });
  } catch {
    return { ok: false, message: "Couldn't open the save dialog — try again." };
  }
  if (dest === null) return CANCELLED;
  try {
    await invoke("save_cached_file", { source: relativePath, dest });
    return { ok: true, message: "Pack saved." };
  } catch {
    return { ok: false, message: packImportErrorMessage("io") };
  }
}

/**
 * Canvas normalization (mobile's `StickerImageNormalizer` twin):
 * scale so the longest side is exactly 512px, re-encode as WebP,
 * walking quality down until under 300 KB. Static rasters only —
 * the assembler never calls this for an animated sticker. A canvas
 * that cannot encode WebP (older WebKit) falls back to PNG.
 */
export const normalizeStickerImage: StickerNormalizer = async (
  bytes: Uint8Array,
  _format: StickerFormat,
) => {
  try {
    const bitmap = await createImageBitmap(
      new Blob([bytes as BlobPart]),
    );
    const scale = STICKER_SIDE_PX / Math.max(bitmap.width, bitmap.height);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    for (const quality of [0.9, 0.7, 0.5, 0.3]) {
      const blob = await canvasBlob(canvas, "image/webp", quality);
      if (blob !== null && blob.type === "image/webp") {
        const encoded = new Uint8Array(await blob.arrayBuffer());
        if (encoded.length <= MAX_STICKER_BYTES) {
          return { bytes: encoded, format: "webp" as StickerFormat };
        }
      }
    }
    const png = await canvasBlob(canvas, "image/png");
    if (png !== null) {
      const encoded = new Uint8Array(await png.arrayBuffer());
      if (encoded.length <= MAX_STICKER_BYTES) {
        return { bytes: encoded, format: "png" as StickerFormat };
      }
    }
    return null;
  } catch {
    return null;
  }
};

function canvasBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}
