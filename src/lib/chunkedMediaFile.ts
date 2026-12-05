/**
 * Materializing a chunked HD photo/video as one real cached file.
 *
 * Outside the thread (lightbox, Photos/Videos tabs) an HD transfer
 * presents as ONE synthetic attachment with no cached file — its
 * bytes live split across the chunk attachments. The first surface
 * that needs the file (a lightbox open, a detail tile near the
 * viewport) reassembles the chunks into
 * `attachments/chunked/<transfer>-<leader>.<ext>` and every later
 * surface reuses it. Reassembly only ever runs on that demand —
 * never on thread open (the HD freeze, Kristin 2026-12-03).
 */
import {
  cachedFileOk,
  readCachedFile,
  writeVerifiedFile,
} from "./attachments";
import type { StickerPackTransfer } from "./stickerPackOffer";
import { diag } from "./diag";

/** The deterministic cache path for a transfer's reassembled file. */
export function chunkedMediaCachePath(
  transfer: StickerPackTransfer,
): string {
  const ext = (transfer.extension ?? "bin").toLowerCase();
  return `attachments/chunked/${transfer.transferId}-${transfer.leaderMessageId}.${ext}`;
}

// One in-flight reassembly per transfer: the lightbox and a tile
// can ask at once, and two writers racing the same .part file
// would corrupt it.
const inFlight = new Map<string, Promise<string | null>>();
// Serialize reassemblies: several visible HD groups materializing
// at once (each reading + concatenating multi-MB chunks in JS)
// froze the thread at the Loading placeholders (Kristin
// 2026-12-04). One at a time; later callers queue.
let reassemblyQueue: Promise<unknown> = Promise.resolve();
function enqueueReassembly<T>(work: () => Promise<T>): Promise<T> {
  const run = reassemblyQueue.then(work, work);
  reassemblyQueue = run.catch(() => {});
  return run;
}

/**
 * The reassembled file's cache path, writing it first if needed.
 * Null when the transfer is incomplete or a chunk's bytes are not
 * downloaded yet (the caller requests the missing chunks; a later
 * call, once they land, succeeds).
 */
export function ensureChunkedMediaFile(
  transfer: StickerPackTransfer,
): Promise<string | null> {
  const path = chunkedMediaCachePath(transfer);
  const existing = inFlight.get(path);
  if (existing !== undefined) return existing;
  const work = enqueueReassembly(async (): Promise<string | null> => {
    // A reassembled file from an earlier surface is authoritative:
    // chunk sizeBytes metadata need not sum to the actual bytes
    // (encrypted chunk overhead), and chunk localPaths can clear
    // on a resync — either made reuse fail after the first open
    // (Kristin 2026-12-04: lightbox worked once, then stopped;
    // Photos tiles grey). Any non-empty file at the deterministic
    // path is the whole transfer.
    if (await cachedFileOk(path, 0)) return path;
    if (!transfer.complete) return null;
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (const part of transfer.parts) {
      const localPath = part.attachment.localPath;
      if (localPath === null) {
        // Count-only diagnostic: distinguishes "chunk bytes never
        // arrived" from the stale-path / write failures below.
        diag(
          "info",
          `chunked ${transfer.kind}: materialize waiting on chunk bytes ` +
            `(${transfer.parts.length} parts)`,
        );
        return null;
      }
      try {
        const bytes = await readCachedFile(localPath);
        chunks.push(bytes);
        length += bytes.length;
      } catch {
        diag(
          "warn",
          `chunked ${transfer.kind}: chunk file unreadable ` +
            `(${transfer.parts.length} parts)`,
        );
        return null;
      }
    }
    const whole = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      whole.set(chunk, offset);
      offset += chunk.length;
    }
    try {
      await writeVerifiedFile(path, whole);
    } catch {
      diag(
        "warn",
        `chunked ${transfer.kind}: reassembled write failed ` +
          `(${length} bytes)`,
      );
      return null;
    }
    return path;
  });
  inFlight.set(path, work);
  void work.finally(() => {
    if (inFlight.get(path) === work) inFlight.delete(path);
  });
  return work;
}
