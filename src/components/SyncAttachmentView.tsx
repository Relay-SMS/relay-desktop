import { useCallback, useEffect, useRef, useState } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  absolutePathFor,
  blobDisplayUrlFor,
  cachedDisplayUrl,
  cachedThumbnailUrl,
  ensurePhotoThumbnail,
  decryptNoteFileToTemp,
  deleteAttachmentFile,
  displayUrlFor,
  readCachedFile,
} from "../lib/attachments";
import { decryptNoteBytes } from "../lib/notesCrypto";
import { diag } from "../lib/diag";
import { fileIconKind, type FileIconKind } from "../lib/fileTypeIcon";
import { imageHasAlpha, stickerVerdictBySize } from "../lib/stickers";
import type { SyncAttachment } from "../lib/types";
import { useNearViewport } from "../lib/useNearViewport";
import {
  cachedVideoThumbnail,
  getVideoThumbnail,
  shouldCaptureVideoThumbnail,
} from "../lib/videoThumbnails";
import { thumbDataUrl } from "../lib/thumb";
import {
  DocumentIcon,
  DocumentPdfIcon,
  DocumentTextIcon,
  DownloadIcon,
  MicIcon,
  PersonCircleIcon,
  PlayOverlayIcon,
} from "./icons";
import { VoicePlayer } from "./VoicePlayer";
import { TgsArt } from "./StickerArt";

/** Human size for a synced attachment placeholder ("412 KB", "3.2 MB"). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Honest label for a synced MMS attachment: "Photo · 412 KB",
 * "Voice message · 0:12", "report.pdf · 84 KB" — what the file IS,
 * shown while its bytes are still on the phone.
 */
export function syncAttachmentLabel(attachment: SyncAttachment): string {
  const { name, size } = syncAttachmentFileParts(attachment);
  return size === "" ? name : `${name} · ${size}`;
}

/**
 * The file row's two lines, split: the name ("Photo",
 * "Voice message · 0:12", "report.pdf") and the size ("412 KB",
 * "" when unknown — a size of 0 in synced metadata means
 * "unknown", not empty; see syncAttachmentLabel). The row renders
 * the name on its own line, the size underneath in smaller,
 * dimmer text. The row tap opens the file; a download icon
 * saves a copy.
 */
export function syncAttachmentFileParts(attachment: SyncAttachment): {
  name: string;
  size: string;
} {
  // Round 59 — a size of 0 in synced metadata means "unknown", not
  // empty (the phone's MMS import stores 0 for every imported part):
  // never render "· 0 B" — the label reads without a size then
  // ("Photo", "Audio", "report.pdf").
  const size =
    attachment.sizeBytes > 0 ? formatBytes(attachment.sizeBytes) : "";
  const kind = attachment.mimeType.split("/")[0];
  if (kind === "image") return { name: "Photo", size };
  if (kind === "video") return { name: "Video", size };
  if (kind === "audio") {
    const seconds = attachment.durationMs
      ? Math.round(attachment.durationMs / 1000)
      : 0;
    // A voice message's duration IS its label — no size line.
    if (seconds > 0) {
      return {
        name: `Voice message · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
        size: "",
      };
    }
    return { name: "Audio", size };
  }
  return { name: attachment.fileName ?? "File", size };
}

/** The file row's type icon, by the shared file-type mapping. */
function FileTypeIcon({ kind }: { kind: FileIconKind }) {
  switch (kind) {
    case "audio":
      return <MicIcon size={20} />;
    case "pdf":
      return <DocumentPdfIcon size={20} />;
    case "text":
      return <DocumentTextIcon size={20} />;
    case "contact":
      return <PersonCircleIcon size={20} />;
    case "document":
      return <DocumentIcon size={20} />;
  }
}

/**
 * The file row: the type icon + name on one line, the size
 * underneath in smaller, dimmer text, and a download icon at the
 * right edge. The whole row is the open target (tap opens in the
 * system viewer, stopPropagation so the bubble menu stays shut);
 * the download icon saves a copy through App's `requestSave`
 * plumbing and never opens. No "Open" pill — the row itself is
 * the affordance. Both file-row sites (the no-display-URL
 * fallback and the every-other-file return) render through here.
 */
function FileRow({
  attachment,
  onOpen,
  onSave,
}: {
  attachment: SyncAttachment;
  onOpen: () => void;
  onSave?: (attachment: SyncAttachment) => void;
}) {
  const { name, size } = syncAttachmentFileParts(attachment);
  return (
    <div
      className="sync-attachment sync-file-row"
      role="button"
      tabIndex={0}
      title={`Open ${name}`}
      aria-label={`Open ${name}`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          onOpen();
        }
      }}
    >
      <span className="sync-file-main">
        <span className="sync-file-head">
          <FileTypeIcon
            kind={fileIconKind(attachment.fileName, attachment.mimeType)}
          />
          <span className="sync-attachment-label">{name}</span>
        </span>
        {size !== "" && <span className="sync-file-size">{size}</span>}
      </span>
      {onSave && (
        <button
          type="button"
          className="sync-file-download"
          aria-label={`Download ${name}`}
          title="Download"
          onClick={(e) => {
            e.stopPropagation();
            onSave(attachment);
          }}
        >
          <DownloadIcon size={20} />
        </button>
      )}
    </div>
  );
}

function mediaKind(mimeType: string): "image" | "video" | "audio" | "file" {
  const top = mimeType.split("/")[0];
  if (top === "image") return "image";
  if (top === "video") return "video";
  if (top === "audio") return "audio";
  return "file";
}

interface SyncAttachmentViewProps {
  attachment: SyncAttachment;
  messageId: string;
  /** Download progress for this attachment, when downloading. */
  progress?: { received: number; total: number };
  /** True once the download failed for good (tap-to-retry). */
  failed: boolean;
  /**
   * True once a download attempt confirmed the file empty (a
   * verified 0-byte transfer) — the placeholder says so, with no
   * retry. A size of 0 in the metadata means "unknown", not empty.
   */
  empty: boolean;
  isConnected: boolean;
  /** Outgoing = the voice player renders white on blue. */
  isOutgoing: boolean;
  onRequest: (
    attachmentId: string,
    messageId: string,
    isNote?: boolean,
  ) => void;
  onRetry: (attachmentId: string, messageId: string) => void;
  /** Save a copy (App's `requestSave`); absent = no download icon. */
  onSave?: (attachment: SyncAttachment) => void;
  /**
   * Open an image/video in the in-app lightbox. Absent outside the
   * desktop app (the preview has no lightbox) — images/videos fall
   * back to the system viewer there.
   */
  onOpenLightbox?: (attachmentId: string) => void;
  /** The message body is empty (or emoji-only) — the sticker check's text arm. */
  noText?: boolean;
  /**
   * Report an attachment as a sticker (classified by its rendered
   * dimensions + the PNG alpha check). Absent outside the desktop
   * app (the preview has no sticker set) — no reporting there.
   */
  onReportSticker?: (attachmentId: string) => void;
  /**
   * This attachment is a sticker (ThreadView-owned: App's
   * `stickerIds` set or the metadata check). A sticker renders
   * 240×240 and square (`.bubble-image.sticker`) like a local
   * sticker — never the 350px media width, never rounded — and its
   * placeholder reserves the same 240px box so the swap grows
   * nothing.
   */
  isSticker?: boolean;
}

/**
 * One synced MMS attachment, by state (Slice 4 §2.6): placeholder →
 * downloading (subtle spinner + percent) → real media (an `<img>` /
 * a click-to-play video tile / the voice mini-player / file row) →
 * failed (tap-to-retry) or confirmed-empty (the phone's file is
 * genuinely 0 bytes — no retry, the file won't grow). Downloads are
 * lazy only: the request fires when the thread renders a
 * placeholder whose bytes are missing and the phone is connected.
 * A failed download never auto-retries (scrolling must not restart
 * a download the phone already refused).
 *
 * Display URL: `convertFileSrc` first, Blob-URL fallback on error
 * (the asset protocol's app-data scope is a device check) — images
 * only. Clicking a photo or a video tile opens the in-app lightbox;
 * a video renders a dark tile with a big CENTRED play button (the
 * old small bottom-right one overlapped the timestamp), a captured
 * frame behind the button when one is available — NO `<video>`
 * element mounts in the thread (mounting one froze the thread at the
 * same spot every time: WebKitGTK/GStreamer probing the MMS 3GP on
 * the UI thread). The lightbox is the one place a video element
 * mounts. Audio never needs a display URL — the voice player reads
 * the cached bytes itself. Media clicks stop propagation — the
 * bubble's tap opens the popup, and a tap on a photo must not.
 */
export function SyncAttachmentView({
  attachment,
  messageId,
  progress,
  failed,
  empty,
  isConnected,
  isOutgoing,
  onRequest,
  onRetry,
  onSave,
  onOpenLightbox,
  noText = false,
  onReportSticker,
  isSticker = false,
}: SyncAttachmentViewProps) {
  const localPath = attachment.localPath;
  // The display URL, from the cache when a previous mount resolved
  // it — leaving a conversation and coming back remounts with the
  // URL already in hand (no null-src flash, no re-resolve). Note
  // images never take the cached URL: their cached file holds
  // ciphertext, so the display URL is a Blob URL of DECRYPTED
  // bytes, built fresh per mount (below).
  const [src, setSrc] = useState<string | null>(() =>
    localPath !== null && !attachment.isNote
      ? (cachedThumbnailUrl(localPath) ?? cachedDisplayUrl(localPath))
      : null,
  );
  const [loadFailed, setLoadFailed] = useState(false);
  const fallbackTriedRef = useRef(false);
  // Round 36: a note file opens from a DECRYPTED temp file (the
  // cached bytes are the envelope) — the temp is wiped 60s after
  // the open, or on unmount, whichever comes first.
  const tempWipeTimerRef = useRef<number | null>(null);
  const tempPathRef = useRef<string | null>(null);
  useEffect(() => {
    return () => {
      if (tempWipeTimerRef.current !== null) {
        window.clearTimeout(tempWipeTimerRef.current);
      }
      if (tempPathRef.current !== null) {
        void deleteAttachmentFile(tempPathRef.current);
      }
    };
  }, []);
  // The captured video frame, once available — null while capturing
  // or when capture failed (the tile stays the plain dark tile).
  const [thumbnail, setThumbnail] = useState<string | null>(() =>
    cachedVideoThumbnail(attachment.id) ?? thumbDataUrl(attachment.thumbBase64),
  );
  // Off-screen video tiles capture nothing: the ref sits on the
  // video tile button (it mounts only once the download lands —
  // the callback ref observes it when it appears). The id labels
  // the hook's TEMP-DIAG rescue lines.
  const [tileRef, nearViewport] = useNearViewport<HTMLButtonElement>(
    attachment.id,
  );

  const isTgs =
    attachment.mimeType === "application/x-tgsticker" ||
    (attachment.fileName ?? "").toLowerCase().endsWith(".tgs");
  const label = isTgs ? "Sticker" : syncAttachmentLabel(attachment);
  const kind = mediaKind(attachment.mimeType);
  // Round B — a .tgs sticker's bytes, read once cached for the
  // lottie-web render (it has no image URL to hand an <img>).
  const [tgsBytes, setTgsBytes] = useState<Uint8Array | null>(null);
  useEffect(() => {
    if (!isTgs || localPath === null || attachment.isNote) return;
    let cancelled = false;
    void readCachedFile(localPath)
      .then((bytes) => {
        if (!cancelled) setTgsBytes(bytes);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isTgs, localPath, attachment.isNote]);

  // Request-on-render: missing bytes + connected + not failed and
  // not confirmed-empty (an empty file won't grow on re-request).
  useEffect(() => {
    if (localPath !== null || failed || empty || !isConnected) return;
    onRequest(attachment.id, messageId, attachment.isNote);
  }, [attachment.id, attachment.isNote, localPath, failed, empty, isConnected, messageId, onRequest]);

  // Resolve the display URL when the cached path lands (or changes).
  // Images only: video is a click-to-play tile (no <video> element,
  // no display URL) and audio reads the cached bytes itself.
  // Round 36: a NOTE image resolves differently — its cached file
  // holds the AES-256-GCM envelope, so the view reads the bytes,
  // decrypts them in memory, and renders a Blob URL of the
  // plaintext. The Blob URL is revoked on cleanup; it never enters
  // the display-URL cache.
  useEffect(() => {
    let cancelled = false;
    let noteBlobUrl: string | null = null;
    fallbackTriedRef.current = false;
    setLoadFailed(false);
    if (localPath === null || kind !== "image") {
      setSrc(null);
      return;
    }
    if (attachment.isNote) {
      readCachedFile(localPath)
        .then((envelope) => decryptNoteBytes(envelope))
        .then((plaintext) => {
          if (cancelled) return;
          noteBlobUrl = URL.createObjectURL(
            new Blob([plaintext as BlobPart], {
              type: attachment.mimeType,
            }),
          );
          setSrc(noteBlobUrl);
        })
        .catch(() => {
          if (!cancelled) setSrc(null);
        });
      return () => {
        cancelled = true;
        if (noteBlobUrl !== null) URL.revokeObjectURL(noteBlobUrl);
      };
    }
    ensurePhotoThumbnail(localPath, attachment.mimeType)
      .then((thumb) => thumb ?? displayUrlFor(localPath))
      .then((url) => {
        if (!cancelled) setSrc(url);
      })
      .catch(() => {
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [localPath, kind, attachment.isNote, attachment.mimeType]);

  // Video thumbnail: the same discipline as the Videos tab — only
  // for a downloaded video whose tile is visible (the capture
  // itself is queued + timed out inside videoThumbnails.ts, one
  // at a time across every tile). MP4/WebM probe the cached bytes
  // from a blob URL; 3GP/3GPP and anything else go to the ffmpeg
  // sidecar instead (out of process, never the webview probe).
  // Null = capture failed — the plain dark tile stays. Round 36:
  // note videos skip the capture entirely — their cached bytes are
  // the encrypted envelope, which no probe can read.
  useEffect(() => {
    if (localPath === null || attachment.isNote) return;
    if (
      !shouldCaptureVideoThumbnail({
        isVideo: kind === "video",
        downloaded: localPath !== null,
        nearViewport,
      })
    ) {
      return;
    }
    let cancelled = false;
    void getVideoThumbnail(
      attachment.id,
      localPath,
      attachment.mimeType,
      attachment.mimeType === "video/mp4" ||
        attachment.mimeType === "video/quicktime"
        ? { forceFfmpeg: true }
        : undefined,
    ).then((thumb) => {
      if (!cancelled && thumb !== null) setThumbnail(thumb);
    });
    return () => {
      cancelled = true;
    };
  }, [
    kind,
    localPath,
    nearViewport,
    attachment.id,
    attachment.mimeType,
    attachment.isNote,
  ]);

  // The asset URL didn't serve (scope behavior is a device check):
  // the cached Blob-URL fallback instead (owned by the display-URL
  // cache — shared with the tiles and the lightbox, revoked only
  // on eviction). When that fails too (an undecodable format, e.g.
  // HEIC), fall back to the file row — the system viewer may still
  // open it. Never for a note image: its `src` is already a Blob
  // URL of decrypted bytes, and the fallback would read the cached
  // ENVELOPE as the image — a failed note image goes straight to
  // the file row.
  const handleMediaError = useCallback(async () => {
    if (attachment.isNote) {
      setLoadFailed(true);
      return;
    }
    if (fallbackTriedRef.current || localPath === null) {
      setLoadFailed(true);
      return;
    }
    fallbackTriedRef.current = true;
    try {
      setSrc(await blobDisplayUrlFor(localPath, attachment.mimeType));
    } catch {
      setLoadFailed(true);
    }
  }, [localPath, attachment.mimeType, attachment.isNote]);

  // A photo's real size, once it renders — a square PNG with no
  // text is a sticker (the metadata arms can't see incoming
  // stickers, whose width/height arrive null). Reported here so a
  // sticker the thread renders is classified even when the Photos
  // tab never opens: 512×512 outright, any other square size when
  // the file carries an alpha channel (photos are RGB). The thread
  // keeps showing it — the report only takes it out of the Photos
  // tab and the lightbox list. Note photos skip the check: a note
  // photo is a photo, never a sticker (and the byte check would
  // read ciphertext).
  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    if (!onReportSticker || attachment.isNote) return;
    const img = e.currentTarget;
    const verdict = stickerVerdictBySize(
      attachment.mimeType,
      img.naturalWidth,
      img.naturalHeight,
      noText,
    );
    if (verdict === "sticker") {
      onReportSticker(attachment.id);
      return;
    }
    if (verdict === "maybe" && localPath !== null) {
      void readCachedFile(localPath)
        .then((bytes) => {
          if (imageHasAlpha(bytes)) {
            onReportSticker(attachment.id);
          }
        })
        .catch(() => {});
    }
  };

  const openInSystemViewer = async () => {
    if (localPath === null) return;
    // A note file opens from a DECRYPTED temp file — the cached
    // file holds ciphertext, which no viewer can read. The temp
    // wipes 60s after the open (above).
    if (attachment.isNote) {
      try {
        const tempPath = await decryptNoteFileToTemp(localPath);
        tempPathRef.current = tempPath;
        await openPath(await absolutePathFor(tempPath));
        if (tempWipeTimerRef.current !== null) {
          window.clearTimeout(tempWipeTimerRef.current);
        }
        tempWipeTimerRef.current = window.setTimeout(() => {
          if (tempPathRef.current !== null) {
            void deleteAttachmentFile(tempPathRef.current);
            tempPathRef.current = null;
          }
        }, 60_000);
      } catch (e: unknown) {
        diag(
          "error",
          `note media open failed: ${e instanceof Error ? e.message : "unknown"}`,
        );
      }
      return;
    }
    try {
      await openPath(await absolutePathFor(localPath));
    } catch (e: unknown) {
      // TEMP-DIAG: the viewer refused the file (message only — the
      // path itself carries the hub id). Images/videos open the
      // lightbox now, so a failed open here is silent in the UI (the
      // file rows keep their old silent behavior); the lightbox
      // shows its own retry state for unplayable media.
      diag("error", `media open failed: ${e instanceof Error ? e.message : "unknown"}`);
    }
  };

  // Reserve the final media box from the first paint: the placeholder,
  // the resolving row and the image/video all occupy the same box, so
  // nothing grows as media loads and the thread never drifts up onto
  // older messages. The synced metadata carries the real dimensions;
  // without them a 4:3 box is closer than nothing (a square sticker
  // still grows 60px, not 240px).
  const isVisualMedia = kind === "image" || kind === "video" || isTgs;
  // Every still image renders at the mockup's slightly-taller
  // 223:302 proportion (cover-cropped), placeholder and loaded
  // alike, so the swap grows nothing. GIFs and video keep their
  // own aspect; stickers stay square.
  const mediaAspect =
    kind === "image" && !isSticker && attachment.mimeType !== "image/gif"
      ? "223 / 302"
      : attachment.width &&
          attachment.height &&
          attachment.width > 0 &&
          attachment.height > 0
        ? `${attachment.width} / ${attachment.height}`
        : "4 / 3";
  const mediaPlaceholderClass = isVisualMedia
    ? `sync-media-placeholder${isSticker ? " sticker" : ""}`
    : "";

  if (localPath === null) {
    if (empty) {
      return (
        <div
          className={`sync-attachment ${mediaPlaceholderClass}`.trimEnd()}
          style={isVisualMedia ? { aspectRatio: mediaAspect } : undefined}
        >
          <span className="sync-attachment-label">{label}</span>
          <span className="sync-attachment-note">
            This file is empty — there&apos;s nothing to show.
          </span>
        </div>
      );
    }
    if (failed) {
      return (
        <button
          type="button"
          className={`sync-attachment failed ${mediaPlaceholderClass}`.trimEnd()}
          style={isVisualMedia ? { aspectRatio: mediaAspect } : undefined}
          onClick={(e) => {
            e.stopPropagation();
            onRetry(attachment.id, messageId);
          }}
          title="Tap to retry the download"
        >
          {thumbnail !== null && <img src={thumbnail} alt="" className="sync-video-thumb" style={{ opacity: 0.5 }} draggable={false} />}
          <span className="sync-attachment-label">{label}</span>
          <span className="sync-attachment-note">
            Couldn&apos;t download — tap to retry
          </span>
        </button>
      );
    }
    if (progress) {
      const percent =
        progress.total > 0
          ? Math.round((progress.received / progress.total) * 100)
          : null;
      return (
        <div
          className={`sync-attachment downloading ${mediaPlaceholderClass}`.trimEnd()}
          style={isVisualMedia ? { aspectRatio: mediaAspect } : undefined}
        >
          {thumbnail !== null && <img src={thumbnail} alt="" className="sync-video-thumb" style={{ opacity: 0.5 }} draggable={false} />}
          <span className="sync-attachment-label">{label}</span>
          <span className="sync-attachment-downloading">
            <span className="sync-download-spinner" aria-hidden="true" />
            {percent !== null ? `Downloading… ${percent}%` : "Downloading…"}
          </span>
        </div>
      );
    }
    return (
      <div
        className={`sync-attachment ${mediaPlaceholderClass}`.trimEnd()}
        style={isVisualMedia ? { aspectRatio: mediaAspect } : undefined}
      >
        <span className="sync-attachment-label">{label}</span>
      </div>
    );
  }

  // Round B — a .tgs sticker renders through lottie-web at the
  // sticker size, like a local pack sticker. Until its bytes land
  // it holds the sticker box with the honest label.
  if (isTgs) {
    if (tgsBytes === null) {
      return (
        <div
          className={`sync-attachment ${mediaPlaceholderClass}`.trimEnd()}
          style={{ aspectRatio: mediaAspect }}
        >
          <span className="sync-attachment-label">{label}</span>
        </div>
      );
    }
    return (
      <TgsArt
        bytes={tgsBytes}
        label={attachment.fileName ?? "Sticker"}
        className="bubble-image sync-media sticker"
      />
    );
  }

  // Audio plays in the thread's own mini-player (mobile's
  // AudioMessageBubble): the player reads the cached bytes itself,
  // so it needs no display URL and mounts as soon as the download
  // lands. Unplayable bytes fall back to the file row (row tap
  // opens the system player) inside the player.
  if (kind === "audio") {
    return (
      <VoicePlayer
        attachment={attachment}
        label={label}
        isOutgoing={isOutgoing}
        onOpenInSystemViewer={openInSystemViewer}
        onSave={onSave}
      />
    );
  }

  // Video is click-to-play (Fix 8) — before the display-URL check,
  // because a video has no display URL at all. NO <video> element
  // mounts until she taps: mounting one froze the thread at the
  // same spot every time (WebKitGTK/GStreamer probing the MMS 3GP
  // on the UI thread). Tap opens the lightbox, where the video plays
  // (the lightbox is the one place a video element mounts); without
  // a lightbox (the preview) the tap opens the system viewer. The
  // play button is big and CENTRED — the old small bottom-right one
  // overlapped the timestamp (image-54). A captured frame fills
  // the tile behind the play button when one is available (the
  // effect above, same discipline as the Videos tab) — the frame
  // is a plain `<img>`, never a `<video>` element.
  if (kind === "video") {
    return (
      <button
        type="button"
        ref={tileRef}
        className="sync-video-tile"
        style={{ aspectRatio: mediaAspect }}
        onClick={(e) => {
          e.stopPropagation();
          if (onOpenLightbox) onOpenLightbox(attachment.id);
          else void openInSystemViewer();
        }}
        aria-label={label}
        title={label}
      >
        {thumbnail !== null && (
          <>
            <img
              src={thumbnail}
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
    );
  }

  if (loadFailed || src === null) {
    if (!loadFailed && isVisualMedia) {
      // Display URL still resolving — hold the media box so the image
      // landing changes nothing.
      return (
        <div
          className={`sync-attachment ${mediaPlaceholderClass}`.trimEnd()}
          style={{ aspectRatio: mediaAspect }}
        >
          <span className="sync-attachment-label">{label}</span>
        </div>
      );
    }
    // No display URL yet (resolving), or the media won't render in the
    // webview at all — the file row is the honest fallback.
    return (
      <FileRow
        attachment={attachment}
        onOpen={() => void openInSystemViewer()}
        onSave={onSave}
      />
    );
  }

  if (kind === "image") {
    return (
      <img
        className={isSticker ? "bubble-image sync-media sticker" : "bubble-image sync-media"}
        loading="lazy"
        decoding="async"
        src={src}
        draggable={false}
        alt={attachment.fileName ?? "Photo"}
        onClick={(e) => {
          e.stopPropagation();
          if (onOpenLightbox) onOpenLightbox(attachment.id);
          else void openInSystemViewer();
        }}
        onLoad={handleImageLoad}
        onError={() => void handleMediaError()}
        style={{ aspectRatio: mediaAspect }}
      />
    );
  }
  // Every other file: a tappable row — the system app is the
  // playback story.
  return (
    <FileRow
      attachment={attachment}
      onOpen={() => void openInSystemViewer()}
      onSave={onSave}
    />
  );
}
