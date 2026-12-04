import { useEffect, useState } from "react";
import { readCachedFile } from "../lib/attachments";
import {
  chunkedMediaAttachmentId,
  chunkedMediaMimeType,
  type StickerPackTransfer,
} from "../lib/stickerPackOffer";
import { ensureChunkedMediaFile } from "../lib/chunkedMediaFile";
import {
  cachedVideoThumbnail,
  getVideoThumbnail,
} from "../lib/videoThumbnails";
import {
  installReceivedPackZip,
  installReceivedSignalPack,
} from "../lib/stickerPackImport";
import {
  cachedStickerPacks,
  listStickerPacks,
  subscribeStickerPacks,
} from "../lib/stickerPackStore";
import {
  parseRelayManifest,
  readZipEntries,
  type SignalPackMessage,
} from "../lib/stickerPacks";
import { formatBytes } from "./SyncAttachmentView";
import { PlayOverlayIcon, StickerIcon } from "./icons";
import { useNearViewport } from "../lib/useNearViewport";

// Reassembled HD media blob URLs, cached per transfer: opening
// a thread with HD videos/photos must not re-read and re-copy
// every chunk (and re-decode) on each mount — that froze the
// desktop (Kristin 2026-12-03).
const mediaBlobCache = new Map<string, string>();

interface PackManifestInfo {
  id: string | null;
  title: string;
  stickerCount: number;
}

/**
 * The one bubble a whole sticker-pack transfer renders as: the
 * sticker icon, the pack's own title (from the manifest inside
 * the reassembled zip — never the hash file name), its sticker
 * count, and — for a received pack that is not installed yet —
 * an "Add Stickers" button that installs the pack in Relay.
 * The sender's bubble is the same minus the button. Mobile's
 * `StickerPackBubble.kt` is the twin.
 *
 * Chunk bytes download lazily from the hub like every synced
 * attachment: the bubble requests every missing chunk on render,
 * and the title/button come alive once they land.
 */
export function StickerPackBubble({
  transfer,
  isConnected,
  failedAttachments,
  emptyAttachments,
  onRequest,
  onRetry,
  onOpenLightbox,
}: {
  transfer: StickerPackTransfer;
  isConnected: boolean;
  failedAttachments: Set<string>;
  emptyAttachments: Set<string>;
  onRequest: (attachmentId: string, messageId: string) => void;
  onRetry: (attachmentId: string, messageId: string) => void;
  /** Open a complete HD photo/video in the lightbox (App-owned). */
  onOpenLightbox?: (attachmentId: string) => void;
}) {
  const [manifest, setManifest] = useState<PackManifestInfo | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installedHere, setInstalledHere] = useState(false);
  const [failed, setFailed] = useState(false);
  const [, setPacksVersion] = useState(0);

  // Installed check: the local pack store (a pack installed on
  // the phone also lands here through pack sync). The version
  // bump re-renders so `cachedStickerPacks()` re-reads.
  useEffect(() => {
    void listStickerPacks().then(() => setPacksVersion((v) => v + 1));
    return subscribeStickerPacks(() => setPacksVersion((v) => v + 1));
  }, []);
  const installed =
    installedHere ||
    (manifest?.id !== null &&
      manifest?.id !== undefined &&
      cachedStickerPacks().some((pack) => pack.id === manifest.id));

  const missingParts = transfer.parts.filter(
    (part) => part.attachment.localPath === null,
  );
  const failedParts = missingParts.filter((part) =>
    failedAttachments.has(part.attachment.id),
  );
  const allBytesLocal = transfer.complete && missingParts.length === 0;

  // Request-on-render for every missing chunk (the thread's lazy
  // download rule). A failed download never auto-retries — the
  // button below is its deliberate retry. Keyed on the missing
  // ids so a thread re-render does not re-request in flight.
  const requestKey = transfer.parts
    .filter(
      (part) =>
        part.attachment.localPath === null &&
        !failedAttachments.has(part.attachment.id) &&
        !emptyAttachments.has(part.attachment.id),
    )
    .map((part) => `${part.attachment.id}:${part.messageId}`)
    .join("|");
  useEffect(() => {
    // An incomplete transfer (chunk messages deleted / not yet
    // arrived — the remnant of a deleted HD image) can never
    // reassemble: requesting its chunk bytes only storms the
    // phone for files that may be gone. Once sync delivers the
    // last chunk message, complete flips and this requests.
    if (!transfer.complete || !isConnected || requestKey === "") return;
    for (const pair of requestKey.split("|")) {
      const [attachmentId, messageId] = pair.split(":");
      onRequest(attachmentId, messageId);
    }
  }, [requestKey, isConnected, onRequest, transfer.complete]);

  // The pack's own name, once every chunk's bytes are local: the
  // manifest inside the reassembled zip.
  const localPathsKey = transfer.parts
    .map((part) => part.attachment.localPath ?? "")
    .join("|");
  useEffect(() => {
    if (transfer.kind !== "pack" || !allBytesLocal || manifest !== null) return;
    let cancelled = false;
    void (async () => {
      const zipBytes = await reassemblePackZip(transfer);
      if (zipBytes === null || cancelled) return;
      const entries = await readZipEntries(zipBytes);
      const manifestBytes = entries?.get("manifest.json");
      const parsed =
        manifestBytes === undefined
          ? null
          : parseRelayManifest(manifestBytes);
      if (!cancelled && parsed !== null) {
        setManifest({
          id: parsed.id ?? null,
          title: parsed.title,
          stickerCount: parsed.stickers.length,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
    // localPathsKey stands in for the parts' paths landing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allBytesLocal, localPathsKey, transfer.transferId, manifest]);

  const [blobUrl, setBlobUrl] = useState<string | null>(
    () => mediaBlobCache.get(transfer.transferId) ?? null,
  );
  // No <video> mounts in the thread until tapped: mounting one
  // froze WebKitGTK/GStreamer probing on the UI thread (the
  // SyncAttachmentView rule) — an HD video bubble mounting
  // <video controls preload="none"> froze opening the thread
  // even with the blob cached (Kristin 2026-12-03). The tile
  // below is inert; the tap mounts the player, like the
  // lightbox. Reassembly is likewise deferred: a video's bytes
  // are not read/copied until tapped, and an image/sticker
  // reassembles only near the viewport, so opening a thread
  // full of HD media does no bulk work.
  const [mediaRef, nearViewport] =
    useNearViewport<HTMLDivElement>(transfer.transferId);
  const ext0 = transfer.extension ?? "";
  const isVideoTransfer = ["mp4", "mov", "webm", "3gp", "mkv"].includes(ext0);
  useEffect(() => {
    if (transfer.kind === "pack" || !allBytesLocal) return;
    // A video never reassembles into a thread blob: its tile
    // shows an ffmpeg first frame (below) and the lightbox plays
    // it through the runtime player.
    if (isVideoTransfer) return;
    if (!isVideoTransfer && !nearViewport) return;
    if (mediaBlobCache.has(transfer.transferId)) {
      setBlobUrl(mediaBlobCache.get(transfer.transferId) ?? null);
      return;
    }
    let cancelled = false;
    let url: string | null = null;
    void (async () => {
      const bytes = await reassemblePackZip(transfer);
      if (bytes === null || cancelled) return;
      const ext = transfer.extension ?? "";
      const mime =
        ext === "mp4"
          ? "video/mp4"
          : ext === "mov"
            ? "video/quicktime"
            : ext === "webm"
              ? "video/webm"
              : ext === "png"
                ? "image/png"
                : ext === "gif"
                  ? "image/gif"
                  : "image/webp";
      url = URL.createObjectURL(
        new Blob([bytes.buffer as ArrayBuffer], { type: mime }),
      );
      mediaBlobCache.set(transfer.transferId, url);
      if (!cancelled) setBlobUrl(url);
    })();
    return () => {
      // Cached URL stays alive for the next mount.
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allBytesLocal, localPathsKey, transfer.transferId, transfer.kind, nearViewport, isVideoTransfer]);

  // HD video first frame: materialize the reassembled file near
  // the viewport and capture one frame through the ffmpeg
  // sidecar — no webview <video> ever mounts for the tile, so
  // the still cannot freeze the thread (the grey tile with no
  // still was Kristin 2026-12-04). Cached per synthetic id in
  // videoThumbnails, one capture at a time.
  const [videoThumb, setVideoThumb] = useState<string | null>(() =>
    cachedVideoThumbnail(chunkedMediaAttachmentId(transfer)),
  );
  useEffect(() => {
    if (!isVideoTransfer || !allBytesLocal || !nearViewport) return;
    let cancelled = false;
    void (async () => {
      const path = await ensureChunkedMediaFile(transfer);
      if (path === null || cancelled) return;
      // Native capture for MP4/WebM (ffmpeg sidecar lacks H.264
      // decode — forcing it left the tile grey); captureFrame
      // falls back to ffmpeg itself when native fails.
      const thumb = await getVideoThumbnail(
        chunkedMediaAttachmentId(transfer),
        path,
        chunkedMediaMimeType(transfer.extension),
      );
      if (!cancelled && thumb !== null) setVideoThumb(thumb);
    })();
    return () => {
      cancelled = true;
    };
    // localPathsKey re-runs as chunk bytes land.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVideoTransfer, allBytesLocal, nearViewport, localPathsKey, transfer.transferId]);

  if (transfer.kind !== "pack") {
    const ext = transfer.extension ?? "";
    const isVideo = ["mp4", "mov", "webm", "3gp", "mkv"].includes(ext);
    return (
      <div
        className={`sticker-pack-bubble${transfer.kind === "media" ? " chunked-media-bubble" : ""}`}
        ref={mediaRef}
      >
        {isVideo ? (
          <button
            type="button"
            className="sync-video-tile"
            style={{ width: 350, maxWidth: "100%", aspectRatio: "4 / 3" }}
            onClick={(e) => {
              e.stopPropagation();
              // The lightbox is the viewer (like a normal video
              // tile); inline play is only the no-lightbox
              // fallback. A tap that did nothing was the bug
              // (Kristin 2026-12-04).
              if (onOpenLightbox && transfer.complete) {
                onOpenLightbox(chunkedMediaAttachmentId(transfer));
              }
            }}
            aria-label="Play HD video"
            title="Play HD video"
          >
            {videoThumb !== null && (
              <>
                <img
                  src={videoThumb}
                  alt=""
                  className="sync-video-thumb"
                  draggable={false}
                />
                <span className="sync-video-thumb-dim" aria-hidden="true" />
              </>
            )}
            <span className="sync-video-play">
              <PlayOverlayIcon size={44} />
            </span>
          </button>
        ) : blobUrl !== null && ext !== "tgs" ? (
          (
            <img
              loading="lazy"
              decoding="async"
              src={blobUrl}
              // HD photos carry the normal photo classes so they
              // get the 24px rounded corners + clip-path (and the
              // collapsed-stack tile sizing) like every other
              // photo — without them the group front image (and
              // any single HD photo) rendered square-cornered
              // (Kristin 2026-12-04). Stickers stay unclassed:
              // they float square at their own size.
              className={
                transfer.kind === "media" ? "bubble-image photo" : undefined
              }
              draggable={false}
              alt={transfer.kind === "sticker" ? "Sticker" : "Photo"}
              // A complete HD photo opens the lightbox on tap,
              // like a normal photo; a sticker tap opens nothing.
              onClick={
                transfer.kind === "media" &&
                transfer.complete &&
                onOpenLightbox
                  ? (e) => {
                      e.stopPropagation();
                      onOpenLightbox(chunkedMediaAttachmentId(transfer));
                    }
                  : undefined
              }
              style={
                transfer.kind === "sticker"
                  ? { maxWidth: 180, maxHeight: 320, objectFit: "contain" }
                  : {
                      // Uniform gallery tile, cover-cropped like
                      // mobile's collapsed stack (350×474).
                      width: 350,
                      height: 474,
                      maxWidth: "100%",
                      objectFit: "cover",
                      cursor:
                        transfer.complete && onOpenLightbox
                          ? "pointer"
                          : undefined,
                    }
              }
            />
          )
        ) : (
          <span className="sticker-pack-bubble-subtitle">
            {transfer.complete
              ? "Loading…"
              : `${transfer.incoming ? "Receiving" : "Sending"} ${
                  transfer.kind === "sticker"
                    ? "sticker"
                    : isVideo
                      ? "HD video"
                      : "HD image"
                }…`}
          </span>
        )}
        {!transfer.complete && (
          <progress value={transfer.parts.length} max={transfer.total} />
        )}
        {transfer.caption !== "" && <span>{transfer.caption}</span>}
      </div>
    );
  }

  const canInstall =
    transfer.incoming &&
    allBytesLocal &&
    manifest !== null &&
    !installed &&
    !installing;
  const canRetryDownload =
    transfer.incoming && failedParts.length > 0 && !installing;

  const onAddStickers = async () => {
    if (canRetryDownload) {
      for (const part of failedParts) {
        onRetry(part.attachment.id, part.messageId);
      }
      return;
    }
    if (!canInstall) return;
    setInstalling(true);
    setFailed(false);
    const zipBytes = await reassemblePackZip(transfer);
    const outcome =
      zipBytes === null
        ? { ok: false as const }
        : await installReceivedPackZip(zipBytes);
    setInstalling(false);
    if (outcome.ok) setInstalledHere(true);
    else setFailed(true);
  };

  const title =
    manifest !== null && manifest.title.trim() !== ""
      ? manifest.title
      : "Sticker pack";
  const subtitle =
    manifest !== null
      ? `${manifest.stickerCount} stickers`
      : !transfer.complete
        ? "Waiting for the rest of this pack…"
        : failedParts.length > 0
          ? "Couldn't download this pack"
          : formatBytes(
              transfer.parts.reduce(
                (sum, part) => sum + part.attachment.sizeBytes,
                0,
              ),
            );

  return (
    <div className="sticker-pack-bubble">
      <div className="sticker-pack-bubble-head">
        <StickerIcon size={28} />
        <span className="sticker-pack-bubble-main">
          <span className="sticker-pack-bubble-title">{title}</span>
          <span className="sticker-pack-bubble-subtitle">{subtitle}</span>
        </span>
      </div>
      {transfer.incoming && (
        <button
          type="button"
          className="sticker-pack-add-button"
          disabled={!canInstall && !canRetryDownload}
          onClick={(e) => {
            e.stopPropagation();
            void onAddStickers();
          }}
        >
          <StickerIcon size={14} />
          {installed
            ? "Pack added"
            : installing
              ? "Adding pack…"
              : "Add Stickers"}
        </button>
      )}
      {failed && (
        <span className="sticker-pack-bubble-subtitle">
          Couldn&apos;t add this pack. Try again.
        </span>
      )}
    </div>
  );
}

/**
 * A Signal-origin pack sent Relay-to-Relay: pack name plus, on
 * the receiving side, an Add Stickers button that installs in
 * Relay. The install link is internal payload only and is never
 * rendered or linkified. Mobile's SignalStickerPackBubble twin.
 */
export function SignalStickerPackBubble({
  pack,
  incoming,
}: {
  pack: SignalPackMessage;
  incoming: boolean;
}) {
  const [installing, setInstalling] = useState(false);
  const [installedHere, setInstalledHere] = useState(false);
  const [failed, setFailed] = useState(false);
  const [, setPacksVersion] = useState(0);

  useEffect(() => {
    void listStickerPacks().then(() => setPacksVersion((v) => v + 1));
    return subscribeStickerPacks(() => setPacksVersion((v) => v + 1));
  }, []);
  const installed =
    installedHere || cachedStickerPacks().some((item) => item.id === pack.packId);
  const canInstall = incoming && !installed && !installing;

  const onAddStickers = async () => {
    if (!canInstall) return;
    setInstalling(true);
    setFailed(false);
    const outcome = await installReceivedSignalPack(pack);
    setInstalling(false);
    if (outcome.ok) setInstalledHere(true);
    else setFailed(true);
  };

  return (
    <div
      className="sticker-pack-bubble"
      onClick={
        canInstall
          ? (e) => {
              e.stopPropagation();
              void onAddStickers();
            }
          : undefined
      }
    >
      <div className="sticker-pack-bubble-head">
        <StickerIcon size={28} />
        <span className="sticker-pack-bubble-main">
          <span className="sticker-pack-bubble-title">
            {pack.title?.trim() ? pack.title : "Sticker pack"}
          </span>
          {pack.title?.trim() ? (
            <span className="sticker-pack-bubble-subtitle">Sticker pack</span>
          ) : null}
        </span>
      </div>
      {incoming && (
        <button
          type="button"
          className="sticker-pack-add-button"
          disabled={!canInstall}
          onClick={(e) => {
            e.stopPropagation();
            void onAddStickers();
          }}
        >
          <StickerIcon size={14} />
          {installed
            ? "Pack added"
            : installing
              ? "Adding pack…"
              : "Add Stickers"}
        </button>
      )}
      {failed && (
        <span className="sticker-pack-bubble-subtitle">
          Couldn&apos;t add this pack. Try again.
        </span>
      )}
    </div>
  );
}

/** Concatenates the transfer's chunk bytes in order; null when any part is missing. */
async function reassemblePackZip(
  transfer: StickerPackTransfer,
): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (const part of transfer.parts) {
    const localPath = part.attachment.localPath;
    if (localPath === null) return null;
    try {
      const bytes = await readCachedFile(localPath);
      chunks.push(bytes);
      total += bytes.length;
    } catch {
      return null;
    }
  }
  const zipBytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    zipBytes.set(chunk, offset);
    offset += chunk.length;
  }
  return zipBytes;
}

/**
 * One chunked HD photo as a collapsed-stack layer behind the
 * front image (image grouping): materializes the reassembled
 * file and shows it cover-cropped by the stack-layer CSS.
 * Decorative — the stack tap expands; no clicks of its own.
 */
export function ChunkedStackLayer({
  transfer,
}: {
  transfer: StickerPackTransfer;
}) {
  const [url, setUrl] = useState<string | null>(
    () => mediaBlobCache.get(transfer.transferId) ?? null,
  );
  useEffect(() => {
    if (url !== null) return;
    let cancelled = false;
    void (async () => {
      const path = await ensureChunkedMediaFile(transfer);
      if (path === null || cancelled) return;
      try {
        const bytes = await readCachedFile(path);
        if (cancelled) return;
        const blobUrl = URL.createObjectURL(
          new Blob([bytes.buffer as ArrayBuffer], {
            type: chunkedMediaMimeType(transfer.extension),
          }),
        );
        mediaBlobCache.set(transfer.transferId, blobUrl);
        setUrl(blobUrl);
      } catch {
        // Layer stays blank behind the front image.
      }
    })();
    return () => {
      cancelled = true;
    };
    // Re-run when the transfer completes / chunk bytes land:
    // a layer mounting while incomplete stayed blank (grey
    // peek) until a scroll remounted it (Kristin 2026-12-04).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    transfer.transferId,
    transfer.complete,
    transfer.parts.map((part) => part.attachment.localPath ?? "").join("|"),
  ]);
  if (url === null) return null;
  return (
    <img
      className="bubble-image photo"
      src={url}
      draggable={false}
      alt=""
      style={{ objectFit: "cover" }}
    />
  );
}
