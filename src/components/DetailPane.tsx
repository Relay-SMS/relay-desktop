import type { Conversation } from "../lib/types";
import { Avatar } from "./Avatar";

interface DetailPaneProps {
  conversation: Conversation | null;
}

/**
 * Right-hand detail pane: contact info and shared media for the selected
 * conversation. Placeholder content for the scaffold — real contact data
 * and media arrive with phone sync.
 */
export function DetailPane({ conversation }: DetailPaneProps) {
  if (!conversation) {
    return <aside className="detail-pane detail-empty" aria-label="Details" />;
  }

  return (
    <aside className="detail-pane" aria-label="Details">
      <div className="detail-contact">
        <Avatar title={conversation.title} size={80} />
        <div className="detail-name">{conversation.title}</div>
        <div className="detail-sub">
          {conversation.isGroup
            ? `${conversation.participants.length} members`
            : (conversation.phoneNumber ?? "Phone number syncs with the hub phone")}
        </div>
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
