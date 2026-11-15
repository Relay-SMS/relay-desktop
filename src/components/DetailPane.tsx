import { useEffect, useRef, useState } from "react";
import type { AvatarSource, Conversation } from "../lib/types";
import { Avatar } from "./Avatar";
import {
  BlockIcon,
  CameraIcon,
  ExportToPdfIcon,
  ScheduleIcon,
  TrashIcon,
} from "./icons";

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
}

/**
 * Right-hand detail pane: big avatar with a camera badge, name and number,
 * action rows (Schedule / Export to PDF / Block / Delete), then Media and
 * About sections separated by hairlines — per the round-3 mockups.
 *
 * The camera badge is UI-only for now: contact photos live on the hub
 * phone, so changing one from here needs phone sync. Clicking it says so
 * instead of being a dead button.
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
  avatarFor,
  onRequestAvatar,
  resolveContactName,
}: DetailPaneProps) {
  const [photoNoteOpen, setPhotoNoteOpen] = useState(false);
  const photoRef = useRef<HTMLDivElement>(null);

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
  useEffect(() => {
    for (const address of detailAddresses) onRequestAvatar?.(address);
    // The key derives from the same array, so the closure is fresh
    // whenever it changes.
  }, [detailAddressesKey, onRequestAvatar]);

  useEffect(() => {
    if (!photoNoteOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (photoRef.current && !photoRef.current.contains(e.target as Node)) {
        setPhotoNoteOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPhotoNoteOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [photoNoteOpen]);

  if (!conversation) {
    return <aside className="detail-pane detail-empty" aria-label="Details" />;
  }

  // The header avatar for a 1:1 conversation (groups keep title
  // initials). For a 1:1 the addresses list holds just the contact.
  const detailAvatar =
    !conversation.isGroup && detailAddresses.length > 0
      ? (avatarFor?.(detailAddresses[0]) ?? null)
      : null;

  return (
    <aside className="detail-pane" aria-label="Details">
      <div className="detail-contact">
        {showAvatars && (
          <div className="detail-avatar-wrap" ref={photoRef}>
            <Avatar
              title={conversation.title}
              size={80}
              photoSrc={detailAvatar?.src ?? null}
              photoPath={detailAvatar?.path ?? null}
              photoVersion={detailAvatar?.version ?? null}
            />
            <button
              type="button"
              className="detail-photo-badge"
              onClick={() => setPhotoNoteOpen((v) => !v)}
              aria-label="Change contact photo"
              aria-expanded={photoNoteOpen}
              title="Change contact photo"
            >
              <CameraIcon size={16} />
            </button>
            {photoNoteOpen && (
              <div className="detail-photo-note">
                Contact photos live on the hub phone — changing one from here
                arrives with phone sync.
              </div>
            )}
          </div>
        )}
        <div className="detail-name">{conversation.title}</div>
        <div className="detail-sub">
          {conversation.isGroup
            ? `${conversation.participants.length} members`
            : (conversation.phoneNumber ?? "Phone number syncs with the hub phone")}
        </div>
      </div>

      <div className="detail-actions">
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
          icon={<BlockIcon size={20} />}
          label={blocked ? "Unblock" : "Block"}
          onClick={onToggleBlock}
        />
        <DetailAction
          icon={<TrashIcon size={20} />}
          label="Delete"
          onClick={onDelete}
        />
      </div>

      {conversation.isGroup && (
        <section className="detail-section">
          <h3>Members</h3>
          <ul className="detail-members">
            {conversation.participants.map((address) => {
              const name = resolveContactName?.(address) ?? address;
              const memberAvatar = avatarFor?.(address) ?? null;
              return (
                <li key={address} className="detail-member">
                  {showAvatars && (
                    <Avatar
                      title={name}
                      size={32}
                      photoSrc={memberAvatar?.src ?? null}
                      photoPath={memberAvatar?.path ?? null}
                      photoVersion={memberAvatar?.version ?? null}
                    />
                  )}
                  <span>{name}</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section className="detail-section">
        <h3>Media</h3>
        <p className="detail-muted">Photos and files shared in this conversation will show here.</p>
      </section>

      <section className="detail-section">
        <h3>About this conversation</h3>
        <p className="detail-muted">
          Messages are sent and received through the hub phone. This device keeps a synced copy.
        </p>
      </section>
    </aside>
  );
}

function DetailAction({
  icon,
  label,
  onClick,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="detail-action"
      onClick={onClick}
      disabled={disabled}
    >
      <span className="detail-action-icon">{icon}</span>
      <span>{label}</span>
    </button>
  );
}
