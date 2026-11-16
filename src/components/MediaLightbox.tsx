import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  absolutePathFor,
  displayUrlFor,
  readCachedFile,
} from "../lib/attachments";
import type { ContactRow } from "../lib/contacts";
import { diag } from "../lib/diag";
import type { LightboxItem } from "../lib/lightbox";
import {
  findDirectConversation,
  nextLightboxIndex,
  prevLightboxIndex,
} from "../lib/lightbox";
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
  ChevronLeftIcon,
  ChevronRightIcon,
  CloudDownloadIcon,
} from "./icons";
import { formatBytes, syncAttachmentLabel } from "./SyncAttachmentView";

/** A forward target: an existing conversation, or a contact to start a 1:1 with. */
export type ForwardTarget =
  | { conversationId: string }
  | { address: string };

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
  onRequestAttachment: (attachmentId: string, messageId: string) => void;
  onRetryAttachment: (attachmentId: string, messageId: string) => void;
}

/**
 * The in-app media viewer: images and videos open HERE instead of the
 * system viewer (other file types keep opening there). Same dialog
 * shell as NewGroupDialog (`dialog-backdrop`, `dialog-card`), X
 * top-right, media centred and fitted, Forward + Download below, and
 * prev/next arrows across the current conversation's images + videos
 * (greyed to ~50% at the first/last item).
 *
 * Videos PLAY here (`<video controls>`) — but the element mounts ONLY
 * while the lightbox is open on a video, and plays from a blob URL
 * (the cached bytes, typed by content — an MP4 plays as MP4 even
 * when the phone filed it as 3GP). Mounting a video element anywhere
 * speculative (thread, tab) froze the app twice (WebKitGTK/GStreamer
 * probing the MMS 3GP on the UI thread), so this is the one place a
 * video element exists. A video the element can't play offers Open
 * in the system viewer instead of a dead frame.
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
  onRequestAttachment,
  onRetryAttachment,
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
  const [openFailed, setOpenFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const imgBlobUrlRef = useRef<string | null>(null);
  const imgFallbackTriedRef = useRef(false);

  const item = items[index];
  const attachment = item?.attachment ?? null;
  const attachmentId = attachment?.id ?? null;
  const localPath = attachment?.localPath ?? null;
  const messageId = item?.messageId ?? null;
  const isVideo = attachment?.mimeType.startsWith("video/") ?? false;
  const downloaded = localPath !== null;
  // An empty file (the phone reports its size, so this is known
  // before any download): there is nothing to show, load, or fetch —
  // it gets the placeholder below, never a spinner or a bare video
  // element that never fires an error.
  const isEmpty = attachment !== null && attachment.sizeBytes === 0;
  const progress =
    attachmentId !== null ? attachmentProgress[attachmentId] : undefined;
  const failed =
    attachmentId !== null && failedAttachments.has(attachmentId);
  const prevIndex = prevLightboxIndex(index);
  const nextIndex = nextLightboxIndex(index, items.length);

  // The current item's bytes, on view: the user navigated here to look
  // at it, so an undownloaded item starts downloading (unlike the
  // thread's video tiles, which wait for a tap — the lightbox IS the
  // tap). A failed download waits for the retry button.
  useEffect(() => {
    if (
      attachmentId === null ||
      messageId === null ||
      downloaded ||
      failed ||
      isEmpty ||
      !isConnected
    ) {
      return;
    }
    onRequestAttachment(attachmentId, messageId);
  }, [
    attachmentId,
    messageId,
    downloaded,
    failed,
    isEmpty,
    isConnected,
    onRequestAttachment,
  ]);

  // Resolve the image URL when the cached path lands (or changes) —
  // the same convertFileSrc + Blob-URL fallback as the tiles.
  useEffect(() => {
    let cancelled = false;
    imgFallbackTriedRef.current = false;
    setImgFailed(false);
    if (localPath === null || isVideo) {
      setImgSrc(null);
      return;
    }
    displayUrlFor(localPath)
      .then((url) => {
        if (!cancelled) setImgSrc(url);
      })
      .catch(() => {
        if (!cancelled) setImgSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [localPath, isVideo]);

  // Revoke the image Blob-URL fallback when it is replaced or unmounted.
  useEffect(() => {
    const current = imgBlobUrlRef.current;
    return () => {
      if (current) URL.revokeObjectURL(current);
    };
  }, [imgSrc]);

  // The video blob URL: read the cached bytes when the video item
  // lands, revoke on nav-away/unmount. The <video> element below
  // mounts only once this URL exists — never speculatively.
  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    setVideoFailed(false);
    if (localPath === null || !isVideo) {
      setVideoSrc(null);
      return;
    }
    readCachedFile(localPath)
      .then((bytes) => {
        if (cancelled) return;
        url = videoBlobUrl(bytes, attachment?.mimeType ?? "video/mp4");
        setVideoSrc(url);
      })
      .catch(() => {
        if (!cancelled) setVideoFailed(true);
      });
    return () => {
      cancelled = true;
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [localPath, isVideo, attachment?.mimeType]);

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
          onClose();
        }
        return;
      }
      if (forwardOpen) return;
      if (e.key === "ArrowLeft" && prevIndex !== null) onNavigate(prevIndex);
      if (e.key === "ArrowRight" && nextIndex !== null) onNavigate(nextIndex);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [forwardOpen, prevIndex, nextIndex, onNavigate, onClose]);

  const openInSystemViewer = useCallback(async () => {
    if (localPath === null) return;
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
  }, [localPath]);

  // The asset URL didn't serve: read the bytes back and render a Blob
  // URL instead. When that fails too, the image is unshowable here —
  // the system viewer may still open it.
  const handleImageError = useCallback(async () => {
    if (imgFallbackTriedRef.current || localPath === null) {
      setImgFailed(true);
      return;
    }
    imgFallbackTriedRef.current = true;
    try {
      const bytes = await readCachedFile(localPath);
      const blob = new Blob([bytes as BlobPart], {
        type: attachment?.mimeType ?? "image/jpeg",
      });
      const url = URL.createObjectURL(blob);
      if (imgBlobUrlRef.current) URL.revokeObjectURL(imgBlobUrlRef.current);
      imgBlobUrlRef.current = url;
      setImgSrc(url);
    } catch {
      setImgFailed(true);
    }
  }, [localPath, attachment?.mimeType]);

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
      onClose();
    },
    [onForwardAttachment, onOpenConversation, onClose],
  );

  // Picking a target: send now when cached, or download first — the
  // target waits and the effect below sends when the bytes land.
  const pickTarget = (target: ForwardTarget) => {
    if (attachment === null || forwardStatus !== null) return;
    setForwardError(null);
    if (attachment.localPath === null) {
      setPendingForwardTarget(target);
      setForwardStatus("Downloading…");
      if (failedAttachments.has(attachment.id)) {
        onRetryAttachment(attachment.id, attachment.messageId);
      } else {
        onRequestAttachment(attachment.id, attachment.messageId);
      }
      return;
    }
    void doSend(target, attachment);
  };

  // A forward waiting on its download: the bytes landed — send. (Or
  // the download failed — the picker shows the retry state.)
  useEffect(() => {
    if (pendingForwardTarget === null || attachment === null) return;
    if (failedAttachments.has(attachment.id)) {
      setPendingForwardTarget(null);
      setForwardStatus(null);
      setForwardError("Couldn't download this file — tap the item to retry.");
      return;
    }
    if (attachment.localPath !== null) {
      const target = pendingForwardTarget;
      setPendingForwardTarget(null);
      void doSend(target, attachment);
    }
  }, [pendingForwardTarget, attachment, failedAttachments, doSend]);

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
  const downloadPending = downloadPendingId === attachment.id;
  const downloadFailed = downloadFailedId === attachment.id;
  const forwardDisabledReason =
    sendDisabledReason === "reconnecting"
      ? "Reconnecting…"
      : sendDisabledReason === "not-connected"
        ? "Not connected"
        : sendDisabledReason === "hub-not-default"
          ? "Set Relay as the default on your phone to send"
          : null;

  const mediaFailed = isVideo ? videoFailed : imgFailed;

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dialog-card lightbox-card"
        role="dialog"
        aria-modal="true"
        aria-label={forwardOpen ? "Forward to…" : label}
      >
        <button
          type="button"
          className="dialog-close"
          onClick={onClose}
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
                          />
                        )}
                        <span className="new-group-row-text">
                          <span className="new-group-row-name">
                            {conversation.title}
                          </span>
                          <span className="new-group-row-number">
                            {conversation.isGroup
                              ? `${conversation.participants.length} members`
                              : (conversation.phoneNumber ?? "")}
                          </span>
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
                            {contact.displayName || contact.number}
                          </span>
                          <span className="new-group-row-number">
                            {contact.number}
                          </span>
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
                          onRetryAttachment(attachment.id, attachment.messageId)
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
                      {progress.total > 0
                        ? `Downloading… ${Math.round((progress.received / progress.total) * 100)}%`
                        : "Downloading…"}
                    </span>
                  ) : (
                    <span className="sync-attachment-note">
                      {isConnected
                        ? "Downloading…"
                        : "Not connected — connect to download this file."}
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
              ) : isVideo ? (
                videoSrc === null ? (
                  <span className="sync-spinner" aria-label="Loading video…" />
                ) : (
                  <video
                    key={attachment.id}
                    ref={videoRef}
                    className="lightbox-video"
                    src={videoSrc}
                    controls
                    playsInline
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
                  className="lightbox-image"
                  src={imgSrc}
                  draggable={false}
                  alt={attachment.fileName ?? "Photo"}
                  onError={() => void handleImageError()}
                />
              )}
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

            <div className="lightbox-actions">
              <button
                type="button"
                className="dialog-button primary"
                disabled={
                  forwardDisabledReason !== null || forwardStatus !== null
                }
                title={forwardDisabledReason ?? "Forward"}
                onClick={() => {
                  setForwardOpen(true);
                  setForwardError(null);
                }}
              >
                Forward
              </button>
              <button
                type="button"
                className={`dialog-button secondary${downloadFailed ? " save-failed" : ""}`}
                disabled={downloadPending}
                title={
                  downloadFailed
                    ? "Couldn't save — tap to retry"
                    : downloadPending
                      ? "Downloading…"
                      : "Download"
                }
                onClick={() => onDownload(attachment)}
              >
                {downloadPending ? (
                  "Downloading…"
                ) : (
                  <>
                    <CloudDownloadIcon size={16} /> Download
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
