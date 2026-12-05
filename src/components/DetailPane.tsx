import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  noteAttachmentId,
  readCachedFile,
  shouldRequestPhotoDownload,
} from "../lib/attachments";
import { ensureChunkedMediaFile } from "../lib/chunkedMediaFile";
import { decryptNoteBytes } from "../lib/notesCrypto";
import type { StickerPackTransfer } from "../lib/stickerPackOffer";
import { GROUP_ORDER, groupFor, type DateGroup } from "../lib/dateGroups";
import {
  collectDetailMediaItems,
  type DetailMediaItem,
  type DetailMediaTab,
} from "../lib/detailMedia";
import { diag } from "../lib/diag";
import {
  E2E_PROBE_RETRY_TIMEOUT_MS,
  e2eBoxContent,
  resolveE2eBoxState,
  resolveE2ePeerAddress,
} from "../lib/e2e";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import { imageHasAlpha, stickerVerdictBySize } from "../lib/stickers";
import type {
  AvatarSource,
  Conversation,
  E2ePeer,
  E2eProbeMethod,
  Message,
  SyncAttachment,
} from "../lib/types";
import {
  cachedVideoThumbnail,
  getVideoThumbnail,
} from "../lib/videoThumbnails";
import { thumbDataUrl } from "../lib/thumb";
import { useNearViewport } from "../lib/useNearViewport";
import type { ChatBackgroundPick } from "../lib/chatBackground";
import { Avatar } from "./Avatar";
import { ChatColorsPopup } from "./ChatColorsPopup";
import { ContextMenu } from "./ContextMenu";
import { GroupAvatar } from "./GroupAvatar";
import {
  BlockIcon,
  CameraIcon,
  ChevronForwardIcon,
  CloudDownloadIcon,
  ColorPaletteIcon,
  CreateIcon,
  DocumentIcon,
  DownloadIcon,
  EncryptedLockIcon,
  ExportToPdfIcon,
  FileTrayFullIcon,
  ImagesIcon,
  LockOpenIcon,
  MicIcon,
  PersonCircleIcon,
  PlayOverlayIcon,
  ScheduleIcon,
  TrashIcon,
  VideocamIcon,
  VolumeMuteIcon,
  VolumeOnIcon,
} from "./icons";
import { formatBytes, syncAttachmentLabel } from "./SyncAttachmentView";

/**
 * Gap 6 — the safety state beside a group member's name, from the
 * phone's `e2e_safety_numbers` row for that member. A member with
 * no row yet reads "Not checked"; the row still opens the dialog
 * (it says "No safety number yet"), like the 1:1 row pre-sync.
 */
function groupMemberE2eLabel(peer: E2ePeer | undefined): string {
  if (peer?.state === "encrypted") {
    return peer.verified ? "Verified ✓" : "Encrypted";
  }
  if (peer?.state === "probing") return "Checking…";
  if (peer?.state === "not_relay") return "Not on Relay";
  return "Not checked";
}

interface DetailPaneProps {
  conversation: Conversation | null;
  blocked: boolean;
  /** Settings → Conversations: hide the contact photo (and its camera badge) when off. */
  showAvatars: boolean;
  /**
   * Scheduling needs the phone (the schedule goes through it): the
   * Schedule row is disabled while the composer is — disconnected,
   * reconnecting, or the hub isn't the default SMS app.
   */
  scheduleDisabled?: boolean;
  onSchedule: () => void;
  onExportPdf: () => void;
  onToggleBlock: () => void;
  onDelete: () => void;
  /** Whether this conversation is muted — the Mute row reads
   * "Unmute" while muted. */
  muted?: boolean;
  /**
   * Toggle this conversation's mute (App's mutedIds mutation, the
   * same one the list's context menu uses). Absent outside the
   * desktop app — the Mute row hides then, like the camera badge
   * without its handler.
   */
  onToggleMute?: () => void;
  /**
   * The app accent (null = default Relay blue) — what the Chat
   * colors popup's Default choice resolves to. Absent outside the
   * desktop app (the preview has no accent); the popup falls back
   * to default blue.
   */
  appAccent?: string | null;
  /**
   * Round 71, item 15 — the current theme, so the popup can show
   * the per-theme default brightness for an image background.
   * Absent outside the desktop app (defaults to light).
   */
  dark?: boolean;
  /**
   * Fired after a chat-color pick, so App re-reads the store and
   * the thread re-colors live. Absent outside the desktop app.
   */
  onChatColorChange?: () => void;
  /**
   * Round 62 — fired after a chat-color pick with the picked
   * color (null = Default, i.e. clear), so App can write it
   * through to the phone. The local store is already updated by
   * the popup itself; this is only the sync send. Absent outside
   * the desktop app.
   */
  onChatColorPick?: (conversationId: string, color: string | null) => void;
  /**
   * Round 71, item 15 — fired after a background / brightness pick,
   * so App re-reads the background store and the thread re-renders
   * live. Absent outside the desktop app.
   */
  onChatBackgroundChange?: () => void;
  /**
   * Round 72 — background sync: fired on a background pick COMMIT
   * (a color pick, an image pick, a clear, or a brightness slider
   * release), so App can send the pick to the hub. The local store
   * is already updated by the popup itself; this is only the sync
   * send. Absent outside the desktop app.
   */
  onChatBackgroundPick?: (
    conversationId: string,
    pick: ChatBackgroundPick,
  ) => void;
  /**
   * Whether the pane is actually open (not just mounted). The wrapper
   * hides a closed pane with CSS only (`width: 0`), so without this
   * the media section would keep mounting tiles and downloading photos
   * for a pane nobody can see. A closed pane renders no media work.
   */
  isOpen: boolean;
  /**
   * The selected conversation's messages, already in React state.
   * The media tabs derive their entries from each message's
   * syncAttachments (mimeType, fileName, sizeBytes, localPath, and
   * the message date for grouping) — no extra database query.
   */
  messages: Message[];
  /**
   * Attachment plumbing, shared with SyncAttachmentView in the
   * thread: the media tiles download and open through the same
   * request/retry callbacks and progress state.
   */
  isConnected: boolean;
  attachmentProgress: Record<string, { received: number; total: number }>;
  failedAttachments: Set<string>;
  onRequestAttachment: (
    attachmentId: string,
    messageId: string,
    isNote?: boolean,
  ) => void;
  onRetryAttachment: (attachmentId: string) => void;
  /** Open a photo/video tile in the in-app lightbox (App-owned). */
  onOpenLightbox?: (attachmentId: string) => void;
  /**
   * Attachments classified as stickers after download (App-owned —
   * shared with the lightbox list, so a sticker leaves both places
   * at once). The phone stores width/height NULL, so the metadata
   * arms can't see incoming stickers; the set fills from the tile's
   * on-load dimensions and the download-time PNG check.
   */
  stickerIds: ReadonlySet<string>;
  /** Report a tile's photo as a sticker (512×512 PNG, no caption). */
  onReportSticker: (attachmentId: string) => void;
  /**
   * Save-as (App-owned hook — the same pending-save flow as the
   * lightbox's Download button, so two saves can never open two
   * dialogs at once).
   */
  onSave: (attachment: SyncAttachment) => void;
  /** The attachment id waiting on its download before the dialog opens. */
  savePendingId: string | null;
  /** The attachment id whose save failed (dialog or copy). */
  saveFailedId: string | null;
  /**
   * Resolve an address to its cached avatar (Slice 5) — null when
   * there is no contact, no photo, or no downloaded file yet.
   * Absent outside the desktop app (the preview has no directory).
   */
  avatarFor?: (address: string) => AvatarSource | null;
  /** Request contact photos (the pane's request-on-render). */
  onRequestAvatar?: (address: string) => void;
  /**
   * Resolve a participant address to its contact name (Slice 5) —
   * null when the address is not a known contact. The members list
   * resolves at render time, so a rename shows immediately.
   */
  resolveContactName?: (address: string) => string | null;
  /**
   * Change the 1:1 contact's photo (round 3, item 9): the camera
   * badge calls this with the contact's address — App opens the
   * file picker, crops the pick to a square, applies it locally at
   * once, and sends it to the phone. Absent outside the desktop app
   * (the preview has no directory).
   */
  onSetContactPhoto?: (address: string) => void;
  /**
   * The last contact-photo failure for THIS conversation's contact
   * (a phone refusal, a dropped frame, or a bad pick) — shown under
   * the name. Null when there is none, or when the failure belongs
   * to another conversation.
   */
  contactPhotoError?: string | null;
  /**
   * Round 36, notes: rename the open note. Resolves `{ok: false}`
   * with the phone's message when the rename didn't go through —
   * the pane shows it under the name and keeps the editor open.
   * Absent outside note mode (the Rename row hides then).
   */
  onRenameNote?: (
    noteId: string,
    title: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * Round 42: the open 1:1 peer's safety-number row (from the
   * phone's `e2e_safety_numbers` set) — null when the phone hasn't
   * sent one for this peer yet (an older phone build, or pre-sync).
   * Drives the verified marker on the encryption row; the row is
   * tappable from `conversation.encrypted` alone, so an encrypted
   * peer without a row yet still opens the dialog (which says so).
   */
  e2ePeer?: E2ePeer | null;
  /**
   * Gap 6: the phone's whole `e2e_safety_numbers` set, keyed by
   * peer address — the group members' rows come from this (a
   * group has no single `e2ePeer`). Empty / absent in previews.
   */
  e2ePeers?: Record<string, E2ePeer>;
  /**
   * Round 42: open the safety-number view for the open 1:1 peer
   * (App-owned — the dialog reads the peer from App state). Gap 6:
   * in an encrypted group a member row passes that member's
   * (peer-map) address, opening the same dialog for them. Absent
   * outside the desktop app; the encryption row stays read-only
   * then, as in v1.
   */
  onOpenSafetyNumber?: (address?: string) => void;
  /**
   * Round 42: ask the phone to re-probe the open 1:1 peer for Relay
   * E2E (App-owned — the desktop can't send SMS). The box's popup
   * picks the method: `standard` is the data-SMS probe (mobile
   * "Retry encryption"), `alternate` the regular-SMS RLYH: probe
   * (mobile "Retry another way"). Absent outside the desktop app;
   * the box stays read-only then.
   */
  onRetryEncryption?: (method: E2eProbeMethod) => void;
  /**
   * The encryption box's RETRYING state clears when the phone's
   * answer to a retry arrives — App bumps this counter on every
   * `retry_e2e_probe` action_result (ok or refused) and on a frame
   * that never left, so the pane doesn't need the engine's result
   * itself. The peer-state update and the 30s timeout clear it too.
   */
  e2eProbeResultKey?: number;
}

/**
 * Right-hand detail pane: big avatar with a camera badge, name and number,
 * action rows (Schedule / Export to PDF / Chat colors / Mute / Block /
 * Delete), then Media and About sections separated by hairlines — per the
 * round-3 mockups.
 *
 * Round 36, notes: the slim note variant — the note avatar + title,
 * Rename and Delete rows only (no Schedule / Export / Chat colors /
 * Mute / Block / Members / Call), and the same media tabs (the note's
 * photos, videos, and files, decrypted for display).
 *
 * The camera badge (1:1 only) changes the contact's photo: it opens
 * a file picker, the pick is auto-cropped to a centered square and
 * applied locally at once, and the phone round-trip saves it on the
 * phone too. A phone refusal keeps the local choice and shows the
 * reason under the name (`contactPhotoError`).
 */
export function DetailPane({
  conversation,
  blocked,
  showAvatars,
  scheduleDisabled,
  onSchedule,
  onExportPdf,
  onToggleBlock,
  onDelete,
  muted = false,
  onToggleMute,
  appAccent = null,
  dark = false,
  onChatColorChange,
  onChatColorPick,
  onChatBackgroundChange,
  onChatBackgroundPick,
  isOpen,
  messages,
  isConnected,
  attachmentProgress,
  failedAttachments,
  onRequestAttachment,
  onRetryAttachment,
  onOpenLightbox,
  stickerIds,
  onReportSticker,
  onSave,
  savePendingId,
  saveFailedId,
  avatarFor,
  onRequestAvatar,
  resolveContactName,
  onSetContactPhoto,
  contactPhotoError,
  onRenameNote,
  e2ePeer = null,
  e2ePeers = {},
  onOpenSafetyNumber,
  onRetryEncryption,
  e2eProbeResultKey = 0,
}: DetailPaneProps) {
  // Round 36: note mode — the open row is a note, not a conversation.
  const isNote = conversation?.isNote === true;
  const [mediaTab, setMediaTab] = useState<MediaTab>("photos");
  // The inline rename editor (note mode only): the name becomes an
  // input; Enter saves, Escape cancels. A failed save shows the
  // phone's message under the name and keeps the editor open.
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);
  // The Chat colors popup's anchor (the row's bottom-left corner,
  // viewport coordinates) — null while the popup is closed. Above
  // the early return with the other hooks.
  const [colorsAnchor, setColorsAnchor] = useState<{
    x: number;
    y: number;
  } | null>(null);
  // The encryption box's retry-methods popup anchor (the box's
  // bottom-right corner — the menu right-aligns to it, like the
  // list's sort menu). Null while the popup is closed.
  const [retryMenu, setRetryMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  // The box's RETRYING state: set when a popup method is tapped, so
  // the box shows the tap took effect. The title stays "Not
  // encrypted" in every non-encrypted state (Kristin 2026-11-24) —
  // RETRYING only swaps the subtitle to the checking text, and the
  // box stops being tappable (the tap already took effect — the box
  // IS the feedback). It clears on the peer-state update, on the
  // phone's `action_result` (via `e2eProbeResultKey`), or on the
  // timeout below — whichever comes first.
  const [retrying, setRetrying] = useState(false);
  const retryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearRetrying = useCallback(() => {
    setRetrying(false);
    if (retryTimeoutRef.current !== null) {
      clearTimeout(retryTimeoutRef.current);
      retryTimeoutRef.current = null;
    }
  }, []);
  // The peer state moved (the phone re-sent `e2e_safety_numbers`
  // after the probe) or the conversation switched: the retry is
  // answered, or belongs to another thread — clear RETRYING. The
  // state string is the dep, not the peer object: the phone
  // replaces the whole set on every sync, so the object identity
  // churns while the state stays put.
  useEffect(() => {
    clearRetrying();
  }, [e2ePeer?.state, conversation?.id, clearRetrying]);
  // The phone answered the retry (`action_result`, ok or refused):
  // the tap's outcome is known — clear RETRYING. (The failure
  // dialog comes from App; the box just stops claiming to wait.)
  useEffect(() => {
    clearRetrying();
  }, [e2eProbeResultKey, clearRetrying]);
  // Unmount: never fire the timeout into a dead pane.
  useEffect(
    () => () => {
      if (retryTimeoutRef.current !== null) {
        clearTimeout(retryTimeoutRef.current);
      }
    },
    [],
  );

  // The addresses whose photos this pane shows: the 1:1 contact, or
  // every group member. Null-safe: this runs before the early return
  // below, when no conversation is selected yet. The effect keys on
  // the joined addresses (a member added to the group re-fires it),
  // not the rebuilt array.
  const detailAddresses: string[] = [];
  if (conversation !== null) {
    if (conversation.isGroup) {
      detailAddresses.push(...conversation.participants);
    } else {
      const address =
        conversation.phoneNumber ?? conversation.addresses?.[0];
      if (address !== undefined) detailAddresses.push(address);
    }
  }
  const detailAddressesKey = detailAddresses.join("\n");
  // The avatar paths this pane renders: the connect-time directory
  // upsert can INVALIDATE a cached avatar (the phone's photo version
  // moved — the file is deleted, the path clears) while the pane
  // stays mounted, and the address key doesn't change — without this
  // key the pane never re-requests (the list's bug, same root cause).
  const detailAvatarPathsKey = detailAddresses
    .map((a) => avatarFor?.(a)?.path ?? "")
    .join("\0");
  useEffect(() => {
    for (const address of detailAddresses) onRequestAvatar?.(address);
    // The keys derive from the same array, so the closure is fresh
    // whenever either changes.
  }, [detailAddressesKey, detailAvatarPathsKey, onRequestAvatar]);

  // Switching conversations closes the rename editor (its draft
  // belongs to the previous note) and the retry-methods popup
  // (its methods belong to the previous peer).
  useEffect(() => {
    setRenaming(false);
    setRenameDraft("");
    setRenameError(null);
    setRenameSaving(false);
    setRetryMenu(null);
  }, [conversation?.id]);

  if (!conversation) {
    return <aside className="detail-pane detail-empty" aria-label="Details" />;
  }

  // The rename editor: Enter saves (a blank name is refused — a note
  // with no title has no identity in the list), Escape cancels. A
  // failed save keeps the editor open with the phone's message.
  const saveRename = async () => {
    const title = renameDraft.trim();
    if (title === "" || renameSaving) return;
    if (title === conversation.title) {
      setRenaming(false);
      return;
    }
    setRenameSaving(true);
    setRenameError(null);
    const result = await onRenameNote?.(conversation.id, title);
    setRenameSaving(false);
    if (result !== undefined && !result.ok) {
      setRenameError(result.message);
      return;
    }
    setRenaming(false);
    setRenameDraft("");
  };

  // A popup method was tapped: close the popup, ask the phone to
  // probe, and put the box in RETRYING so the tap shows. The
  // timeout is the backstop — a phone that never answers must not
  // leave the box stuck in RETRYING forever; the peer-state update
  // and the `action_result` clear it sooner in the normal case.
  const startRetry = (method: E2eProbeMethod) => {
    setRetryMenu(null);
    onRetryEncryption?.(method);
    setRetrying(true);
    if (retryTimeoutRef.current !== null) {
      clearTimeout(retryTimeoutRef.current);
    }
    retryTimeoutRef.current = setTimeout(() => {
      retryTimeoutRef.current = null;
      setRetrying(false);
    }, E2E_PROBE_RETRY_TIMEOUT_MS);
  };

  // The retry-methods popup anchors to the box's bottom-right
  // corner (the menu right-aligns to it), like the list's sort menu.
  const openRetryMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setRetryMenu({ x: rect.right, y: rect.bottom });
  };

  // The header avatar for a 1:1 conversation. Groups show the two
  // overlapping member minis instead (like the conversation list),
  // not one circle with title initials. For a 1:1 the addresses list
  // holds just the contact.
  const detailAvatar =
    !conversation.isGroup && detailAddresses.length > 0
      ? (avatarFor?.(detailAddresses[0]) ?? null)
      : null;

  // Groups: the first two members, like the conversation list rows.
  const groupMembers = conversation.isGroup
    ? conversation.participants.slice(0, 2).map((address) => {
        // A member with no contact name is an unknown number — the
        // grey person glyph, like the phone's group minis. When no
        // resolver is wired (previews), no member is unknown.
        const name = resolveContactName?.(address);
        return {
          label: name ?? formatPhoneNumberForDisplay(address),
          photo: avatarFor?.(address) ?? null,
          unknown: resolveContactName !== undefined && name == null,
        };
      })
    : [];

  // A 1:1 conversation HAS a name when the phone sent one (contact
  // name or custom name) — then the header shows name + formatted
  // number. Without one the title IS the phone's formatted number,
  // so there is no second line at all (mobile does the same).
  const hasContactName =
    (conversation.displayName ?? "") !== "" ||
    (conversation.customName ?? "") !== "";

  // The encryption box (Kristin's 2026-11-24 mockup): the peer
  // state from the synced row when the phone sent one, else the
  // conversation's `encrypted` boolean (an older phone build, or
  // pre-sync). The title / subtitle / icon come from
  // `e2eBoxContent`, so the box states are unit-tested, not
  // re-derived inline.
  const boxState = resolveE2eBoxState(e2ePeer, conversation);
  const boxContent = e2eBoxContent(boxState, {
    name: conversation.title,
    isGroup: conversation.isGroup,
    verified: e2ePeer?.verified ?? false,
    retrying,
  });
  const boxEncrypted = boxState === "encrypted";
  // Tappable: ENCRYPTED 1:1 opens the safety-number view (local, so
  // it works offline); a non-encrypted 1:1 opens the retry-methods
  // popup (needs the link — the probe is the phone's job). Groups
  // keep the box itself read-only — the per-member rows below open
  // each member's safety number (gap 6) — and RETRYING is not
  // tappable (the tap already took effect — the box IS the
  // feedback).
  const boxOpensSafetyNumber =
    boxEncrypted && !conversation.isGroup && onOpenSafetyNumber !== undefined;
  const boxOpensRetryMenu =
    !boxEncrypted &&
    !retrying &&
    !conversation.isGroup &&
    onRetryEncryption !== undefined &&
    isConnected;
  const boxTappable = boxOpensSafetyNumber || boxOpensRetryMenu;
  // The box's inner content, shared by the tappable button and the
  // read-only div. The locked icon renders at 13px so its body
  // matches the open lock's body at 21px (the closed glyph's body
  // spans its full 9-unit viewBox; the open lock's spans 13 of 21).
  // The chevron is the affordance — it only shows where a tap does
  // something.
  const boxInner = (
    <>
      <span className="detail-encrypt-icon">
        {boxContent.icon === "locked" ? (
          <EncryptedLockIcon size={13} />
        ) : (
          <LockOpenIcon size={21} />
        )}
      </span>
      <span className="detail-encrypt-text">
        <span className="detail-encrypt-title">{boxContent.title}</span>
        <span className="detail-encrypt-sub">{boxContent.subtitle}</span>
      </span>
      {boxTappable && (
        <span className="detail-encrypt-chevron">
          <ChevronForwardIcon size={18} />
        </span>
      )}
    </>
  );

  return (
    <aside className="detail-pane" aria-label="Details">
      <div className="detail-contact">
        {showAvatars && (
          <div className="detail-avatar-wrap">
            {/* Keyed by conversation: the pane reuses ONE avatar
                slot across conversations, and the Avatar keeps
                instance state (its loaded/failed flags, the photo
                version it last saw, in-flight Blob rebuilds) — a
                failed load or a stale rebuild for one contact
                leaked into the next contact's view as initials,
                while the list (one Avatar instance per row) showed
                the photo fine. A fresh instance per conversation
                makes the pane behave like a row. */}
            {conversation.isGroup && groupMembers.length > 0 ? (
              <GroupAvatar
                key={conversation.id}
                members={groupMembers}
                size={80}
              />
            ) : (
              <Avatar
                key={conversation.id}
                title={conversation.title}
                size={80}
                note={conversation.isNote}
                photoSrc={detailAvatar?.src ?? null}
                photoPath={detailAvatar?.path ?? null}
                photoVersion={detailAvatar?.version ?? null}
                unknown={conversation.isContact === false}
              />
            )}
            {/* The camera badge is 1:1 only: a group has no single
                contact photo to change. It needs an address (an
                unknown sender has none) and a handler (the preview
                has no directory). */}
            {!conversation.isGroup &&
              detailAddresses.length > 0 &&
              onSetContactPhoto && (
                <button
                  type="button"
                  className="detail-photo-badge"
                  onClick={() => onSetContactPhoto(detailAddresses[0])}
                  aria-label="Change contact photo"
                  title="Change contact photo"
                >
                  <CameraIcon size={16} />
                </button>
              )}
          </div>
        )}
        {renaming ? (
          <div className="detail-rename-row">
            <input
              className="detail-rename-input"
              type="text"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveRename();
                if (e.key === "Escape") {
                  setRenaming(false);
                  setRenameError(null);
                }
              }}
              aria-label="Note name"
              autoFocus
              disabled={renameSaving}
            />
            <button
              type="button"
              className="detail-rename-button"
              onClick={() => void saveRename()}
              disabled={renameDraft.trim() === "" || renameSaving}
              aria-label="Save new name"
            >
              ✓
            </button>
            <button
              type="button"
              className="detail-rename-button"
              onClick={() => {
                setRenaming(false);
                setRenameError(null);
              }}
              disabled={renameSaving}
              aria-label="Cancel rename"
            >
              ×
            </button>
          </div>
        ) : (
          <div className="detail-name">{conversation.title}</div>
        )}
        {renameError && (
          <div className="detail-rename-error" role="alert">
            {renameError}
          </div>
        )}
        {conversation.isGroup ? (
          <div className="detail-sub">
            {`${conversation.participants.length} members`}
          </div>
        ) : hasContactName ? (
          <div className="detail-sub">
            {conversation.phoneNumber !== undefined
              ? formatPhoneNumberForDisplay(conversation.phoneNumber)
              : "Phone number syncs with the hub phone"}
          </div>
        ) : null}
        {contactPhotoError && (
          <div className="detail-photo-error" role="alert">
            {contactPhotoError}
          </div>
        )}
      </div>

      {/* E2E (§9.3, round 42; box redesign 2026-11-24, Kristin's
          mockup): the encryption box sits directly under the contact
          header, above the menu rows (notes are not SMS, so they get
          none). ENCRYPTED opens the safety-number view, as on
          mobile; every other 1:1 state opens the retry-methods popup
          (PROBING included — the user can try the alternate method
          while a probe is in flight). The group box itself stays
          read-only — the per-member rows below open each member's
          safety number (gap 6). */}
      {!isNote && (
        <section className="detail-encryption">
          {boxTappable ? (
            <button
              type="button"
              className="detail-encrypt-box tappable"
              onClick={
                // Gap 6 — wrapped, not passed through: the handler
                // takes an optional member address, and the click
                // event must NOT land in that parameter.
                boxOpensSafetyNumber
                  ? () => onOpenSafetyNumber?.()
                  : openRetryMenu
              }
              aria-label={
                boxOpensSafetyNumber ? "View safety number" : "Retry encryption"
              }
            >
              {boxInner}
            </button>
          ) : (
            <div className="detail-encrypt-box">{boxInner}</div>
          )}
        </section>
      )}

      <div className="detail-actions">
        {isNote ? (
          <>
            <DetailAction
              icon={<CreateIcon size={20} />}
              label="Rename"
              onClick={() => {
                setRenameDraft(conversation.title);
                setRenameError(null);
                setRenaming(true);
              }}
            />
            <DetailAction
              icon={<TrashIcon size={20} />}
              label="Delete"
              onClick={onDelete}
            />
          </>
        ) : (
          <>
        <DetailAction
          icon={<ScheduleIcon size={20} />}
          label="Schedule"
          onClick={onSchedule}
          disabled={scheduleDisabled}
        />
        <DetailAction
          icon={<ExportToPdfIcon size={20} />}
          label="Export to PDF"
          onClick={onExportPdf}
        />
        <DetailAction
          icon={<ColorPaletteIcon size={20} />}
          label="Chat colors and background"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            setColorsAnchor({ x: rect.left, y: rect.bottom + 6 });
          }}
        />
        {onToggleMute && (
          <DetailAction
            // The icon shows the current state (the call popup's
            // speaker button does the same): the plain speaker while
            // unmuted, your muted speaker once muted — the label
            // names the action either way.
            icon={
              muted ? (
                <VolumeMuteIcon size={20} />
              ) : (
                <VolumeOnIcon size={20} />
              )
            }
            label={muted ? "Unmute" : "Mute"}
            onClick={onToggleMute}
            primary={muted}
          />
        )}
        <DetailAction
          icon={<BlockIcon size={20} />}
          label={blocked ? "Unblock" : "Block"}
          onClick={onToggleBlock}
          primary={blocked}
        />
        <DetailAction
          icon={<TrashIcon size={20} />}
          label="Delete"
          onClick={onDelete}
        />
          </>
        )}
      </div>

      {conversation.isGroup && (
        <section className="detail-section">
          <h3>Members</h3>
          <ul className="detail-members">
            {conversation.participants.map((address) => {
              const contactName = resolveContactName?.(address);
              const name =
                contactName ?? formatPhoneNumberForDisplay(address);
              const memberAvatar = avatarFor?.(address) ?? null;
              // Gap 6 — the member's peer row from the phone's
              // `e2e_safety_numbers` set. The +1 forms can differ,
              // so the lookup resolves through the normalized
              // comparison, like the 1:1 peer (the resolved key is
              // also what the dialog opens with, so its lookup
              // can't miss). Undefined when the phone hasn't sent
              // one for this member yet.
              const peerAddress = resolveE2ePeerAddress(address, e2ePeers);
              const peer =
                peerAddress !== null ? e2ePeers[peerAddress] : undefined;
              // The safety state beside the name, in an ENCRYPTED
              // group only — a non-encrypted group has no safety
              // numbers to show. Mirrors the 1:1 dialog: an
              // encrypted member without a row yet still opens it
              // (it says "No safety number yet").
              const memberState =
                conversation.encrypted === true
                  ? groupMemberE2eLabel(peer)
                  : null;
              // Tappable in an encrypted group: the row opens that
              // member's safety-number dialog (the existing 1:1
              // flow — `set_e2e_verified` on the phone).
              const memberTappable =
                conversation.encrypted === true &&
                onOpenSafetyNumber !== undefined;
              const memberInner = (
                <>
                  {showAvatars && (
                    <Avatar
                      title={name}
                      size={32}
                      photoSrc={memberAvatar?.src ?? null}
                      photoPath={memberAvatar?.path ?? null}
                      photoVersion={memberAvatar?.version ?? null}
                      unknown={
                        resolveContactName !== undefined &&
                        contactName == null
                      }
                    />
                  )}
                  <span className="detail-member-name">{name}</span>
                  {memberState !== null && (
                    <span className="detail-member-state">
                      {memberState}
                    </span>
                  )}
                  {memberTappable && (
                    <span className="detail-member-chevron">
                      <ChevronForwardIcon size={16} />
                    </span>
                  )}
                </>
              );
              return (
                <li key={address} className="detail-member">
                  {memberTappable ? (
                    <button
                      type="button"
                      className="detail-member-safety"
                      onClick={() =>
                        onOpenSafetyNumber(peerAddress ?? address)
                      }
                      aria-label={`Verify safety number for ${name}`}
                    >
                      {memberInner}
                    </button>
                  ) : (
                    memberInner
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {isOpen && (
        <section className="detail-section">
          <div
            className="detail-media-tabs"
            role="tablist"
            aria-label={
              isNote ? "Media in this note" : "Media in this conversation"
            }
          >
            {(["photos", "videos", "files"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={mediaTab === tab}
                className={`detail-media-tab${mediaTab === tab ? " active" : ""}`}
                onClick={() => setMediaTab(tab)}
              >
                {tab === "photos" ? "Photos" : tab === "videos" ? "Videos" : "Files"}
              </button>
            ))}
          </div>
          <DetailMediaContent
            key={conversation?.id ?? "none"}
            tab={mediaTab}
            messages={messages}
            isNote={isNote}
            isConnected={isConnected}
            attachmentProgress={attachmentProgress}
            failedAttachments={failedAttachments}
            onRequestAttachment={onRequestAttachment}
            onRetryAttachment={onRetryAttachment}
            onOpenLightbox={onOpenLightbox}
            stickerIds={stickerIds}
            onReportSticker={onReportSticker}
            onSave={onSave}
            savePendingId={savePendingId}
            saveFailedId={saveFailedId}
          />
        </section>
      )}

      {/* The chat-colors picker, portaled to #overlay-root by the
          popup itself (this pane sits inside overflow-hidden
          .detail-wrap, which would clip an inline popup). Keyed by
          conversation so a switch remounts it with the new chat's
          stored color. */}
      {colorsAnchor !== null && (
        <ChatColorsPopup
          key={conversation.id}
          conversationId={conversation.id}
          appAccent={appAccent}
          dark={dark}
          x={colorsAnchor.x}
          y={colorsAnchor.y}
          onSelect={() => onChatColorChange?.()}
          onPick={(id, color) => onChatColorPick?.(id, color)}
          onBackgroundChange={() => onChatBackgroundChange?.()}
          onBackgroundPick={(id, pick) => onChatBackgroundPick?.(id, pick)}
          onClose={() => setColorsAnchor(null)}
        />
      )}

      {/* The retry-methods popup (ContextMenu, `position: fixed`,
          so the overflow-hidden .detail-wrap doesn't clip it — the
          chat-colors popup needs its portal only because it
          positions absolutely). The two methods mirror mobile's
          Details-panel retry: the standard data-SMS probe and the
          alternate regular-SMS RLYH: probe. */}
      {retryMenu !== null && (
        <ContextMenu
          x={retryMenu.x}
          y={retryMenu.y}
          alignRight
          items={[
            {
              label: "Retry encryption",
              onSelect: () => startRetry("standard"),
            },
            {
              label: "Retry another way",
              onSelect: () => startRetry("alternate"),
            },
          ]}
          onClose={() => setRetryMenu(null)}
        />
      )}
    </aside>
  );
}

function DetailAction({
  icon,
  label,
  onClick,
  disabled,
  primary,
}: {
  icon: React.ReactNode;
  label: string;
  /** Receives the click event — the Chat colors row anchors its
   * popup to the clicked button's rect. Plain `() => void` handlers
   * still fit (fewer parameters is assignable). */
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  /** The primary action (Block while the conversation IS blocked — the
   * row reads "Unblock"): blue means active, never hover. An
   * unblocked conversation's Block row hovers gray like the others. */
  primary?: boolean;
}) {
  return (
    <button
      type="button"
      className={primary ? "detail-action primary" : "detail-action"}
      onClick={onClick}
      disabled={disabled}
    >
      <span className="detail-action-icon">{icon}</span>
      <span>{label}</span>
    </button>
  );
}

type MediaTab = DetailMediaTab;

type MediaItem = DetailMediaItem;

/**
 * The media tab body: the tab's attachments from the conversation's
 * messages, newest first, grouped by date (Today / Yesterday / … —
 * the same grouping as the conversation list). Photos and videos are
 * 3-column rounded tiles; files are rows. Each tab has its own empty
 * state, per Kristin's screenshots.
 */
function DetailMediaContent({
  tab,
  messages,
  isNote,
  isConnected,
  attachmentProgress,
  failedAttachments,
  onRequestAttachment,
  onRetryAttachment,
  onOpenLightbox,
  stickerIds,
  onReportSticker,
  onSave,
  savePendingId,
  saveFailedId,
}: {
  tab: MediaTab;
  messages: Message[];
  /** Round 36: the media belongs to a note (empty-state copy). */
  isNote: boolean;
  isConnected: boolean;
  attachmentProgress: Record<string, { received: number; total: number }>;
  failedAttachments: Set<string>;
  onRequestAttachment: (
    attachmentId: string,
    messageId: string,
    isNote?: boolean,
  ) => void;
  onRetryAttachment: (attachmentId: string) => void;
  onOpenLightbox?: (attachmentId: string) => void;
  stickerIds: ReadonlySet<string>;
  onReportSticker: (attachmentId: string) => void;
  onSave: (attachment: SyncAttachment) => void;
  savePendingId: string | null;
  saveFailedId: string | null;
}) {
  // A tile's photo classified as a sticker by its real dimensions
  // (the tile checks PNG + 512×512 + no caption itself, so the
  // photo never flashes visible first) — the App-owned set excludes
  // it from this list AND the lightbox rotation at once.
  const handleStickerFound = useCallback(
    (attachmentId: string) => {
      onReportSticker(attachmentId);
    },
    [onReportSticker],
  );

  // Save-as (Fix 10) is App-owned now (`useAttachmentSave` — one
  // instance for these tiles/rows AND the lightbox's Download
  // button): `onSave` / `savePendingId` / `saveFailedId` arrive as
  // props, so the dialog + pending-save watcher live in one place.
  const items = useMemo(
    () => collectDetailMediaItems(messages, tab, stickerIds),
    [messages, tab, stickerIds],
  );

  const groups = useMemo(() => {
    const byGroup = new Map<DateGroup, MediaItem[]>();
    for (const item of items) {
      const group = groupFor(item.date);
      const list = byGroup.get(group);
      if (list) list.push(item);
      else byGroup.set(group, [item]);
    }
    return GROUP_ORDER.filter((group) => byGroup.has(group)).map((group) => ({
      group,
      items: byGroup.get(group) ?? [],
    }));
  }, [items]);

  // Window the grid: mounting every tile (observer + timers each)
  // on thread open competed with the thread's own HD work and
  // froze HD threads (Kristin 2026-12-04). First 60 tiles mount;
  // "Show more" grows the window. Keyed by conversation at the
  // call site, reset per tab below.
  const [visibleCount, setVisibleCount] = useState(60);
  useEffect(() => {
    setVisibleCount(60);
  }, [tab]);
  let tileBudget = visibleCount;

  if (items.length === 0) {
    const label = tab === "photos" ? "Photos" : tab === "videos" ? "Videos" : "Files";
    return (
      <div className="detail-media-empty">
        <span className="detail-media-empty-icon">
          {tab === "photos" ? (
            <ImagesIcon size={56} />
          ) : tab === "videos" ? (
            <VideocamIcon size={56} />
          ) : (
            <FileTrayFullIcon size={56} />
          )}
        </span>
        <p>
          {label} shared in this {isNote ? "note" : "conversation"} will
          show here.
        </p>
      </div>
    );
  }

  return (
    <>
      {groups.map(({ group, items: allGroupItems }) => {
        const groupItems = allGroupItems.slice(0, Math.max(0, tileBudget));
        tileBudget -= groupItems.length;
        if (groupItems.length === 0) return null;
        return (
        <div key={group} className="detail-media-group">
          <h4 className="detail-media-group-title">{group}</h4>
          {tab === "files" ? (
            <div className="detail-media-files">
              {groupItems.map(({ attachment }) => {
                // Round 36: App's progress/failed sets key note
                // attachments on the namespaced id (`note:<id>`).
                const progressKey = attachment.isNote
                  ? noteAttachmentId(attachment.id)
                  : attachment.id;
                return (
                <FileRow
                  key={attachment.id}
                  attachment={attachment}
                  progress={attachmentProgress[progressKey]}
                  failed={failedAttachments.has(progressKey)}
                  onRequestAttachment={onRequestAttachment}
                  onRetryAttachment={onRetryAttachment}
                  onSave={onSave}
                  savePending={savePendingId === progressKey}
                  saveFailed={saveFailedId === progressKey}
                />
                );
              })}
            </div>
          ) : (
            <div className="detail-media-grid">
              {groupItems.map(({ attachment, noText, chunkedTransfer }) => {
                const progressKey = attachment.isNote
                  ? noteAttachmentId(attachment.id)
                  : attachment.id;
                return (
                <MediaTile
                  key={attachment.id}
                  attachment={attachment}
                  chunkedTransfer={chunkedTransfer}
                  isVideo={tab === "videos"}
                  noText={noText}
                  isConnected={isConnected}
                  progress={attachmentProgress[progressKey]}
                  failed={failedAttachments.has(progressKey)}
                  onRequestAttachment={onRequestAttachment}
                  onRetryAttachment={onRetryAttachment}
                  onStickerFound={handleStickerFound}
                  onOpenLightbox={onOpenLightbox}
                  onSave={onSave}
                  savePending={savePendingId === progressKey}
                  saveFailed={saveFailedId === progressKey}
                />
                );
              })}
            </div>
          )}
        </div>
        );
      })}
      {items.length > visibleCount && (
        <button
          type="button"
          className="detail-media-tab"
          onClick={() => setVisibleCount((n) => n + 60)}
        >
          Show more
        </button>
      )}
    </>
  );
}

/**
 * One photo or video tile. Photos download as soon as the tile
 * renders (like the thread) and show the image; videos wait for a
 * tap — there is no frame to show until the file is on disk, so
 * downloading one unasked would be invisible work. A photo tile
 * whose first request was dropped (or whose URL resolve failed)
 * retries on its own — an idle tile re-fires twice, a failed URL
 * resolve retries once — so a missed first attempt heals without
 * a tab switch. A tap opens the
 * in-app lightbox in ANY state — the lightbox downloads first when
 * the file isn't cached yet and shows progress there, so an
 * undownloaded tile no longer needs a tap to download and a second
 * tap to view; without a lightbox (the preview) the tap keeps its
 * old behavior (open when downloaded, retry when failed, download
 * a video on first tap).
 *
 * A photo stays invisible until its dimensions are known (the
 * `onLoad` below): a 512×512 PNG with no caption is a sticker and
 * is reported, never shown — so a sticker never flashes in the
 * grid before the list drops it. Real photos fade in on load.
 *
 * Videos show a captured frame (videoThumbnails.ts) with the play
 * button overlaid bottom-right, per the mockup — capture runs only
 * for downloaded videos whose tile is visible, one at a time, with
 * a timeout; on any failure the tile stays the plain dark tile +
 * play button. MP4/WebM capture in the webview (blob URL); 3GP and
 * anything else capture via the ffmpeg sidecar (its webview probe
 * froze the app — the sidecar decodes out of process instead).
 *
 * The tile is a wrapper div (tile button + download icon-button
 * overlaid top-right) — nested buttons are invalid HTML, so the
 * download action can't live inside the tile button. Tap-to-view
 * stays on the tile; the download button is the save-as action
 * (Fix 10): it downloads first when the file isn't cached yet.
 */
function MediaTile({
  attachment,
  chunkedTransfer,
  isVideo,
  noText,
  isConnected,
  progress,
  failed,
  onRequestAttachment,
  onRetryAttachment,
  onStickerFound,
  onOpenLightbox,
  onSave,
  savePending,
  saveFailed,
}: {
  attachment: SyncAttachment;
  /** Set for a chunked HD photo/video (synthetic attachment). */
  chunkedTransfer?: StickerPackTransfer;
  isVideo: boolean;
  /** The message body is empty (or emoji-only) — the sticker check's text arm. */
  noText: boolean;
  isConnected: boolean;
  progress: { received: number; total: number } | undefined;
  failed: boolean;
  onRequestAttachment: (
    attachmentId: string,
    messageId: string,
    isNote?: boolean,
  ) => void;
  onRetryAttachment: (attachmentId: string) => void;
  /** A photo classified as a sticker by its real dimensions. */
  onStickerFound: (attachmentId: string) => void;
  onOpenLightbox?: (attachmentId: string) => void;
  onSave: (attachment: SyncAttachment) => void;
  savePending: boolean;
  saveFailed: boolean;
}) {
  // Chunked HD media: materialize the reassembled file when the
  // tile nears the viewport (requesting missing chunk bytes);
  // until then the synthetic attachment has no cached file.
  const [chunkedPath, setChunkedPath] = useState<string | null>(null);
  const localPath = chunkedPath ?? attachment.localPath;
  const downloaded = localPath !== null;
  const downloading = progress !== undefined;
  // The display URL, from the cache when a previous mount resolved
  // it — a tab switch or a revisit remounts with the URL already
  // in hand (no null-src flash, no re-resolve). A first mount
  // starts null and resolves in the effect below. Note photos never
  // take the cached URL: their cached file holds ciphertext, so the
  // display URL is a Blob URL of DECRYPTED bytes, built fresh per
  // mount (below) — never the asset protocol, which would serve the
  // envelope.
  const [src, setSrc] = useState<string | null>(() =>
    localPath !== null && !isVideo && !attachment.isNote
      ? (cachedThumbnailUrl(localPath) ?? cachedDisplayUrl(localPath))
      : null,
  );
  // A photo is invisible until its dimensions classify it (a real
  // photo fades in; a sticker never becomes visible).
  const [photoVisible, setPhotoVisible] = useState(false);
  const [thumbnail, setThumbnail] = useState<string | null>(
    () => cachedVideoThumbnail(attachment.id) ?? thumbDataUrl(attachment.thumbBase64),
  );
  const [openFailed, setOpenFailed] = useState(false);
  const fallbackTriedRef = useRef(false);
  // True once the current src's image has fired onLoad — the stall
  // timer (below) must not fire the fallback for an image that
  // already loaded (a square PNG awaiting its sticker verdict
  // stays invisible while its bytes are checked).
  const loadedRef = useRef(false);
  // Off-screen tiles stay placeholders: no download request, no URL
  // resolution, no image decode until the tile is near the viewport.
  // The id labels the hook's TEMP-DIAG rescue lines.
  const [tileRef, nearViewport] = useNearViewport<HTMLDivElement>(
    attachment.id,
  );
  // Idle retries spent (the effect below): a dropped first request
  // gets two more chances, then the tile gives up until a remount.
  const [photoRetries, setPhotoRetries] = useState(0);
  const chunkedPartsKey =
    chunkedTransfer?.parts
      .map((part) => part.attachment.localPath ?? "")
      .join("|") ?? "";
  // Chunk ids already requested by this mount: chunkedPartsKey
  // changes on every landing, and re-requesting every missing
  // part each time is O(chunks²) DB lookups (thread bubble rule).
  const requestedChunksRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (chunkedTransfer === undefined || !nearViewport) return;
    let cancelled = false;
    for (const part of chunkedTransfer.parts) {
      if (part.attachment.localPath === null && isConnected) {
        const key = `${part.attachment.id}:${part.messageId}`;
        if (requestedChunksRef.current.has(key)) continue;
        requestedChunksRef.current.add(key);
        onRequestAttachment(part.attachment.id, part.messageId);
      }
    }
    void ensureChunkedMediaFile(chunkedTransfer).then((path) => {
      if (!cancelled && path !== null) setChunkedPath(path);
    });
    return () => {
      cancelled = true;
    };
    // chunkedPartsKey re-runs this as chunk bytes land.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chunkedTransfer?.transferId, chunkedPartsKey, nearViewport, isConnected]);
  // Img-element remounts spent on a hung image (the stall timer
  // below): a blob URL that hangs like the asset URL did gets two
  // fresh img elements before the tile gives up until a remount.
  const [imgRetries, setImgRetries] = useState(0);

  useEffect(() => {
    if (
      !shouldRequestPhotoDownload({
        isVideo,
        downloaded,
        failed,
        downloading,
        isConnected,
        nearViewport,
      })
    ) {
      return;
    }
    if (chunkedTransfer !== undefined) return;
    onRequestAttachment(attachment.id, attachment.messageId, attachment.isNote);
  }, [nearViewport, isVideo, downloaded, failed, downloading, isConnected, attachment.id, attachment.messageId, onRequestAttachment, chunkedTransfer]);

  // A download request the first attempt dropped (the invoke failed
  // while connected, or the download parked itself interrupted with
  // no reconnect coming) leaves the tile idle — undownloaded, not
  // failed, no progress — with nothing to re-fire the one-shot
  // request above. While the tile sits in that state, re-fire on a
  // bounded backoff (5s, then 15s more): the downloader dedupes
  // active/queued ids, so a re-fire during a legitimate queue wait
  // is a no-op, and a dropped request gets two more chances before
  // the tile gives up until a remount.
  useEffect(() => {
    if (
      !shouldRequestPhotoDownload({
        isVideo,
        downloaded,
        failed,
        downloading,
        isConnected,
        nearViewport,
      })
    ) {
      return;
    }
    if (photoRetries >= 2) return;
    const delay = photoRetries === 0 ? 5000 : 15000;
    const timer = window.setTimeout(() => {
      if (chunkedTransfer === undefined) {
        onRequestAttachment(attachment.id, attachment.messageId, attachment.isNote);
      } else {
        // Chunked HD gets the same idle backstop: a silently
        // dropped chunk request otherwise strands the tile.
        for (const part of chunkedTransfer.parts) {
          if (part.attachment.localPath === null) {
            onRequestAttachment(part.attachment.id, part.messageId);
          }
        }
      }
      setPhotoRetries((n) => n + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [nearViewport, isVideo, downloaded, failed, downloading, isConnected, attachment.id, attachment.messageId, onRequestAttachment, photoRetries]);

  // A landed download resets the retry budget — a later stall (a
  // stale path cleared, the download starting over) gets its own
  // two chances. Setting the same value bails out, so this never
  // loops.
  useEffect(() => {
    if (downloaded) setPhotoRetries(0);
  }, [downloaded]);

  // Resolve the display URL when the cached path lands (or changes) —
  // the same convertFileSrc + Blob-URL fallback as SyncAttachmentView.
  // Photos only: videos show a captured frame (below) and never need
  // a display URL — and the thumbnail probe reads the cached bytes
  // itself, so a video tile touches no asset URL at all. The URL is
  // memoized per path, so a remount re-resolves at once; while the
  // tile is off-screen the effect keeps a CACHED url (a remount —
  // no placeholder flash) and a first mount stays null until the
  // observer fires, so off-screen tiles still load lazily. A
  // transient resolve failure gets one retry after 1.5s: the old
  // code stranded `src` at null with nothing to retry it (the stall
  // timer below only guards a non-null src), so a first mount that
  // missed its resolve showed the placeholder until a remount.
  // Round 36: a NOTE photo resolves differently — its cached file
  // holds the AES-256-GCM envelope, so the tile reads the bytes,
  // decrypts them in memory, and renders a Blob URL of the
  // plaintext. The Blob URL is revoked on cleanup (a remount
  // re-decrypts); it never enters the display-URL cache, so no
  // ciphertext URL can leak into another tile.
  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | null = null;
    let attempts = 0;
    let noteBlobUrl: string | null = null;
    fallbackTriedRef.current = false;
    if (localPath === null || isVideo) {
      setSrc(null);
      return;
    }
    if (attachment.isNote) {
      if (!nearViewport) {
        setSrc(null);
        return;
      }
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
    if (!nearViewport) {
      setSrc(cachedDisplayUrl(localPath));
      return;
    }
    const resolve = () => {
      // Persistent disk thumbnail first (Kristin 2026-12-04):
      // generated once, read from disk on every later mount/tab
      // switch. Falls back to the original's asset URL.
      ensurePhotoThumbnail(localPath, attachment.mimeType)
        .then((thumb) => thumb ?? displayUrlFor(localPath))
        .then((url) => {
          if (!cancelled) setSrc(url);
        })
        .catch(() => {
          if (cancelled) return;
          if (attempts < 1) {
            attempts += 1;
            retryTimer = window.setTimeout(() => {
              if (!cancelled) resolve();
            }, 1500);
          } else {
            setSrc(null);
          }
        });
    };
    resolve();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [
    localPath,
    nearViewport,
    isVideo,
    attachment.isNote,
    attachment.mimeType,
  ]);

  // A new URL (asset, then blob fallback) re-hides the photo until
  // its dimensions classify it again — and resets the stall-remount
  // budget, so each URL gets its own two remounts.
  useEffect(() => {
    loadedRef.current = false;
    setPhotoVisible(false);
    setImgRetries(0);
  }, [src]);

  // Video thumbnail: only for a downloaded video whose tile is
  // visible (the capture itself is queued + timed out inside
  // videoThumbnails.ts). MP4/WebM probe the cached bytes from a
  // blob URL — never the asset URL, which froze this tab on a
  // 3GP; 3GP/3GPP and anything else go to the ffmpeg sidecar
  // instead (out of process, never the webview probe). Null =
  // capture failed — plain tile. Round 36: note videos skip the
  // capture entirely — their cached bytes are the encrypted
  // envelope, which no probe can read; the tile stays the plain
  // dark tile + play button, and the lightbox decrypts for
  // playback.
  useEffect(() => {
    if (
      !isVideo ||
      !downloaded ||
      localPath === null ||
      !nearViewport ||
      attachment.isNote
    ) {
      // TEMP-DIAG: a visible video tile that can't capture yet (not
      // downloaded) — without this line an empty log can't tell a
      // not-downloaded tile from a capture that never ran.
      if (isVideo && nearViewport && !downloaded) {
        diag(
          "info",
          `thumbnail: ${attachment.id} visible but not downloaded — no capture`,
        );
      }
      return;
    }
    let cancelled = false;
    void getVideoThumbnail(
      attachment.id,
      localPath,
      attachment.mimeType,
      // Chunked HD video: ffmpeg sidecar only — the native
      // webview probe over the multi-MB reassembled file is the
      // documented synchronous freeze (Kristin 2026-12-04).
      chunkedTransfer !== undefined || attachment.mimeType === "video/mp4" || attachment.mimeType === "video/quicktime" ? { forceFfmpeg: true } : undefined,
    ).then((thumb) => {
      if (!cancelled) setThumbnail(thumb);
    });
    return () => {
      cancelled = true;
    };
  }, [
    isVideo,
    downloaded,
    localPath,
    nearViewport,
    attachment.id,
    attachment.mimeType,
    attachment.isNote,
    chunkedTransfer,
  ]);

  const handleClick = async () => {
    // The lightbox is the viewer now (photos and videos both) — it
    // downloads first when the file isn't cached yet and shows
    // progress there, so a tap opens it in ANY state.
    if (onOpenLightbox) {
      onOpenLightbox(attachment.id);
      return;
    }
    // Without a lightbox (the preview): open when downloaded, retry
    // when failed, download a video on first tap. A note attachment
    // never opens in the system viewer here — its cached file holds
    // ciphertext, and the preview has no notes anyway.
    if (attachment.isNote) return;
    if (downloaded && localPath !== null) {
      try {
        await openPath(await absolutePathFor(localPath));
        setOpenFailed(false);
      } catch (e: unknown) {
        // TEMP-DIAG: the viewer refused the file (message only — the
        // path itself carries the hub id). The tile shows a retry
        // state instead of silently doing nothing.
        diag("error", `media open failed: ${e instanceof Error ? e.message : "unknown"}`);
        setOpenFailed(true);
      }
      return;
    }
    if (failed) {
      onRetryAttachment(attachment.id);
      return;
    }
    if (isVideo && !downloading && chunkedTransfer === undefined) {
      onRequestAttachment(attachment.id, attachment.messageId, attachment.isNote);
    }
  };

  // The asset URL didn't serve (scope behavior is a device check):
  // the cached Blob-URL fallback instead (owned by the display-URL
  // cache — shared with the thread and the lightbox, revoked only
  // on eviction, never on unmount). Never for a note photo: its
  // `src` is already a Blob URL of decrypted bytes, and the
  // fallback would read the cached ENVELOPE as the image.
  const handleImageError = useCallback(async () => {
    if (attachment.isNote) return;
    if (fallbackTriedRef.current || localPath === null) return;
    fallbackTriedRef.current = true;
    try {
      setSrc(await blobDisplayUrlFor(localPath, attachment.mimeType));
    } catch {
      // TEMP-DIAG: the blob fallback itself failed (the file can't
      // be read) — the tile keeps its placeholder; the system
      // viewer may still open it on tap.
      diag("error", `photo tile ${attachment.id}: blob fallback failed`);
    }
  }, [localPath, attachment.mimeType, attachment.id, attachment.isNote]);

  // An asset URL can HANG (neither load nor error) when a tab switch
  // remounts a burst of tiles at once — the tile would sit dark
  // forever with no error to fall back on. After 5s with no load
  // event, take the Blob-URL fallback anyway (the same path as
  // onError). A tile that loaded clears the timer (photoVisible, or
  // loadedRef for a square PNG awaiting its sticker verdict). A
  // blob URL can hang the same way — the fallback only fires once,
  // so a hung blob gets two img-element remounts instead (a fresh
  // element re-requests the in-memory blob URL, which resolves at
  // once when the webview isn't choked). TEMP-DIAG: each stall logs
  // — a tile that stays dark with no lines means the timer never
  // fired (remount churn), one "blob fallback" line means the asset
  // URL hung, and "remounting" lines mean the blob hung too.
  useEffect(() => {
    if (src === null || isVideo || photoVisible) return;
    if (fallbackTriedRef.current && imgRetries >= 2) return;
    const timer = window.setTimeout(() => {
      if (loadedRef.current) return;
      if (!fallbackTriedRef.current) {
        diag(
          "info",
          `photo tile ${attachment.id}: no load in 5s — blob fallback`,
        );
        void handleImageError();
      } else if (imgRetries < 2) {
        diag(
          "info",
          `photo tile ${attachment.id}: still not loaded — remounting image`,
        );
        setImgRetries((n) => n + 1);
      }
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [
    src,
    isVideo,
    photoVisible,
    handleImageError,
    imgRetries,
    attachment.id,
  ]);

  // A photo's real size, once it renders — a square PNG with no
  // text is a sticker (the metadata arms can't see incoming
  // stickers, whose width/height arrive null). Classified HERE, in
  // the tile, so a sticker is reported before it ever becomes
  // visible — the photo fades in only when it is NOT a sticker.
  // 512×512 reports at once; any other square size needs the
  // file's alpha channel (photos are RGB — see `stickerVerdictBySize`).
  // Note photos skip the check entirely: a note photo is a photo,
  // never a sticker (and the byte check would read ciphertext).
  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    loadedRef.current = true;
    if (attachment.isNote) {
      setPhotoVisible(true);
      return;
    }
    const verdict = stickerVerdictBySize(
      attachment.mimeType,
      img.naturalWidth,
      img.naturalHeight,
      noText,
    );
    if (verdict === "sticker") {
      onStickerFound(attachment.id);
      return;
    }
    if (verdict === "maybe" && localPath !== null) {
      // The photo stays invisible until the byte check decides, so
      // a sticker never flashes in the grid.
      void readCachedFile(localPath)
        .then((bytes) => {
          if (imageHasAlpha(bytes)) {
            onStickerFound(attachment.id);
          } else {
            setPhotoVisible(true);
          }
        })
        .catch(() => {
          setPhotoVisible(true);
        });
      return;
    }
    setPhotoVisible(true);
  };

  const label = attachment.fileName ?? (isVideo ? "Video" : "Photo");

  return (
    <div ref={tileRef} className="detail-media-tile-wrap">
      <button
        type="button"
        className={`detail-media-tile${openFailed ? " open-failed" : ""}`}
        onClick={() => void handleClick()}
        aria-label={label}
        title={openFailed ? "Couldn't open — tap to retry" : label}
      >
        {!isVideo && downloaded && src !== null ? (
          <img
            key={`${src}:${imgRetries}`}
            src={src}
            loading="lazy"
            decoding="async"
            style={{ opacity: photoVisible ? 1 : 0 }}
            onLoad={handleImageLoad}
            onError={() => void handleImageError()}
            alt=""
          />
        ) : downloading ? (
          <span className="sync-spinner" aria-label="Downloading…" />
        ) : failed ? (
          <CloudDownloadIcon size={28} />
        ) : !isVideo ? (
          <ImagesIcon size={28} />
        ) : null}
        {isVideo && !downloading && !failed && (
          <>
            {thumbnail !== null && (
              <>
                <img src={thumbnail} alt="" className="detail-media-thumb" />
                <span className="detail-media-thumb-dim" aria-hidden="true" />
              </>
            )}
            <span className="detail-media-play">
              {openFailed ? (
                <CloudDownloadIcon size={18} />
              ) : (
                <PlayOverlayIcon size={18} />
              )}
            </span>
          </>
        )}
      </button>
      <button
        type="button"
        className={`detail-media-download${saveFailed ? " save-failed" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          onSave(
            localPath !== null ? { ...attachment, localPath } : attachment,
          );
        }}
        aria-label={`Download ${label}`}
        title={
          saveFailed
            ? "Couldn't save — tap to retry"
            : savePending
              ? "Downloading…"
              : "Download"
        }
      >
        {savePending ? (
          <span className="sync-spinner small" aria-label="Downloading…" />
        ) : (
          <CloudDownloadIcon size={16} />
        )}
      </button>
    </div>
  );
}

/**
 * One file row: type icon, name + human size. The whole row is
 * the tap target —
 * download, retry, or open.
 *
 * The row is a wrapper div (row button + save-as icon-button) —
 * nested buttons are invalid HTML, so the save action can't live
 * inside the row button. Row tap keeps its behavior (download, then
 * open in the system viewer); the icon button is the save-as action
 * (Fix 10): it downloads first when the file isn't cached yet.
 */
function FileRow({
  attachment,
  progress,
  failed,
  onRequestAttachment,
  onRetryAttachment,
  onSave,
  savePending,
  saveFailed,
}: {
  attachment: SyncAttachment;
  progress: { received: number; total: number } | undefined;
  failed: boolean;
  onRequestAttachment: (
    attachmentId: string,
    messageId: string,
    isNote?: boolean,
  ) => void;
  onRetryAttachment: (attachmentId: string) => void;
  onSave: (attachment: SyncAttachment) => void;
  savePending: boolean;
  saveFailed: boolean;
}) {
  const downloaded = attachment.localPath !== null;
  const downloading = progress !== undefined;
  const [openFailed, setOpenFailed] = useState(false);
  // Round 36: a note file opens from a DECRYPTED temp file (the
  // cached bytes are the envelope) — the temp is wiped 60s after
  // the open, or on unmount, whichever comes first. 60s is ample
  // for a viewer to read the file at open; the plaintext window
  // stays transient by design.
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
  // Off-screen rows stay empty boxes of the same height, so a Files
  // tab with hundreds of entries doesn't mount hundreds of rows. The
  // ref only ever sits on the placeholder: once the row is near, the
  // observer has fired and disconnected, and the full row needs no ref.
  // The id labels the hook's TEMP-DIAG rescue lines.
  const [rowRef, nearViewport] = useNearViewport<HTMLDivElement>(
    attachment.id,
  );

  // The hooks above must run before this return (React rule: no early
  // return before all hooks).
  if (!nearViewport) {
    return (
      <div
        ref={rowRef}
        className="detail-file-row-slot"
        aria-hidden="true"
      />
    );
  }

  const handleClick = async () => {
    if (downloaded && attachment.localPath !== null) {
      // A note file: decrypt to a temp file and open THAT — the
      // cached file holds ciphertext, which no viewer can read.
      // The temp wipes 60s after the open (above).
      if (attachment.isNote) {
        try {
          const tempPath = await decryptNoteFileToTemp(
            attachment.localPath,
          );
          tempPathRef.current = tempPath;
          await openPath(await absolutePathFor(tempPath));
          setOpenFailed(false);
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
            `note file open failed: ${e instanceof Error ? e.message : "unknown"}`,
          );
          setOpenFailed(true);
        }
        return;
      }
      try {
        await openPath(await absolutePathFor(attachment.localPath));
        setOpenFailed(false);
      } catch (e: unknown) {
        // TEMP-DIAG: the viewer refused the file (message only — the
        // path itself carries the hub id). The row shows a retry
        // note instead of silently doing nothing.
        diag("error", `file open failed: ${e instanceof Error ? e.message : "unknown"}`);
        setOpenFailed(true);
      }
      return;
    }
    if (failed) {
      onRetryAttachment(attachment.id);
      return;
    }
    if (!downloading) {
      onRequestAttachment(attachment.id, attachment.messageId, attachment.isNote);
    }
  };

  const lowerName = (attachment.fileName ?? "").toLowerCase();
  const isVcf =
    lowerName.endsWith(".vcf") ||
    attachment.mimeType === "text/vcard" ||
    attachment.mimeType === "text/x-vcard" ||
    attachment.mimeType === "application/vcard";
  // Documents are text/* and application/* (PDFs, office files, plain
  // text); anything else gets the image icon, per Kristin's mockup
  // notes — except audio, which presents as a voice message (below).
  const isDoc =
    !isVcf &&
    (attachment.mimeType.startsWith("text/") ||
      attachment.mimeType.startsWith("application/"));
  // Audio rows present as audio, not as raw file names: the thread's
  // own label ("Voice message · 0:12", or "Audio · 84 KB" with no
  // duration). The no-duration label already carries the size, so the
  // size line below would repeat it — hidden then.
  const isAudio = attachment.mimeType.startsWith("audio/");
  const audioLabel = isAudio ? syncAttachmentLabel(attachment) : null;
  // Round 59 — no size line when the size is unknown: a size of 0
  // in synced metadata means "unknown", not empty (see
  // `collectDetailMediaItems` in `src/lib/detailMedia.ts`) — "0 B"
  // under a voice message would be a lie. The audio label already
  // carries the duration when one is known.
  const showSize =
    attachment.sizeBytes > 0 &&
    (!isAudio || (attachment.durationMs ?? 0) > 0);

  return (
    <div className="detail-file-row-wrap">
      <button
        type="button"
        className="detail-file-row"
        onClick={() => void handleClick()}
      >
        <span className="detail-file-icon">
          {isVcf ? (
            <PersonCircleIcon size={24} />
          ) : isDoc ? (
            <DocumentIcon size={24} />
          ) : isAudio ? (
            <MicIcon size={24} />
          ) : (
            <ImagesIcon size={24} />
          )}
        </span>
        <span className="detail-file-text">
          <span className="detail-file-name">
            {audioLabel ?? attachment.fileName ?? "File"}
          </span>
          {showSize && (
            <span className="detail-file-size">{formatBytes(attachment.sizeBytes)}</span>
          )}
          {openFailed && (
            <span className="detail-file-error">Couldn't open — tap to retry</span>
          )}
        </span>
        <span className="detail-file-action">
          {downloading ? (
            <span className="sync-spinner" aria-label="Downloading…" />
          ) : null}
        </span>
      </button>
      <button
        type="button"
        className={`detail-file-save${saveFailed ? " save-failed" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          onSave(attachment);
        }}
        aria-label={`Download ${attachment.fileName ?? "file"}`}
        title={
          saveFailed
            ? "Couldn't save — tap to retry"
            : savePending
              ? "Downloading…"
              : "Download"
        }
      >
        {savePending ? (
          <span className="sync-spinner small" aria-label="Downloading…" />
        ) : (
          <DownloadIcon size={20} />
        )}
      </button>
    </div>
  );
}
