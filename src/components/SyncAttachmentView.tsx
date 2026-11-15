import { useEffect, useRef, useState } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  absolutePathFor,
  displayUrlFor,
  readCachedFile,
} from "../lib/attachments";
import type { SyncAttachment } from "../lib/types";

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
  const size = formatBytes(attachment.sizeBytes);
  const kind = attachment.mimeType.split("/")[0];
  if (kind === "image") return `Photo · ${size}`;
  if (kind === "video") return `Video · ${size}`;
  if (kind === "audio") {
    const seconds = attachment.durationMs
      ? Math.round(attachment.durationMs / 1000)
      : 0;
    return seconds > 0
      ? `Voice message · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
      : `Audio · ${size}`;
  }
  return `${attachment.fileName ?? "File"} · ${size}`;
}

function mediaKind(mimeType: string): "image" | "video" | "audio" | "file" {
  const top = mimeType.split("/")[0];
  if (top === "image") return "image";
  if (top === "video") return "video";
  if (top === "audio") return "audio";
  return "file";
}

/**
 * Audio the webview can play inline. Voice clips are AMR-NB in a 3GP
 * container (`audio/3gpp`) — no desktop browser plays AMR natively —
 * so they render as a file row with "Open" (system player) instead.
 */
const PLAYABLE_AUDIO = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/webm",
]);

interface SyncAttachmentViewProps {
  attachment: SyncAttachment;
  messageId: string;
  /** Download progress for this attachment, when downloading. */
  progress?: { received: number; total: number };
  /** True once the download failed for good (tap-to-retry). */
  failed: boolean;
  isConnected: boolean;
  onRequest: (attachmentId: string, messageId: string) => void;
  onRetry: (attachmentId: string, messageId: string) => void;
}

/**
 * One synced MMS attachment, by state (Slice 4 §2.6): placeholder →
 * downloading (subtle spinner + percent) → real media (`<img>` /
 * `<video controls>` / `<audio controls>` / file row) → failed
 * (tap-to-retry). Downloads are lazy only: the request fires when the
 * thread renders a placeholder whose bytes are missing and the phone
 * is connected. A failed download never auto-retries (scrolling must
 * not restart a download the phone already refused).
 *
 * Display URL: `convertFileSrc` first, Blob-URL fallback on error
 * (the asset protocol's app-data scope is a device check). Clicking
 * a photo opens the system viewer; video plays inline via its
 * controls, with an Open affordance beside it (the controls need the
 * click). Media clicks stop propagation — the bubble's tap opens the
 * popup, and a tap on a photo must not.
 */
export function SyncAttachmentView({
  attachment,
  messageId,
  progress,
  failed,
  isConnected,
  onRequest,
  onRetry,
}: SyncAttachmentViewProps) {
  const localPath = attachment.localPath;
  const [src, setSrc] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const blobUrlRef = useRef<string | null>(null);
  const fallbackTriedRef = useRef(false);

  // Request-on-render: missing bytes + connected + not failed.
  useEffect(() => {
    if (localPath !== null || failed || !isConnected) return;
    onRequest(attachment.id, messageId);
  }, [attachment.id, localPath, failed, isConnected, messageId, onRequest]);

  // Resolve the display URL when the cached path lands (or changes).
  useEffect(() => {
    let cancelled = false;
    fallbackTriedRef.current = false;
    setLoadFailed(false);
    if (localPath === null) {
      setSrc(null);
      return;
    }
    displayUrlFor(localPath)
      .then((url) => {
        if (!cancelled) setSrc(url);
      })
      .catch(() => {
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [localPath]);

  // Revoke the Blob-URL fallback when it is replaced or unmounted.
  useEffect(() => {
    const current = blobUrlRef.current;
    return () => {
      if (current) URL.revokeObjectURL(current);
    };
  }, [src]);

  // The asset URL didn't serve (scope behavior is a device check):
  // read the bytes back and render a Blob URL instead. When that
  // fails too (an undecodable format, e.g. HEIC), fall back to the
  // file row — the system viewer may still open it.
  const handleMediaError = async () => {
    if (fallbackTriedRef.current || localPath === null) {
      setLoadFailed(true);
      return;
    }
    fallbackTriedRef.current = true;
    try {
      const bytes = await readCachedFile(localPath);
      const blob = new Blob([bytes as BlobPart], {
        type: attachment.mimeType,
      });
      const url = URL.createObjectURL(blob);
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = url;
      setSrc(url);
    } catch {
      setLoadFailed(true);
    }
  };

  const openInSystemViewer = async () => {
    if (localPath === null) return;
    try {
      await openPath(await absolutePathFor(localPath));
    } catch {
      // No viewer, or the file vanished — nothing to show.
    }
  };

  const label = syncAttachmentLabel(attachment);
  const kind = mediaKind(attachment.mimeType);

  // Reserve the final media box from the first paint: the placeholder,
  // the resolving row and the image/video all occupy the same box, so
  // nothing grows as media loads and the thread never drifts up onto
  // older messages. The synced metadata carries the real dimensions;
  // without them a 4:3 box is closer than nothing (a square sticker
  // still grows 60px, not 240px).
  const isVisualMedia = kind === "image" || kind === "video";
  const mediaAspect =
    attachment.width &&
    attachment.height &&
    attachment.width > 0 &&
    attachment.height > 0
      ? `${attachment.width} / ${attachment.height}`
      : "4 / 3";
  const mediaPlaceholderClass = isVisualMedia
    ? "sync-media-placeholder"
    : "";

  if (localPath === null) {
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

  if (loadFailed || src === null) {
    if (!loadFailed && isVisualMedia) {
      // Display URL still resolving — hold the media box so the image
      // landing changes nothing.
      return (
        <div
          className="sync-attachment sync-media-placeholder"
          style={{ aspectRatio: mediaAspect }}
        >
          <span className="sync-attachment-label">{label}</span>
        </div>
      );
    }
    // No display URL yet (resolving), or the media won't render in the
    // webview at all — the file row with Open is the honest fallback.
    return (
      <div className="sync-attachment sync-file-row">
        <span className="sync-attachment-label">{label}</span>
        <button
          type="button"
          className="sync-file-open"
          onClick={(e) => {
            e.stopPropagation();
            void openInSystemViewer();
          }}
        >
          Open
        </button>
      </div>
    );
  }

  if (kind === "image") {
    return (
      <img
        className="bubble-image sync-media"
        src={src}
        draggable={false}
        alt={attachment.fileName ?? "Photo"}
        onClick={(e) => {
          e.stopPropagation();
          void openInSystemViewer();
        }}
        onError={() => void handleMediaError()}
        style={{ aspectRatio: mediaAspect }}
      />
    );
  }
  if (kind === "video") {
    return (
      <div
        className="sync-media-wrap"
        onClick={(e) => e.stopPropagation()}
      >
        <video
          className="sync-media-video"
          src={src}
          controls
          preload="metadata"
          onError={() => void handleMediaError()}
          style={{ aspectRatio: mediaAspect }}
        />
        <button
          type="button"
          className="sync-file-open"
          onClick={() => void openInSystemViewer()}
        >
          Open in viewer
        </button>
      </div>
    );
  }
  if (kind === "audio" && PLAYABLE_AUDIO.has(attachment.mimeType.toLowerCase())) {
    return (
      <div
        className="sync-media-wrap"
        onClick={(e) => e.stopPropagation()}
      >
        <audio
          className="sync-media-audio"
          src={src}
          controls
          preload="metadata"
          onError={() => void handleMediaError()}
        />
      </div>
    );
  }
  // Voice messages (AMR) and every other file: a row with Open — the
  // system player / app is the playback story.
  return (
    <div className="sync-attachment sync-file-row">
      <span className="sync-attachment-label">{label}</span>
      <button
        type="button"
        className="sync-file-open"
        onClick={(e) => {
          e.stopPropagation();
          void openInSystemViewer();
        }}
      >
        Open
      </button>
    </div>
  );
}
