import { useEffect, useRef, useState } from "react";
import type { Conversation } from "../lib/types";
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
  onSchedule: () => void;
  onExportPdf: () => void;
  onToggleBlock: () => void;
  onDelete: () => void;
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
  onSchedule,
  onExportPdf,
  onToggleBlock,
  onDelete,
}: DetailPaneProps) {
  const [photoNoteOpen, setPhotoNoteOpen] = useState(false);
  const photoRef = useRef<HTMLDivElement>(null);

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

  return (
    <aside className="detail-pane" aria-label="Details">
      <div className="detail-contact">
        {showAvatars && (
          <div className="detail-avatar-wrap" ref={photoRef}>
            <Avatar title={conversation.title} size={80} />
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
            {conversation.participants.map((name) => (
              <li key={name}>{name}</li>
            ))}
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
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button type="button" className="detail-action" onClick={onClick}>
      <span className="detail-action-icon">{icon}</span>
      <span>{label}</span>
    </button>
  );
}
