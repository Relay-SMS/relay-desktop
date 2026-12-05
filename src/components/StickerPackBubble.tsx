import { useEffect, useRef, useState } from "react";
import { blobDisplayUrlFor, displayUrlFor, readCachedFile } from "../lib/attachments";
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
import { diag } from "../lib/diag";
import { thumbDataUrl } from "../lib/thumb";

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

  // Near-viewport gate for every bulk action below (chunk-byte
  // requests, reassembly, video still): a thread window holds up
  // to 60 messages, and an HD-heavy window mounting must not
  // request/materialize every transfer in it at once — that
  // burst froze opening HD threads (Kristin 2026-12-04). The ref
  // attaches to whichever root renders (pack card or media tile).
  const [mediaRef, nearViewport] =
    useNearViewport<HTMLDivElement>(transfer.transferId);
  const missingParts = transfer.parts.filter(
    (part) => part.attachment.localPath === null,
  );
  const failedParts = missingParts.filter((part) =>
    failedAttachments.has(part.attachment.id),
  );
  const allBytesLocal = transfer.complete && missingParts.length === 0;
  // Stale-path repair, once per mount: every chunk claims a
  // localPath but materialization still fails (file gone/corrupt
  // after a resync/wipe). Chunk requests normally fire only for
  // localPath === null, so without this the bubble sits at
  // "Loading…" forever. Re-requesting each part runs the
  // downloader's stale-path check, which clears and re-downloads
  // only the genuinely missing files.
  const repairRequestedRef = useRef(false);
  const requestStaleRepair = () => {
    if (repairRequestedRef.current || !isConnected) return;
    repairRequestedRef.current = true;
    diag(
      "warn",
      `chunked ${transfer.kind}: materialize failed with all ` +
        `${transfer.parts.length} parts local — stale-path repair`,
    );
    for (const part of transfer.parts) {
      onRequest(part.attachment.id, part.messageId);
    }
  };
  // Materialize failure AFTER the one stale-path repair (or with
  // no connection to repair through): the bubble must not sit at
  // "Loading…"/grey forever — it flips to Couldn't load — Retry.
  // Retry bumps the nonce, re-running the materialize effects;
  // a repeat failure re-requests the stale-path repair.
  const [materializeFailed, setMaterializeFailed] = useState(false);
  const [materializeRetryNonce, setMaterializeRetryNonce] = useState(0);
  const onMaterializeFailure = () => {
    if (repairRequestedRef.current || !isConnected) {
      setMaterializeFailed(true);
    } else {
      requestStaleRepair();
    }
  };
  const retryMaterialize = () => {
    repairRequestedRef.current = false;
    setMaterializeFailed(false);
    setMaterializeRetryNonce((n) => n + 1);
  };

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
  // Chunk ids already requested by this mount: requestKey changes
  // every time a part lands, and re-requesting every still-missing
  // chunk on each landing is O(chunks²) engine/DB lookups for one
  // transfer. The downloader dedupes and re-queues interrupted
  // downloads on reconnect, and a failed chunk waits for the
  // deliberate retry — so once per mount is enough.
  const requestedChunksRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    // An incomplete transfer (chunk messages deleted / not yet
    // arrived — the remnant of a deleted HD image) can never
    // reassemble: requesting its chunk bytes only storms the
    // phone for files that may be gone. Once sync delivers the
    // last chunk message, complete flips and this requests.
    // Near-viewport only: every transfer in the render window
    // requesting all its chunks on thread open froze HD threads.
    if (
      !transfer.complete ||
      !isConnected ||
      !nearViewport ||
      requestKey === ""
    ) {
      return;
    }
    for (const pair of requestKey.split("|")) {
      if (requestedChunksRef.current.has(pair)) continue;
      requestedChunksRef.current.add(pair);
      const [attachmentId, messageId] = pair.split(":");
      onRequest(attachmentId, messageId);
    }
  }, [requestKey, isConnected, nearViewport, onRequest, transfer.complete]);

  // Idle backstop for silently dropped chunk requests: the
  // once-per-mount dedupe above marks a chunk requested before
  // onRequest, so a downstream silent drop (engine hubId not yet
  // set on first connect, DB miss, interrupted with no reconnect)
  // strands it for the whole mount. While chunks are still
  // missing, re-fire at 5s and 20s — the downloader dedupes
  // active/queued ids, so a legitimate queue wait is a no-op.
  // Failed/empty parts stay excluded (deliberate retry below).
  useEffect(() => {
    if (
      !transfer.complete ||
      !isConnected ||
      !nearViewport ||
      requestKey === ""
    ) {
      return;
    }
    const timers = [5000, 20000].map((delay) =>
      window.setTimeout(() => {
        for (const pair of requestKey.split("|")) {
          const [attachmentId, messageId] = pair.split(":");
          onRequest(attachmentId, messageId);
        }
      }, delay),
    );
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [requestKey, isConnected, nearViewport, onRequest, transfer.complete]);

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
      if (cancelled) return;
      if (zipBytes === null) {
        onMaterializeFailure();
        return;
      }
      const entries = await readZipEntries(zipBytes);
      const manifestBytes = entries?.get("manifest.json");
      const parsed =
        manifestBytes === undefined
          ? null
          : parseRelayManifest(manifestBytes);
      if (!cancelled && parsed === null) onMaterializeFailure();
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
  }, [allBytesLocal, localPathsKey, transfer.transferId, manifest, materializeRetryNonce]);

  const [blobUrl, setBlobUrl] = useState<string | null>(
    () => mediaBlobCache.get(transfer.transferId) ?? null,
  );
  // Asset-URL stall fallback (the DetailPane tile rule): an asset
  // URL can hang with neither load nor error, stranding the HD
  // image blank. After 5s unloaded, take the blob fallback once.
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  useEffect(() => {
    if (
      blobUrl === null ||
      loadedUrl === blobUrl ||
      blobUrl.startsWith("blob:") ||
      blobUrl.startsWith("data:")
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      diag(
        "info",
        `chunked ${transfer.kind}: no image load in 5s — blob fallback`,
      );
      void ensureChunkedMediaFile(transfer).then(async (path) => {
        if (path === null) {
          onMaterializeFailure();
          return;
        }
        const url = await blobDisplayUrlFor(
          path,
          chunkedMediaMimeType(transfer.extension),
        ).catch(() => null);
        if (url !== null) {
          mediaBlobCache.set(transfer.transferId, url);
          setBlobUrl(url);
        }
      });
    }, 5000);
    return () => window.clearTimeout(timer);
    // transfer identity is stable per mount; blobUrl drives this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blobUrl, loadedUrl]);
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
    void (async () => {
      // Materialize once (serialized in chunkedMediaFile) and
      // render via the asset URL — reassembling into a JS blob
      // per visible HD image froze the thread at Loading…
      // (Kristin 2026-12-04). Stickers keep the blob path (small,
      // transparency); media photos use the file.
      if (transfer.kind === "media") {
        const path = await ensureChunkedMediaFile(transfer);
        if (path === null) {
          if (!cancelled) onMaterializeFailure();
          return;
        }
        if (cancelled) return;
        const url = await displayUrlFor(path).catch(() => null);
        if (cancelled) return;
        if (url === null) {
          onMaterializeFailure();
          return;
        }
        mediaBlobCache.set(transfer.transferId, url);
        setBlobUrl(url);
        return;
      }
      const bytes = await reassemblePackZip(transfer);
      if (cancelled) return;
      if (bytes === null) {
        onMaterializeFailure();
        return;
      }
      const ext = transfer.extension ?? "";
      const mime =
        ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : "image/webp";
      const url = URL.createObjectURL(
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
  }, [allBytesLocal, localPathsKey, transfer.transferId, transfer.kind, nearViewport, isVideoTransfer, materializeRetryNonce]);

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
      if (path === null) {
        if (!cancelled) onMaterializeFailure();
        return;
      }
      if (cancelled) return;
      // ffmpeg sidecar ONLY, never the native webview probe: the
      // probe reads the whole multi-MB reassembled file into JS
      // and mounts a <video> over it — the documented synchronous
      // WebKitGTK freeze (Kristin 2026-12-04, still freezing on
      // 408d6088 because forceFfmpeg was never wired here). The
      // sidecar lacks H.264 decode, so an MP4 still may stay grey
      // — a grey tile with a play button beats a frozen thread.
      const thumb = await getVideoThumbnail(
        chunkedMediaAttachmentId(transfer),
        path,
        chunkedMediaMimeType(transfer.extension),
        { forceFfmpeg: true },
      );
      if (!cancelled && thumb !== null) setVideoThumb(thumb);
    })();
    return () => {
      cancelled = true;
    };
    // localPathsKey re-runs as chunk bytes land.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVideoTransfer, allBytesLocal, nearViewport, localPathsKey, transfer.transferId, materializeRetryNonce]);

  if (transfer.kind !== "pack") {
    const ext = transfer.extension ?? "";
    const isVideo = ["mp4", "mov", "webm", "3gp", "mkv"].includes(ext);
    return (
      <div
        className={`sticker-pack-bubble${transfer.kind === "media" ? " chunked-media-bubble" : ""}`}
        ref={mediaRef}
        style={
          transfer.kind === "media"
            ? { position: "relative", maxWidth: 350 }
            : undefined
        }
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
              if (failedParts.length > 0) {
                for (const part of failedParts) {
                  onRetry(part.attachment.id, part.messageId);
                }
              } else if (materializeFailed) {
                retryMaterialize();
              } else if (onOpenLightbox && transfer.complete) {
                onOpenLightbox(chunkedMediaAttachmentId(transfer));
              }
            }}
            aria-label="Play HD video"
            title="Play HD video"
          >
            {(videoThumb ?? thumbDataUrl(transfer.thumbBase64)) !== null && (
              <>
                <img
                  src={videoThumb ?? thumbDataUrl(transfer.thumbBase64) ?? ""}
                  style={{ opacity: transfer.complete && allBytesLocal ? 1 : 0.5 }}
                  alt=""
                  className="sync-video-thumb"
                  draggable={false}
                />
                <span className="sync-video-thumb-dim" aria-hidden="true" />
              </>
            )}
            {(failedParts.length > 0 || materializeFailed) && (
              <span className="sync-attachment-label">
                Couldn&apos;t load — tap to retry
              </span>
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
              onLoad={() => setLoadedUrl(blobUrl)}
              onError={() => {
                // Asset URL didn't serve: blob fallback once.
                void ensureChunkedMediaFile(transfer).then(async (path) => {
                  if (path === null) {
                    onMaterializeFailure();
                    return;
                  }
                  const url = await blobDisplayUrlFor(
                    path,
                    chunkedMediaMimeType(transfer.extension),
                  ).catch(() => null);
                  if (url !== null) {
                    mediaBlobCache.set(transfer.transferId, url);
                    setBlobUrl(url);
                  }
                });
              }}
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
          <span
            className="sticker-pack-bubble-subtitle"
            style={
              transfer.kind === "media"
                ? {
                    width: 350,
                    height: 474,
                    maxWidth: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }
                : undefined
            }
          >
            {thumbDataUrl(transfer.thumbBase64) !== null && !transfer.complete ? (
              <img src={thumbDataUrl(transfer.thumbBase64) ?? ""} alt="" style={{ width: "100%", height: "100%", objectFit: "cover", opacity: 0.5 }} />
            ) : failedParts.length > 0 ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  for (const part of failedParts) {
                    onRetry(part.attachment.id, part.messageId);
                  }
                }}
              >
                Couldn't load — Retry
              </button>
            ) : materializeFailed ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  retryMaterialize();
                }}
              >
                Couldn't load — Retry
              </button>
            ) : transfer.complete ? (
              "Loading…"
            ) : (
              `${transfer.incoming ? "Receiving" : "Sending"} ${
                  transfer.kind === "sticker"
                    ? "sticker"
                    : isVideo
                      ? "HD video"
                      : "HD image"
                }…`
            )}
          </span>
        )}
        {!transfer.complete && transfer.kind === "media" ? (
          <progress
            value={transfer.parts.length}
            max={transfer.total}
            style={{
              position: "absolute",
              left: "50%",
              top: "50%",
              transform: "translate(-50%, -50%)",
              width: "55%",
              height: 12,
            }}
          />
        ) : !transfer.complete ? (
          <progress value={transfer.parts.length} max={transfer.total} />
        ) : null}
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
  const canRetryLoad = materializeFailed && !installing;

  const onAddStickers = async () => {
    if (canRetryDownload) {
      for (const part of failedParts) {
        onRetry(part.attachment.id, part.messageId);
      }
      return;
    }
    if (canRetryLoad) {
      retryMaterialize();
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
        : materializeFailed
          ? "Couldn't load this pack"
          : failedParts.length > 0
            ? "Couldn't download this pack"
            : formatBytes(
                transfer.parts.reduce(
                  (sum, part) => sum + part.attachment.sizeBytes,
                  0,
                ),
              );

  return (
    <div className="sticker-pack-bubble" ref={mediaRef}>
      <div className="sticker-pack-bubble-head">
        <StickerIcon size={28} />
        <span className="sticker-pack-bubble-main">
          <span className="sticker-pack-bubble-title">{title}</span>
          <span className="sticker-pack-bubble-subtitle">{subtitle}</span>
        </span>
      </div>
      {(transfer.incoming || canRetryLoad) && (
        <button
          type="button"
          className="sticker-pack-add-button"
          disabled={!canInstall && !canRetryDownload && !canRetryLoad}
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
              : canRetryLoad && !canInstall
                ? "Retry"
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
  isConnected = false,
  onRequest,
}: {
  transfer: StickerPackTransfer;
  isConnected?: boolean;
  onRequest?: (attachmentId: string, messageId: string) => void;
}) {
  const [url, setUrl] = useState<string | null>(
    () => mediaBlobCache.get(transfer.transferId) ?? null,
  );
  // Near-viewport only: every collapsed group in the render
  // window materializing + reading + decoding its peek layers
  // on thread open froze HD threads (Kristin 2026-12-04). The
  // wrapper always renders so the observer has an element.
  const [layerRef, nearViewport] =
    useNearViewport<HTMLDivElement>(transfer.transferId);
  const requestedChunksRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!nearViewport || !transfer.complete) return;
    // The peek layer's own chunk bytes: its leader bubble is
    // hidden inside the collapsed group, so nothing else
    // requests them until the group expands.
    if (isConnected && onRequest) {
      for (const part of transfer.parts) {
        if (part.attachment.localPath !== null) continue;
        const key = `${part.attachment.id}:${part.messageId}`;
        if (requestedChunksRef.current.has(key)) continue;
        requestedChunksRef.current.add(key);
        onRequest(part.attachment.id, part.messageId);
      }
    }
    if (url !== null) return;
    let cancelled = false;
    void (async () => {
      const path = await ensureChunkedMediaFile(transfer);
      if (path === null || cancelled) return;
      try {
        const blobUrl = await displayUrlFor(path);
        if (cancelled) return;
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
    nearViewport,
    isConnected,
    onRequest,
    transfer.parts.map((part) => part.attachment.localPath ?? "").join("|"),
  ]);
  return (
    <div ref={layerRef} style={{ width: "100%", height: "100%" }}>
      {url !== null && (
        <img
          className="bubble-image photo"
          loading="lazy"
          decoding="async"
          src={url}
          draggable={false}
          alt=""
          style={{ objectFit: "cover" }}
          onError={() => {
            // Asset URL didn't serve: blob fallback once, and
            // replace the cached dead URL so the front bubble
            // doesn't inherit it (Kristin 2026-12-04).
            void ensureChunkedMediaFile(transfer).then(async (path) => {
              if (path === null) return;
              const blobUrl = await blobDisplayUrlFor(
                path,
                chunkedMediaMimeType(transfer.extension),
              ).catch(() => null);
              if (blobUrl !== null) {
                mediaBlobCache.set(transfer.transferId, blobUrl);
                setUrl(blobUrl);
              }
            });
          }}
        />
      )}
    </div>
  );
}
