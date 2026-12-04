import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  absolutePathFor,
  blobDisplayUrlFor,
  decryptNoteFileToTemp,
  deleteAttachmentFile,
  displayUrlFor,
  noteAttachmentId,
  readCachedFile,
} from "../lib/attachments";
import { ensureChunkedMediaFile } from "../lib/chunkedMediaFile";
import { decryptNoteBytes } from "../lib/notesCrypto";
import { voicePlayback } from "../lib/audioPlayback";
import { formatDurationMs } from "../lib/audioWaveform";
import type { ContactRow } from "../lib/contacts";
import { diag } from "../lib/diag";
import { useDialogExit } from "../lib/dialogExit";
import type { LightboxItem } from "../lib/lightbox";
import {
  findDirectConversation,
  nextLightboxIndex,
  prevLightboxIndex,
  runtimeCanvasStyle,
} from "../lib/lightbox";
import {
  resolveVideoPath,
  RuntimePlayer,
  type MediaProbeResult,
  type RuntimePlayerState,
} from "../lib/runtimePlayer";
import { imageHasAlpha, stickerVerdictBySize } from "../lib/stickers";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import type {
  AvatarSource,
  Conversation,
  SendDisabledReason,
  SyncAttachment,
} from "../lib/types";
import { videoBlobUrl } from "../lib/videoMime";
import { Avatar } from "./Avatar";
import {
  ArrowBackIcon,
  ArrowForwardIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  VoicePauseIcon,
  VoicePlayIcon,
} from "./icons";
import { formatBytes, syncAttachmentLabel } from "./SyncAttachmentView";

/** A forward target: an existing conversation, or a contact to start a 1:1 with. */
export type ForwardTarget =
  | { conversationId: string }
  | { address: string };

/**
 * A frozen snapshot of media that actually painted, for the
 * crossfade's outgoing layer: an image or video by its URL, or a
 * placeholder by its label + note text (buttons are not snapshotted
 * — the outgoing layer is not interactive).
 */
interface RenderedMedia {
  attachmentId: string;
  kind: "image" | "video" | "placeholder";
  src: string | null;
  label: string | null;
  note: string | null;
}

/** What the incoming layer shows — see the `viewState` derivation. */
type ViewState =
  | "empty"
  | "not-downloaded"
  | "media-failed"
  | "external"
  | "video-loading"
  | "video"
  | "runtime-loading"
  | "runtime"
  | "image-loading"
  | "image";

/**
 * Revoke a blob URL after the crossfade has finished (300 ms — the
 * outgoing layer unmounts at ~240 ms). Revoking on nav would blank
 * the outgoing layer mid-fade; revoking late is harmless (the URL
 * is already replaced in state).
 */
function retireBlobUrl(url: string): void {
  window.setTimeout(() => URL.revokeObjectURL(url), 300);
}

/** The downloading line for a placeholder (shared by the render + the snapshot). */
function downloadingText(
  progress: { received: number; total: number } | undefined,
  isConnected: boolean,
): string {
  if (progress !== undefined) {
    return progress.total > 0
      ? `Downloading… ${Math.round((progress.received / progress.total) * 100)}%`
      : "Downloading…";
  }
  return isConnected
    ? "Downloading…"
    : "Not connected — connect to download this file.";
}

interface MediaLightboxProps {
  /** The conversation's images + videos, in message order. */
  items: LightboxItem[];
  index: number;
  onNavigate: (index: number) => void;
  onClose: () => void;
  /** Save-as (App-owned hook — the same pending-save flow as the Files rows). */
  onDownload: (attachment: SyncAttachment) => void;
  downloadPendingId: string | null;
  downloadFailedId: string | null;
  /** Unarchived conversations, for the forward picker. */
  conversations: Conversation[];
  currentConversationId: string;
  /** Every directory row, sorted by display name (one per number). */
  contacts: ContactRow[];
  /** Settings → Conversations: hide avatars in the forward picker when off. */
  showAvatars: boolean;
  /** A contact photo for a number, when one is cached. */
  avatarFor: (address: string) => AvatarSource | null;
  /** Why sending is disabled, if it is (`null` = ready to send). */
  sendDisabledReason: SendDisabledReason | null;
  /**
   * Forward the cached file: send it to the conversation, or create
   * the 1:1 first when the target is a bare address. Resolves with
   * the target conversation id (the lightbox opens it) or a refusal
   * (shown in the picker). The file must be cached — the lightbox
   * downloads first (see `pendingForwardTarget`).
   */
  onForwardAttachment: (
    target: ForwardTarget,
    attachment: SyncAttachment,
  ) => Promise<
    { ok: true; conversationId: string } | { ok: false; message: string }
  >;
  /** Open a conversation (used after forwarding). */
  onOpenConversation: (conversationId: string) => void;
  /** Download plumbing for an item that isn't cached yet. */
  isConnected: boolean;
  attachmentProgress: Record<string, { received: number; total: number }>;
  failedAttachments: Set<string>;
  /**
   * Attachments a download attempt confirmed empty (a verified
   * 0-byte transfer) — only these show the empty state. A size of
   * 0 in the metadata means "unknown", not empty: imported
   * attachments carry 0, so a size-0 file still attempts a download
   * and shows loading until the attempt confirms it.
   */
  emptyAttachments: Set<string>;
  onRequestAttachment: (
    attachmentId: string,
    messageId: string,
    isNote?: boolean,
  ) => void;
  onRetryAttachment: (attachmentId: string, messageId: string) => void;
  /**
   * Report an attachment as a sticker (classified by its rendered
   * dimensions + the PNG alpha check — the backstop for a sticker
   * that reached the lightbox unclassified, e.g. via the arrows).
   * The pin keeps the open item in view; the report keeps it out of
   * the Photos tab and the lightbox list afterwards.
   */
  onReportSticker?: (attachmentId: string) => void;
}

/**
 * The in-app media viewer: images and videos open HERE instead of the
 * system viewer (other file types keep opening there). Same dialog
 * shell as NewGroupDialog (`dialog-backdrop`, `dialog-card`), X
 * top-right, filename + size centred at the top, media centred and
 * fitted, Forward + Download below, and
 * prev/next arrows across the current conversation's images + videos
 * (greyed to ~50% at the first/last item).
 *
 * Videos PLAY here — but the element mounts ONLY while the lightbox
 * is open on a video, and plays from a blob URL (the cached bytes,
 * typed by content — an MP4 plays as MP4 even when the phone filed
 * it as 3GP). Mounting a video element anywhere speculative (thread,
 * tab) froze the app twice (WebKitGTK/GStreamer probing the MMS 3GP
 * on the UI thread), so this is the one place a video element exists.
 *
 * Which player a video gets is decided by `probe_media` (Rust): a
 * native file plays in the `<video>` element; a file the webview
 * can't decode plays in the runtime player — live-decoded frames
 * painted into a canvas, audio through the Rust rodio player (see
 * `src/lib/runtimePlayer.ts`). A rejected probe (or a failed runtime
 * start) keeps the round-4 system-player state ("can't play in the
 * app" + "Open in system player") instead of a dead frame. A runtime
 * video crossfades like any other media: its outgoing layer is the
 * last painted frame, snapshotted as a data URL on nav.
 *
 * Prev/next is a two-layer crossfade, not a remount animation: the
 * outgoing media (frozen from the last frame that actually painted)
 * fades out under the incoming layer, which fades in once ITS media
 * has loaded. The round-3 keyed-remount fade snapped because the
 * remount replayed the fade against the PREVIOUS item's URL still
 * sitting in state, and the real src swap then happened with no
 * animation at all. A transition driven by the load event can't
 * snap that way — the incoming layer only becomes visible once its
 * own pixels are ready. Placeholders (empty, downloading, failed)
 * crossfade too; the spinner shows immediately while media loads.
 *
 * Forward is a second screen in the same card (conversations +
 * contacts, NewGroupDialog's search): picking a conversation sends
 * the file there via the Slice 4 send-attachment path; picking a
 * contact with no conversation creates the 1:1 first. An item that
 * isn't cached yet downloads first — the target waits, then the send
 * goes out when the bytes land.
 */
export function MediaLightbox({
  items,
  index,
  onNavigate,
  onClose,
  onDownload,
  downloadPendingId,
  downloadFailedId,
  conversations,
  currentConversationId,
  contacts,
  showAvatars,
  avatarFor,
  sendDisabledReason,
  onForwardAttachment,
  onOpenConversation,
  isConnected,
  attachmentProgress,
  failedAttachments,
  emptyAttachments,
  onRequestAttachment,
  onRetryAttachment,
  onReportSticker,
}: MediaLightboxProps) {
  const [forwardOpen, setForwardOpen] = useState(false);
  const [forwardQuery, setForwardQuery] = useState("");
  const [forwardStatus, setForwardStatus] = useState<string | null>(null);
  const [forwardError, setForwardError] = useState<string | null>(null);
  // A forward target waiting on its download (see `pickTarget`).
  const [pendingForwardTarget, setPendingForwardTarget] =
    useState<ForwardTarget | null>(null);
  // Image display URL (asset URL + blob fallback, like the tiles).
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [imgFailed, setImgFailed] = useState(false);
  // Video blob URL (read from the cache when the video item lands).
  const [videoSrc, setVideoSrc] = useState<string | null>(null);
  const [videoFailed, setVideoFailed] = useState(false);
  // The probe rejected (or the runtime player failed to start) — the
  // system-player state renders instead of a dead frame.
  const [videoExternalOnly, setVideoExternalOnly] = useState(false);
  // A runtime video: the probe plan + the absolute fs path the probe
  // ran on (the player reuses it — Rust needs a real path, not a
  // blob URL). Both null until the probe says "runtime".
  const [runtimePlan, setRuntimePlan] = useState<MediaProbeResult | null>(
    null,
  );
  const [runtimePath, setRuntimePath] = useState<string | null>(null);
  const [runtimeState, setRuntimeState] =
    useState<RuntimePlayerState>("idle");
  const [runtimePosition, setRuntimePosition] = useState(0);
  // The drag preview while scrubbing (null when not scrubbing — the
  // bar shows the live playhead then). A runtime seek respawns
  // ffmpeg, so dragging only moves the preview; the seek fires once
  // on release.
  const [scrubPosition, setScrubPosition] = useState<number | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const playerRef = useRef<RuntimePlayer | null>(null);
  // True once the runtime player's first frame has painted — the
  // view-state effect reads this (a ref, not state: the first frame
  // lands in the same batch that flips the player to `playing`, so
  // the effect must see it synchronously).
  const runtimeHasFrameRef = useRef(false);
  const scrubbingRef = useRef(false);
  const imgFallbackTriedRef = useRef(false);
  // Round 36: a note file opens from a DECRYPTED temp file (the
  // cached bytes are the envelope) — the temp is wiped 60s after
  // the open, or on unmount, whichever comes first.
  const openTempPathRef = useRef<string | null>(null);
  const openTempTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (openTempTimerRef.current !== null) {
        window.clearTimeout(openTempTimerRef.current);
      }
      if (openTempPathRef.current !== null) {
        void deleteAttachmentFile(openTempPathRef.current);
      }
    };
  }, []);
  // Crossfade: the outgoing layer is a frozen snapshot of the last
  // media that actually painted; the incoming layer fades in once
  // its own media is ready.
  const [outgoing, setOutgoing] = useState<RenderedMedia | null>(null);
  const [outgoingFading, setOutgoingFading] = useState(false);
  const [incomingReady, setIncomingReady] = useState(false);
  const lastRenderedRef = useRef<RenderedMedia | null>(null);
  const outgoingTimerRef = useRef<number | null>(null);
  // The two animation frames that start the outgoing fade (see the
  // nav effect below) — cancelled on the next nav / unmount.
  const outgoingRafRef = useRef<{ first: number | null; second: number | null }>({
    first: null,
    second: null,
  });

  // Close requests play the exit animation first and only then call
  // `onClose` (the standard dialog exit pattern).
  const { closing, requestClose } = useDialogExit(onClose);

  const item = items[index];
  const attachment = item?.attachment ?? null;
  const attachmentId = attachment?.id ?? null;
  // Round 36: the downloader + App key note attachments by
  // `note:<id>` (the MMS and note id spaces collide), so the
  // progress/failed/empty lookups below use the namespaced key —
  // while the request/retry callbacks still take the RAW id (App
  // namespaces internally before calling the engine).
  const attachmentKey =
    attachment !== null && attachment.isNote
      ? noteAttachmentId(attachment.id)
      : attachmentId;
  // Chunked HD media: the synthetic attachment has no cached
  // file — materialize the reassembled file on view (requesting
  // any chunk bytes still missing), then treat it as downloaded.
  const chunkedTransfer = item?.chunkedTransfer;
  const [chunkedPath, setChunkedPath] = useState<string | null>(null);
  const chunkedPartsKey =
    chunkedTransfer?.parts
      .map((part) => part.attachment.localPath ?? "")
      .join("|") ?? "";
  useEffect(() => {
    setChunkedPath(null);
    if (chunkedTransfer === undefined) return;
    let cancelled = false;
    void ensureChunkedMediaFile(chunkedTransfer).then((path) => {
      if (!cancelled && path !== null) setChunkedPath(path);
    });
    return () => {
      cancelled = true;
    };
    // chunkedPartsKey re-runs this as chunk bytes land.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chunkedTransfer?.transferId, chunkedPartsKey]);
  const localPath = chunkedPath ?? attachment?.localPath ?? null;
  const effectiveAttachment =
    attachment !== null && localPath !== null
      ? { ...attachment, localPath }
      : attachment;
  const messageId = item?.messageId ?? null;
  const isVideo = attachment?.mimeType.startsWith("video/") ?? false;
  const downloaded = localPath !== null;
  // Empty ONLY when a download attempt confirmed it (a verified
  // 0-byte transfer). A size of 0 in the metadata means "unknown" —
  // imported attachments carry 0 — so a size-0 file still attempts
  // a download (below) and shows loading until the attempt confirms
  // it; treating size 0 as empty skipped the download and showed
  // the empty state for files that were never fetched.
  const isEmpty =
    attachmentKey !== null && emptyAttachments.has(attachmentKey);
  const progress =
    attachmentKey !== null ? attachmentProgress[attachmentKey] : undefined;
  const failed =
    attachmentKey !== null && failedAttachments.has(attachmentKey);
  const mediaFailed = isVideo ? videoFailed : imgFailed;
  const prevIndex = prevLightboxIndex(index);
  const nextIndex = nextLightboxIndex(index, items.length);

  // What the incoming layer shows right now — drives the crossfade
  // (placeholders + the spinner are ready at once; media fades in
  // on its load event) and the frozen placeholder snapshot.
  const viewState: ViewState = isEmpty
    ? "empty"
    : !downloaded
      ? "not-downloaded"
      : mediaFailed
        ? "media-failed"
        : videoExternalOnly
          ? "external"
          : isVideo
            ? runtimePlan !== null
              ? runtimeState === "loading"
                ? "runtime-loading"
                : "runtime"
              : videoSrc === null
                ? "video-loading"
                : "video"
            : imgSrc === null
              ? "image-loading"
              : "image";
  const placeholderNote: string | null =
    viewState === "empty"
      ? "This file is empty — there's nothing to show."
      : viewState === "not-downloaded"
        ? failed
          ? "Couldn't download — tap to retry"
          : downloadingText(progress, isConnected)
        : viewState === "media-failed"
          ? isVideo
            ? "Couldn't play this video here."
            : "Couldn't show this photo here."
          : viewState === "external"
            ? "This video can't play in the app."
            : null;

  // The current item's bytes, on view: the user navigated here to look
  // at it, so an undownloaded item starts downloading (unlike the
  // thread's video tiles, which wait for a tap — the lightbox IS the
  // tap). A failed download waits for the retry button. A
  // confirmed-empty file is already in the downloader's failed set,
  // so requesting it again is a no-op — no guard needed here.
  useEffect(() => {
    if (
      attachmentId === null ||
      messageId === null ||
      downloaded ||
      failed ||
      !isConnected
    ) {
      return;
    }
    if (chunkedTransfer !== undefined) {
      for (const part of chunkedTransfer.parts) {
        if (part.attachment.localPath === null) {
          onRequestAttachment(part.attachment.id, part.messageId);
        }
      }
      return;
    }
    onRequestAttachment(attachmentId, messageId, attachment?.isNote);
  }, [
    attachmentId,
    messageId,
    downloaded,
    failed,
    isConnected,
    onRequestAttachment,
    attachment?.isNote,
    chunkedTransfer,
  ]);

  // Resolve the image URL when the cached path lands (or changes) —
  // the same convertFileSrc + Blob-URL fallback as the tiles.
  // Round 36: a NOTE image resolves differently — its cached file
  // holds the AES-256-GCM envelope, so the view reads the bytes,
  // decrypts them in memory, and renders a Blob URL of the
  // plaintext. The Blob URL is per-mount (never in the display-URL
  // cache) and retires 300 ms after the effect cleans up, like the
  // video blob — the outgoing layer may still show it mid-fade.
  useEffect(() => {
    let cancelled = false;
    let noteBlobUrl: string | null = null;
    imgFallbackTriedRef.current = false;
    setImgFailed(false);
    if (localPath === null || isVideo) {
      setImgSrc(null);
      return;
    }
    if (attachment?.isNote) {
      readCachedFile(localPath)
        .then((envelope) => decryptNoteBytes(envelope))
        .then((plaintext) => {
          if (cancelled) return;
          noteBlobUrl = URL.createObjectURL(
            new Blob([plaintext as BlobPart], {
              type: attachment?.mimeType ?? "image/jpeg",
            }),
          );
          setImgSrc(noteBlobUrl);
        })
        .catch(() => {
          if (!cancelled) setImgSrc(null);
        });
      return () => {
        cancelled = true;
        if (noteBlobUrl !== null) retireBlobUrl(noteBlobUrl);
      };
    }
    // Chunked HD: go straight to the blob URL — the asset URL for
    // the reassembled file hung/failed on reuse (first open via
    // the error fallback worked, later opens stayed blank).
    (chunkedTransfer !== undefined
      ? blobDisplayUrlFor(localPath, attachment?.mimeType ?? "image/jpeg")
      : displayUrlFor(localPath))
      .then((url) => {
        if (!cancelled) setImgSrc(url);
      })
      .catch(() => {
        if (!cancelled) setImgSrc(null);
      });
    return () => {
      cancelled = true;
    };
    }, [localPath, isVideo, attachment?.isNote, attachment?.mimeType, chunkedTransfer]);

  // The image Blob-URL fallback is owned by the display-URL cache
  // (revoked only on eviction, never on unmount) — nothing to
  // retire here. The video blob URL below is still per-mount and
  // keeps its delayed retire (the outgoing layer may show it
  // mid-fade).

  // The video path: probe the cached file, then play it the way the
  // probe says — the `<video>` element for a native file (blob URL,
  // typed by content), the runtime player for one the webview can't
  // decode (the canvas + ffmpeg path — see the player effect below).
  // A rejected probe (unreadable, no video stream, sidecar missing)
  // keeps the round-4 system-player state, never a dead frame. The
  // probe needs a real filesystem path, so the relative cache path
  // is resolved against the app data dir first (the same
  // `absolutePathFor` the system-viewer open uses). Round 36: a
  // NOTE video probes a DECRYPTED temp file — the cached file holds
  // the envelope, which no probe can read. The temp wipes in the
  // cleanup (nav-away / unmount); the wipe retries once after 1 s
  // because the runtime player's ffmpeg may still hold the file
  // when the cleanup runs (on Windows a delete of an open file
  // fails — the retry lands after the player has stopped).
  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    let noteTempPath: string | null = null;
    setVideoFailed(false);
    setVideoExternalOnly(false);
    setRuntimePlan(null);
    setRuntimePath(null);
    if (localPath === null || !isVideo) {
      setVideoSrc(null);
      return;
    }
    (async () => {
      let playPath = localPath;
      if (attachment?.isNote) {
        noteTempPath = await decryptNoteFileToTemp(localPath);
        if (cancelled) {
          // Nav-away mid-decrypt: the cleanup already ran, so the
          // temp would otherwise never be wiped — wipe it here.
          void deleteAttachmentFile(noteTempPath);
          throw new Error("cancelled");
        }
        playPath = noteTempPath;
      }
      const absPath = await absolutePathFor(playPath);
      return {
        absPath,
        // No forceRuntime for HD: the bundled ffmpeg lacks H.264/
        // AAC decoders, so forcing the canvas player made a normal
        // HD MP4 unplayable in-app (Kristin 2026-12-04). The probe
        // decides — native MP4 plays in the lightbox <video> (the
        // one sanctioned mount), runtime only for codecs the
        // webview can't decode.
        outcome: await resolveVideoPath(absPath),
      };
    })()
      .then(async ({ absPath, outcome }) => {
        if (cancelled) return;
        if (outcome.path === "external") {
          setVideoExternalOnly(true);
          setVideoSrc(null);
          return;
        }
        if (outcome.path === "runtime") {
          setRuntimePath(absPath);
          setRuntimePlan(outcome.plan);
          setVideoSrc(null);
          return;
        }
        // Native: the <video> element, from a blob URL typed by
        // content (an MP4 misfiled as 3GP still plays as MP4). A
        // note video reads the DECRYPTED temp file, not the cache.
        const bytes = await readCachedFile(
          attachment?.isNote && noteTempPath !== null
            ? noteTempPath
            : localPath,
        );
        if (cancelled) return;
        url = videoBlobUrl(bytes, attachment?.mimeType ?? "video/mp4");
        setVideoSrc(url);
      })
      .catch(() => {
        if (!cancelled) setVideoFailed(true);
      });
    return () => {
      cancelled = true;
      if (url !== null) retireBlobUrl(url);
      if (noteTempPath !== null) {
        const tempPath = noteTempPath;
        // The runtime player's ffmpeg may still hold the file when
        // this runs (on Windows a delete of an open file fails) —
        // so the wipe runs twice: now, and once more a second
        // later, after the player has stopped. Deleting an
        // already-gone file is a no-op.
        void deleteAttachmentFile(tempPath);
        window.setTimeout(() => void deleteAttachmentFile(tempPath), 1000);
      }
    };
  }, [
    localPath,
    isVideo,
    attachment?.mimeType,
    attachment?.isNote,
    chunkedTransfer,
  ]);

  // The runtime player: created when the probe plan lands, opened on
  // the canvas, stopped on nav-away / unmount (no orphan ffmpeg). A
  // playing voice message stops first — one audio output at a time
  // (the rodio player is shared, and `stop` resets the voice UI too).
  // A failed start (or a failed respawn) flips the view to the
  // system-player fallback, like a rejected probe.
  useEffect(() => {
    if (
      runtimePlan === null ||
      runtimePath === null ||
      attachmentId === null
    ) {
      return;
    }
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const player = new RuntimePlayer(attachmentId, {
      events: {
        onStateChange: (state) => {
          setRuntimeState(state);
          if (state === "error") setVideoExternalOnly(true);
        },
        onFirstFrame: () => {
          // Its own pixels are ready — fade the layer in.
          runtimeHasFrameRef.current = true;
          setIncomingReady(true);
        },
        onTimeUpdate: (position) => {
          setRuntimePosition(position);
        },
      },
    });
    playerRef.current = player;
    voicePlayback.stop();
    player.open(canvas, runtimePlan, runtimePath).catch(() => {
      // The error state already flipped the view to the fallback.
    });
    return () => {
      playerRef.current = null;
      void player.stop();
    };
  }, [runtimePlan, runtimePath, attachmentId]);

  // Navigation snapshots the last media that actually painted as the
  // outgoing layer, then the incoming layer fades in once ITS media
  // is ready (the view-state effect below + the load handlers).
  // Declared BEFORE the view-state effect: on a nav both run, and
  // the snapshot must read the OLD last-rendered, not the new one.
  //
  // A LAYOUT effect, not a passive one: the reset must land before
  // the first post-nav paint. `imgSrc` / `videoSrc` still hold the
  // PREVIOUS item's URL at nav time — if the incoming layer painted
  // with them, the element would mount the stale media and its
  // `onLoad` would fire before the new URL resolves, and the real
  // src swap would then happen with no fade (the round-3 snap, all
  // over again). Resetting before paint means the first post-nav
  // frame shows the spinner, never stale media.
  useLayoutEffect(() => {
    // The previous item's resolved media + failure states: the URL
    // effects below re-resolve for the new item.
    setImgSrc(null);
    setVideoSrc(null);
    setVideoExternalOnly(false);
    setImgFailed(false);
    setVideoFailed(false);
    setRuntimePlan(null);
    setRuntimePath(null);
    setRuntimeState("idle");
    setRuntimePosition(0);
    setScrubPosition(null);
    runtimeHasFrameRef.current = false;
    // The outgoing layer for a runtime video is its last painted
    // frame: the canvas element is already detached from the DOM by
    // now, but the player still holds it and the bitmap survives, so
    // the data URL captures the frame the user was looking at. No
    // frame yet (still loading) → no outgoing layer at all: a clean
    // cut, not a black frame, and not the stale snapshot of the item
    // before it. Runs BEFORE the snapshot read below.
    const player = playerRef.current;
    if (player !== null) {
      const frame = player.snapshotFrame();
      lastRenderedRef.current =
        frame !== null
          ? {
              attachmentId: player.id,
              kind: "image",
              src: frame,
              label: null,
              note: null,
            }
          : null;
    }
    const previous = lastRenderedRef.current;
    if (previous !== null && previous.attachmentId !== attachmentId) {
      setOutgoing(previous);
      setOutgoingFading(false);
      // Two animation frames at full opacity, then fade: the class
      // flip must land AFTER the layer has painted, or the
      // transition never starts and the old image vanishes instantly
      // (a 20ms timeout missed the paint under load — the snap).
      // Double rAF guarantees a paint happened between mount and fade.
      outgoingRafRef.current.first = window.requestAnimationFrame(() => {
        outgoingRafRef.current.second = window.requestAnimationFrame(() => {
          setOutgoingFading(true);
        });
      });
      // The 280ms fade plus a buffer — removing the layer mid-fade
      // would cut it short.
      outgoingTimerRef.current = window.setTimeout(() => {
        outgoingTimerRef.current = null;
        setOutgoing(null);
      }, 340);
    }
    setIncomingReady(false);
    return () => {
      if (outgoingTimerRef.current !== null) {
        window.clearTimeout(outgoingTimerRef.current);
        outgoingTimerRef.current = null;
      }
      if (outgoingRafRef.current.first !== null) {
        window.cancelAnimationFrame(outgoingRafRef.current.first);
      }
      if (outgoingRafRef.current.second !== null) {
        window.cancelAnimationFrame(outgoingRafRef.current.second);
      }
      outgoingRafRef.current = { first: null, second: null };
    };
  }, [attachmentId]);

  // The view state drives the incoming layer: placeholders and the
  // spinner are ready at once (nothing to load); media resets to
  // unready and fades in on its load event. Placeholder states also
  // snapshot as the last rendered media (they painted); the spinner
  // does not (nothing painted yet — the outgoing layer keeps
  // showing the previous media underneath).
  useEffect(() => {
    if (viewState === "image" || viewState === "video") {
      setIncomingReady(false);
      return;
    }
    if (viewState === "runtime") {
      // The first frame can land in the same batch that flips the
      // player to `playing` (drawFrame fires onFirstFrame before the
      // state change) — a layer whose pixels are already here stays
      // visible instead of being hidden by this effect's reset.
      setIncomingReady(runtimeHasFrameRef.current);
      return;
    }
    setIncomingReady(true);
    if (attachment === null || placeholderNote === null) return;
    lastRenderedRef.current = {
      attachmentId: attachment.id,
      kind: "placeholder",
      src: null,
      label: syncAttachmentLabel(attachment),
      note: placeholderNote,
    };
  }, [viewState, attachment, placeholderNote]);

  // Autoplay the video once its element mounts: the tap that opened
  // the lightbox was the gesture, but the blob read is async, so the
  // play may be refused (autoplay policy) — the controls stay for a
  // manual tap then, and the refusal is silent (not an error state).
  useEffect(() => {
    if (videoSrc === null) return;
    const video = videoRef.current;
    if (!video) return;
    void video.play().catch(() => {});
  }, [videoSrc]);

  // Escape closes (or steps back from the picker); arrows navigate
  // (media view only — the picker's search input owns them there).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (forwardOpen) {
          setForwardOpen(false);
          setForwardError(null);
        } else {
          requestClose();
        }
        return;
      }
      if (forwardOpen) return;
      if (e.key === "ArrowLeft" && prevIndex !== null) onNavigate(prevIndex);
      if (e.key === "ArrowRight" && nextIndex !== null) onNavigate(nextIndex);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [forwardOpen, prevIndex, nextIndex, onNavigate, requestClose]);

  const openInSystemViewer = useCallback(async () => {
    if (localPath === null) return;
    // A note file opens from a DECRYPTED temp file — the cached
    // file holds ciphertext, which no viewer can read. The temp
    // wipes 60s after the open (above).
    if (attachment?.isNote) {
      try {
        const tempPath = await decryptNoteFileToTemp(localPath);
        openTempPathRef.current = tempPath;
        await openPath(await absolutePathFor(tempPath));
        setOpenFailed(false);
        if (openTempTimerRef.current !== null) {
          window.clearTimeout(openTempTimerRef.current);
        }
        openTempTimerRef.current = window.setTimeout(() => {
          if (openTempPathRef.current !== null) {
            void deleteAttachmentFile(openTempPathRef.current);
            openTempPathRef.current = null;
          }
        }, 60_000);
      } catch (e: unknown) {
        diag(
          "error",
          `lightbox note open failed: ${e instanceof Error ? e.message : "unknown"}`,
        );
        setOpenFailed(true);
      }
      return;
    }
    try {
      await openPath(await absolutePathFor(localPath));
      setOpenFailed(false);
    } catch (e: unknown) {
      // TEMP-DIAG: the viewer refused the file (message only).
      diag(
        "error",
        `lightbox open failed: ${e instanceof Error ? e.message : "unknown"}`,
      );
      setOpenFailed(true);
    }
  }, [localPath, attachment?.isNote]);

  // The asset URL didn't serve: the cached Blob-URL fallback
  // instead (owned by the display-URL cache — shared with the
  // thread and the tiles, revoked only on eviction). When that
  // fails too, the image is unshowable here — the system viewer
  // may still open it. Never for a note image: its `imgSrc` is
  // already a Blob URL of decrypted bytes, and the fallback would
  // read the cached ENVELOPE as the image.
  const handleImageError = useCallback(async () => {
    if (attachment?.isNote) {
      setImgFailed(true);
      return;
    }
    if (imgFallbackTriedRef.current || localPath === null) {
      setImgFailed(true);
      return;
    }
    imgFallbackTriedRef.current = true;
    try {
      setImgSrc(
        await blobDisplayUrlFor(
          localPath,
          attachment?.mimeType ?? "image/jpeg",
        ),
      );
    } catch {
      setImgFailed(true);
    }
  }, [localPath, attachment?.mimeType, attachment?.isNote]);

  // Send the (cached) file to the target, then open the target thread.
  const doSend = useCallback(
    async (target: ForwardTarget, att: SyncAttachment) => {
      setForwardStatus("Sending…");
      const result = await onForwardAttachment(target, att);
      setForwardStatus(null);
      if (!result.ok) {
        setForwardError(result.message);
        return;
      }
      onOpenConversation(result.conversationId);
      requestClose();
    },
    [onForwardAttachment, onOpenConversation, requestClose],
  );

  // Picking a target: send now when cached, or download first — the
  // target waits and the effect below sends when the bytes land.
  const pickTarget = (target: ForwardTarget) => {
    if (effectiveAttachment === null || forwardStatus !== null) return;
    setForwardError(null);
    if (effectiveAttachment.localPath === null) {
      setPendingForwardTarget(target);
      setForwardStatus("Downloading…");
      if (chunkedTransfer !== undefined) {
        for (const part of chunkedTransfer.parts) {
          if (part.attachment.localPath === null) {
            onRequestAttachment(part.attachment.id, part.messageId);
          }
        }
      } else if (
        attachmentKey !== null &&
        failedAttachments.has(attachmentKey)
      ) {
        onRetryAttachment(effectiveAttachment.id, effectiveAttachment.messageId);
      } else {
        onRequestAttachment(effectiveAttachment.id, effectiveAttachment.messageId, effectiveAttachment.isNote);
      }
      return;
    }
    void doSend(target, effectiveAttachment);
  };

  // A forward waiting on its download: the bytes landed — send. (Or
  // the download failed — the picker shows the retry state.)
  useEffect(() => {
    if (pendingForwardTarget === null || attachment === null) return;
    if (
      attachmentKey !== null &&
      failedAttachments.has(attachmentKey)
    ) {
      setPendingForwardTarget(null);
      setForwardStatus(null);
      setForwardError("Couldn't download this file — tap the item to retry.");
      return;
    }
    if (effectiveAttachment?.localPath != null) {
      const target = pendingForwardTarget;
      setPendingForwardTarget(null);
      void doSend(target, effectiveAttachment);
    }
  }, [pendingForwardTarget, effectiveAttachment, attachmentKey, failedAttachments, doSend]);

  // The forward picker lists, searched like NewGroupDialog
  // (case- and accent-insensitive names, digits against numbers).
  // Contacts WITH a 1:1 show as their conversation row, not twice.
  const indexedConversations = useMemo(
    () =>
      conversations
        .filter((c) => c.id !== currentConversationId)
        .map((conversation) => ({
          conversation,
          foldedTitle: foldForSearch(conversation.title),
          digits: (conversation.phoneNumber ?? "").replace(/\D/g, ""),
        })),
    [conversations, currentConversationId],
  );
  const indexedContacts = useMemo(() => {
    const withoutThread = contacts.filter(
      (contact) =>
        findDirectConversation(conversations, contact.number) === null,
    );
    return withoutThread.map((contact) => ({
      contact,
      foldedName: foldForSearch(contact.displayName),
      digits: contact.number.replace(/\D/g, ""),
    }));
  }, [contacts, conversations]);

  const filteredConversations = useMemo(() => {
    const q = forwardQuery.trim();
    if (q === "") return indexedConversations.map((i) => i.conversation);
    const needle = foldForSearch(q);
    const digits = q.replace(/\D/g, "");
    return indexedConversations
      .filter(
        (i) =>
          i.foldedTitle.includes(needle) ||
          (digits !== "" && i.digits.includes(digits)),
      )
      .map((i) => i.conversation);
  }, [indexedConversations, forwardQuery]);

  const filteredContacts = useMemo(() => {
    const q = forwardQuery.trim();
    if (q === "") return indexedContacts.map((i) => i.contact);
    const needle = foldForSearch(q);
    const digits = q.replace(/\D/g, "");
    return indexedContacts
      .filter(
        (i) =>
          i.foldedName.includes(needle) ||
          (digits !== "" && i.digits.includes(digits)),
      )
      .map((i) => i.contact);
  }, [indexedContacts, forwardQuery]);

  // After all hooks: without an item (deleted mid-view) there is
  // nothing to show — the app closes the lightbox on the next render.
  if (attachment === null) return null;

  const label = syncAttachmentLabel(attachment);
  // Round 36: App's save hook keys note attachments by `note:<id>`
  // (the MMS and note id spaces collide) — compare against the
  // namespaced key, not the raw id.
  const downloadPending = downloadPendingId === attachmentKey;
  const downloadFailed = downloadFailedId === attachmentKey;
  const forwardDisabledReason =
    sendDisabledReason === "reconnecting"
      ? "Reconnecting…"
      : sendDisabledReason === "not-connected"
        ? "Not connected"
        : sendDisabledReason === "hub-not-default"
          ? "Set Relay as the default on your phone to send"
          : null;

  // The runtime controls: the play/pause toggle and the seek bar. A
  // runtime seek respawns ffmpeg, so dragging only moves the preview
  // (`scrubPosition`); the seek fires once, on release. Keyboard
  // seeks are discrete taps, so they seek at once.
  const runtimeDurationSecs = runtimePlan?.durationSecs ?? 0;
  const runtimeDisplaySecs = scrubPosition ?? runtimePosition;
  const runtimeFraction =
    runtimeDurationSecs > 0
      ? Math.min(
          Math.max(runtimeDisplaySecs / runtimeDurationSecs, 0),
          1,
        )
      : 0;

  const seekFromClientX = (clientX: number, el: HTMLElement): number => {
    const rect = el.getBoundingClientRect();
    const fraction = Math.min(
      Math.max((clientX - rect.left) / rect.width, 0),
      1,
    );
    return fraction * runtimeDurationSecs;
  };

  const seekRuntimeByMs = (deltaMs: number) => {
    if (runtimeDurationSecs <= 0) return;
    const target = Math.min(
      Math.max(runtimePosition + deltaMs / 1000, 0),
      runtimeDurationSecs,
    );
    void playerRef.current?.seek(target);
  };

  const toggleRuntimePlayback = () => {
    const player = playerRef.current;
    if (player === null) return;
    if (player.getState() === "playing") void player.pause();
    else void player.resume(); // paused → resume; ended → replay from 0
  };

  return (
    <div
      className={`dialog-backdrop${closing ? " closing" : ""}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        className={`dialog-card lightbox-card${closing ? " closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={forwardOpen ? "Forward to…" : label}
      >
        <button
          type="button"
          className="dialog-close"
          onClick={requestClose}
          aria-label="Close"
          title="Close"
        >
          ×
        </button>

        {forwardOpen ? (
          <>
            <div className="lightbox-forward-header">
              <button
                type="button"
                className="icon-button"
                onClick={() => {
                  setForwardOpen(false);
                  setForwardError(null);
                }}
                aria-label="Back to media"
                title="Back to media"
              >
                <ArrowBackIcon size={20} />
              </button>
              <h2 className="dialog-title lightbox-forward-title">
                Forward to…
              </h2>
            </div>
            <input
              className="new-group-search"
              type="search"
              value={forwardQuery}
              onChange={(e) => setForwardQuery(e.currentTarget.value)}
              placeholder="Search conversations and contacts"
              aria-label="Search conversations and contacts"
              autoFocus
              disabled={forwardStatus !== null}
            />
            {forwardStatus !== null && (
              <p className="lightbox-forward-status" role="status">
                {forwardStatus}
              </p>
            )}
            {forwardError !== null && (
              <p className="new-group-error" role="alert">
                {forwardError}
              </p>
            )}
            <div className="lightbox-forward-list">
              {filteredConversations.length > 0 && (
                <>
                  <h3 className="lightbox-forward-section">Conversations</h3>
                  {filteredConversations.map((conversation) => {
                    const photo = !conversation.isGroup
                      ? avatarFor(
                          conversation.phoneNumber ??
                            conversation.addresses?.[0] ??
                            "",
                        )
                      : null;
                    // The second line under a conversation: the
                    // member count for a group; the formatted number
                    // for a NAMED 1:1. An unnamed 1:1 shows no second
                    // line — its title IS the number already.
                    const rowNumber = conversation.isGroup
                      ? `${conversation.participants.length} members`
                      : (conversation.displayName ?? "") !== "" ||
                          (conversation.customName ?? "") !== ""
                        ? conversation.phoneNumber !== undefined
                          ? formatPhoneNumberForDisplay(
                              conversation.phoneNumber,
                            )
                          : ""
                        : "";
                    return (
                      <button
                        key={conversation.id}
                        type="button"
                        className="new-group-row"
                        disabled={forwardStatus !== null}
                        onClick={() =>
                          pickTarget({ conversationId: conversation.id })
                        }
                      >
                        {showAvatars && (
                          <Avatar
                            title={conversation.title}
                            size={40}
                            photoSrc={photo?.src ?? null}
                            photoPath={photo?.path ?? null}
                            photoVersion={photo?.version ?? null}
                            unknown={conversation.isContact === false}
                          />
                        )}
                        <span className="new-group-row-text">
                          <span className="new-group-row-name">
                            {conversation.title}
                          </span>
                          {rowNumber !== "" && (
                            <span className="new-group-row-number">
                              {rowNumber}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </>
              )}
              {filteredContacts.length > 0 && (
                <>
                  <h3 className="lightbox-forward-section">
                    Contacts without a conversation
                  </h3>
                  {filteredContacts.map((contact) => {
                    const photo = avatarFor(contact.number);
                    // An unnamed contact's row is the formatted number
                    // alone (no second line — it would repeat the
                    // name); a named contact keeps name + formatted
                    // number.
                    const formattedNumber = formatPhoneNumberForDisplay(
                      contact.number,
                    );
                    return (
                      <button
                        key={contact.number}
                        type="button"
                        className="new-group-row"
                        disabled={forwardStatus !== null}
                        onClick={() =>
                          pickTarget({ address: contact.number })
                        }
                      >
                        {showAvatars && (
                          <Avatar
                            title={contact.displayName || contact.number}
                            size={40}
                            photoSrc={photo?.src ?? null}
                            photoPath={photo?.path ?? null}
                            photoVersion={photo?.version ?? null}
                          />
                        )}
                        <span className="new-group-row-text">
                          <span className="new-group-row-name">
                            {contact.displayName || formattedNumber}
                          </span>
                          {contact.displayName !== "" && (
                            <span className="new-group-row-number">
                              {formattedNumber}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </>
              )}
              {filteredConversations.length === 0 &&
                filteredContacts.length === 0 && (
                  <p className="new-group-empty">
                    {contacts.length === 0 &&
                    conversations.filter((c) => c.id !== currentConversationId)
                      .length === 0
                      ? "No conversations or contacts yet — contacts sync from your phone."
                      : "Nothing matches your search."}
                  </p>
                )}
            </div>
          </>
        ) : (
          <>
            {/* The caption sits ABOVE the media: filename + size
                centred at the top of the card (the X stays top-right
                — the caption's side padding keeps long names from
                running under it; see theme.css). */}
            <div className="lightbox-caption">
              <span className="lightbox-caption-name">
                {attachment.fileName ?? label}
              </span>
              <span className="lightbox-caption-sep" aria-hidden="true">
                ·
              </span>
              <span className="lightbox-caption-size">
                {formatBytes(attachment.sizeBytes)}
              </span>
            </div>

            <div className="lightbox-media">
              {/* Arrows only when there is more than one item; at the
                  ends the arrow stays visible but disabled (~50%
                  opacity — see theme.css), so the user can see the
                  list ends here. */}
              {items.length > 1 && (
                <button
                  type="button"
                  className="lightbox-nav prev"
                  onClick={() => prevIndex !== null && onNavigate(prevIndex)}
                  disabled={prevIndex === null}
                  aria-label="Previous photo or video"
                  title="Previous"
                >
                  <ChevronLeftIcon size={24} />
                </button>
              )}
              {/* Two-layer crossfade: the outgoing layer is a frozen
                  snapshot of the last media that painted (it fades
                  out under the incoming layer), and the incoming
                  layer fades in once ITS media has loaded — so
                  prev/next never snaps. The outgoing layer is not
                  interactive (its placeholder shows no buttons). */}
              {outgoing !== null && (
                <div
                  className={`lightbox-layer outgoing${outgoingFading ? " fading" : ""}`}
                  aria-hidden="true"
                >
                  {outgoing.kind === "image" && outgoing.src !== null ? (
                    <img
                      className="lightbox-image"
                      src={outgoing.src}
                      draggable={false}
                      alt=""
                    />
                  ) : outgoing.kind === "video" && outgoing.src !== null ? (
                    <video
                      className="lightbox-video"
                      src={outgoing.src}
                      muted
                      playsInline
                    />
                  ) : (
                    <div className="lightbox-placeholder">
                      {outgoing.label !== null && (
                        <span className="sync-attachment-label">
                          {outgoing.label}
                        </span>
                      )}
                      {outgoing.note !== null && (
                        <span className="sync-attachment-note">
                          {outgoing.note}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
              <div
                className={`lightbox-layer incoming${incomingReady ? " ready" : ""}`}
              >
                {isEmpty ? (
                  <div className="lightbox-placeholder">
                    <span className="sync-attachment-label">{label}</span>
                    <span className="sync-attachment-note">
                      This file is empty — there&apos;s nothing to show.
                    </span>
                  </div>
                ) : !downloaded ? (
                  <div className="lightbox-placeholder">
                    <span className="sync-attachment-label">{label}</span>
                    {failed ? (
                      <>
                        <span className="sync-attachment-note">
                          Couldn&apos;t download — tap to retry
                        </span>
                        <button
                          type="button"
                          className="dialog-button secondary"
                          onClick={() =>
                            onRetryAttachment(
                              attachment.id,
                              attachment.messageId,
                            )
                          }
                        >
                          Retry download
                        </button>
                      </>
                    ) : progress ? (
                      <span className="sync-attachment-downloading">
                        <span
                          className="sync-download-spinner"
                          aria-hidden="true"
                        />
                        {downloadingText(progress, isConnected)}
                      </span>
                    ) : (
                      <span className="sync-attachment-note">
                        {downloadingText(undefined, isConnected)}
                      </span>
                    )}
                  </div>
                ) : mediaFailed ? (
                  <div className="lightbox-placeholder">
                    <span className="sync-attachment-label">{label}</span>
                    <span className="sync-attachment-note">
                      {isVideo
                        ? "Couldn't play this video here."
                        : "Couldn't show this photo here."}
                    </span>
                    <button
                      type="button"
                      className="dialog-button secondary"
                      onClick={() => void openInSystemViewer()}
                    >
                      Open in system viewer
                    </button>
                    {openFailed && (
                      <span className="sync-attachment-note lightbox-open-failed">
                        Couldn&apos;t open — tap to retry
                      </span>
                    )}
                  </div>
                ) : videoExternalOnly ? (
                  <div className="lightbox-placeholder">
                    <span className="sync-attachment-label">{label}</span>
                    <span className="sync-attachment-note">
                      This video can&apos;t play in the app.
                    </span>
                    <span className="sync-attachment-note">
                      Your system player can open it.
                    </span>
                    <button
                      type="button"
                      className="dialog-button secondary"
                      onClick={() => void openInSystemViewer()}
                    >
                      Open in system player
                    </button>
                    {openFailed && (
                      <span className="sync-attachment-note lightbox-open-failed">
                        Couldn&apos;t open — tap to retry
                      </span>
                    )}
                  </div>
                ) : isVideo ? (
                  runtimePlan !== null ? (
                    <div className="lightbox-runtime">
                      {/* The stage carries the size (the same formula
                          the canvas used to): it is sized
                          deterministically from the video
                          dimensions, and the canvas fills it exactly
                          — so the spinner centres on the video and
                          the controls bar overlays the video's bottom
                          edge, not the stage's, whatever the aspect
                          ratio. Sizing the stage by shrink-wrap
                          around the canvas did NOT hold in the
                          webview: the stage came out full-width, the
                          portrait video sat off to its left, and the
                          bar stretched across the whole stage. */}
                      <div
                        className="lightbox-runtime-stage"
                        style={runtimeCanvasStyle(
                          runtimePlan.width,
                          runtimePlan.height,
                        )}
                      >
                        <canvas
                          key={attachment.id}
                          ref={canvasRef}
                          className="lightbox-canvas"
                          aria-label={attachment.fileName ?? "Video"}
                        />
                        {runtimeState === "loading" && (
                          <span
                            className="sync-spinner lightbox-runtime-spinner"
                            aria-label="Loading video…"
                          />
                        )}
                        {/* The bar overlays the bottom of the video
                            (12px in from the canvas edges) and shows
                            only on hover, fading in (see
                            `.lightbox-runtime-controls` in theme.css).
                            The `scrubbing` class holds it visible
                            while a seek drag runs — a drag can carry
                            the pointer off the stage, which would
                            otherwise fade the bar out mid-scrub. */}
                        <div
                          className={`lightbox-runtime-controls${scrubPosition !== null ? " scrubbing" : ""}`}
                        >
                          <button
                            type="button"
                            className="lightbox-runtime-toggle"
                            disabled={
                              runtimeState === "loading" ||
                              runtimeState === "idle" ||
                              runtimeState === "error"
                            }
                            onClick={toggleRuntimePlayback}
                            aria-label={
                              runtimeState === "playing"
                                ? "Pause video"
                                : runtimeState === "ended"
                                  ? "Replay video"
                                  : "Play video"
                            }
                            title={
                              runtimeState === "playing"
                                ? "Pause"
                                : runtimeState === "ended"
                                  ? "Replay"
                                  : "Play"
                            }
                          >
                            {runtimeState === "playing" ? (
                              <VoicePauseIcon size={28} />
                            ) : (
                              <VoicePlayIcon size={28} />
                            )}
                          </button>
                          <div
                            className={`lightbox-seek${runtimeDurationSecs <= 0 ? " disabled" : ""}`}
                            role="slider"
                            aria-label="Video progress — drag to seek"
                            aria-valuemin={0}
                            aria-valuemax={Math.round(runtimeDurationSecs)}
                            aria-valuenow={Math.round(runtimeDisplaySecs)}
                            aria-valuetext={`${formatDurationMs(Math.round(runtimeDisplaySecs * 1000))} of ${formatDurationMs(Math.round(runtimeDurationSecs * 1000))}`}
                            tabIndex={runtimeDurationSecs > 0 ? 0 : -1}
                            onPointerDown={(e) => {
                              if (runtimeDurationSecs <= 0) return;
                              scrubbingRef.current = true;
                              e.currentTarget.setPointerCapture(e.pointerId);
                              setScrubPosition(
                                seekFromClientX(e.clientX, e.currentTarget),
                              );
                            }}
                            onPointerMove={(e) => {
                              if (!scrubbingRef.current) return;
                              setScrubPosition(
                                seekFromClientX(e.clientX, e.currentTarget),
                              );
                            }}
                            onPointerUp={(e) => {
                              if (!scrubbingRef.current) return;
                              scrubbingRef.current = false;
                              setScrubPosition(null);
                              void playerRef.current?.seek(
                                seekFromClientX(e.clientX, e.currentTarget),
                              );
                            }}
                            onPointerCancel={() => {
                              scrubbingRef.current = false;
                              setScrubPosition(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "ArrowRight") {
                                e.preventDefault();
                                seekRuntimeByMs(5000);
                              } else if (e.key === "ArrowLeft") {
                                e.preventDefault();
                                seekRuntimeByMs(-5000);
                              } else if (e.key === "Home") {
                                e.preventDefault();
                                void playerRef.current?.seek(0);
                              } else if (e.key === "End") {
                                e.preventDefault();
                                void playerRef.current?.seek(
                                  runtimeDurationSecs,
                                );
                              }
                            }}
                          >
                            <span
                              className="lightbox-seek-fill"
                              style={{ width: `${runtimeFraction * 100}%` }}
                            />
                            <span
                              className="lightbox-seek-thumb"
                              style={{ left: `${runtimeFraction * 100}%` }}
                            />
                          </div>
                          <span className="lightbox-time">
                            {runtimeDurationSecs > 0
                              ? `${formatDurationMs(Math.round(runtimeDisplaySecs * 1000))} / ${formatDurationMs(Math.round(runtimeDurationSecs * 1000))}`
                              : formatDurationMs(
                                  Math.round(runtimeDisplaySecs * 1000),
                                )}
                          </span>
                        </div>
                      </div>
                    </div>
                  ) : videoSrc === null ? (
                    <span
                      className="sync-spinner"
                      aria-label="Loading video…"
                    />
                  ) : (
                    <video
                      key={attachment.id}
                      ref={videoRef}
                      className="lightbox-video"
                      src={videoSrc}
                      controls
                      playsInline
                      onLoadedData={() => {
                        // Its own pixels are ready — fade the layer
                        // in and snapshot it for the next nav.
                        setIncomingReady(true);
                        lastRenderedRef.current = {
                          attachmentId: attachment.id,
                          kind: "video",
                          src: videoSrc,
                          label: null,
                          note: null,
                        };
                      }}
                      onError={() => {
                        // TEMP-DIAG: the element refused this video
                        // (codec or container — message only, no bytes).
                        diag("error", "lightbox video failed to play");
                        setVideoFailed(true);
                      }}
                    />
                  )
                ) : imgSrc === null ? (
                  <span className="sync-spinner" aria-label="Loading photo…" />
                ) : (
                  <img
                    key={attachment.id}
                    ref={(el) => {
                      // A cached image can finish loading before
                      // onLoad attaches on reuse — check complete
                      // so the layer never stays faded out.
                      if (el !== null && el.complete && el.naturalWidth > 0) {
                        setIncomingReady(true);
                      }
                    }}
                    className="lightbox-image"
                    src={imgSrc}
                    draggable={false}
                    alt={attachment.fileName ?? "Photo"}
                    onLoad={(e) => {
                      // Its own pixels are ready — fade the layer
                      // in and snapshot it for the next nav.
                      setIncomingReady(true);
                      lastRenderedRef.current = {
                        attachmentId: attachment.id,
                        kind: "image",
                        src: imgSrc,
                        label: null,
                        note: null,
                      };
                      // The sticker backstop: a photo that turns out
                      // to be a sticker (square PNG, no caption) is
                      // reported — 512×512 outright, any other
                      // square size when the file carries an alpha
                      // channel (photos are RGB). The pin keeps this
                      // view open; the report keeps the sticker out
                      // of the Photos tab and the lightbox list after.
                      // Note photos skip the check: a note photo is
                      // a photo, never a sticker (and the byte check
                      // would read ciphertext).
                      if (onReportSticker && !attachment.isNote) {
                        const img = e.currentTarget;
                        const verdict = stickerVerdictBySize(
                          attachment.mimeType,
                          img.naturalWidth,
                          img.naturalHeight,
                          item.noText,
                        );
                        if (verdict === "sticker") {
                          onReportSticker(attachment.id);
                        } else if (verdict === "maybe" && localPath !== null) {
                          void readCachedFile(localPath)
                            .then((bytes) => {
                              if (imageHasAlpha(bytes)) {
                                onReportSticker(attachment.id);
                              }
                            })
                            .catch(() => {});
                        }
                      }
                    }}
                    onError={() => void handleImageError()}
                  />
                )}
              </div>
              {items.length > 1 && (
                <button
                  type="button"
                  className="lightbox-nav next"
                  onClick={() => nextIndex !== null && onNavigate(nextIndex)}
                  disabled={nextIndex === null}
                  aria-label="Next photo or video"
                  title="Next"
                >
                  <ChevronRightIcon size={24} />
                </button>
              )}
            </div>

            <div className="lightbox-actions">
              {/* Round 60 — Forward is offered for note attachments
                  too now: round 36 hid it because a note file's
                  cached bytes are the encrypted envelope, and
                  forwarding the raw file would send ciphertext as
                  an MMS attachment. `stagedFileForForward` (App)
                  decrypts a note file to a temp plaintext file
                  first and stages THOSE bytes, so the forwarded
                  file is the real photo/video. */}
              <button
                type="button"
                className="dialog-button primary has-icon"
                disabled={
                  forwardDisabledReason !== null || forwardStatus !== null
                }
                title={forwardDisabledReason ?? "Forward"}
                onClick={() => {
                  setForwardOpen(true);
                  setForwardError(null);
                }}
              >
                <ArrowForwardIcon size={16} />
                Forward
              </button>
              <button
                type="button"
                className={`dialog-button secondary has-icon${downloadFailed ? " save-failed" : ""}`}
                disabled={downloadPending}
                title={
                  downloadFailed
                    ? "Couldn't save — tap to retry"
                    : downloadPending
                      ? "Downloading…"
                      : "Download"
                }
                onClick={() => effectiveAttachment !== null && onDownload(effectiveAttachment)}
              >
                {downloadPending ? (
                  "Downloading…"
                ) : (
                  <>
                    <DownloadIcon size={16} />
                    Download
                  </>
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The phone's `foldForSearch`: NFD decompose, strip the combining
 * marks (accents), lowercase — so "maite" finds "Maïté". (Same
 * helper as NewGroupDialog — the picker shares its search.)
 */
function foldForSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}
