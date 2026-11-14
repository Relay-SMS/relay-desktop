/**
 * First-connect sync choice: "Full sync" pulls the entire message
 * history from the phone; "Just sync" pulls the conversation list but
 * only new messages from now on (threads start empty and fill as
 * messages arrive). Shown once per hub — the choice is stored in
 * `relay.db`, and Settings → Linked devices → "Re-sync messages"
 * re-prompts.
 */
import type { SyncMode } from "../lib/types";

export function SyncModePrompt({
  hubName,
  onChoose,
}: {
  /** The hub's display name, for the heading ("Connected to …"). */
  hubName?: string;
  onChoose: (mode: SyncMode) => void;
}) {
  return (
    <div
      className="sync-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Choose how much to sync"
    >
      <div className="sync-card sync-mode-card">
        <p className="sync-title">How much should sync?</p>
        <p className="sync-mode-subtitle">
          {hubName
            ? `Connected to ${hubName}. Choose what comes over to this computer.`
            : "Choose what comes over to this computer."}
        </p>
        <button
          type="button"
          className="sync-mode-option"
          onClick={() => onChoose("full")}
        >
          <span className="sync-mode-option-title">Full sync</span>
          <span className="sync-mode-option-body">
            Your entire message history comes over — every conversation,
            every message.
          </span>
        </button>
        <button
          type="button"
          className="sync-mode-option"
          onClick={() => onChoose("new_only")}
        >
          <span className="sync-mode-option-title">Just sync</span>
          <span className="sync-mode-option-body">
            Only new messages from now on. Your conversation list still
            comes over, with threads starting empty.
          </span>
        </button>
        <p className="sync-mode-note">
          You can change this later in Settings → Linked devices →
          Re-sync messages.
        </p>
      </div>
    </div>
  );
}
