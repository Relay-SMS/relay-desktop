/**
 * First-connect sync choice: "Full sync" pulls the entire message
 * history from the phone; "Just sync" pulls the conversation list but
 * only new messages from now on (threads start empty and fill as
 * messages arrive). Shown once per hub — the choice is stored in
 * `relay.db`, and Settings → Linked devices → "Re-sync messages"
 * re-prompts.
 *
 * Select-then-confirm: tapping an option only selects its radio;
 * the choice applies when Continue is tapped. Nothing is
 * pre-selected — both radios start empty and Continue stays
 * disabled until the user picks one.
 */
import { useState } from "react";
import type { SyncMode } from "../lib/types";
import { SYNC_MODE_OPTIONS } from "../lib/syncMode";
import { CheckmarkIcon } from "./icons";

export function SyncModePrompt({
  onChoose,
}: {
  onChoose: (mode: SyncMode) => void;
}) {
  const [selected, setSelected] = useState<SyncMode | null>(null);

  return (
    <div
      className="sync-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Choose how much to sync"
    >
      <div className="sync-card sync-mode-card">
        <p className="sync-title">How much should sync?</p>
        <div role="radiogroup" aria-label="How much to sync">
          {SYNC_MODE_OPTIONS.map((option) => {
            const isSelected = selected === option.mode;
            return (
              <button
                key={option.mode}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className="sync-mode-option"
                onClick={() => setSelected(option.mode)}
              >
                <span
                  className={`sync-mode-radio${isSelected ? " selected" : ""}`}
                  aria-hidden="true"
                >
                  {isSelected && (
                    <CheckmarkIcon size={14} strokeWidth={2} />
                  )}
                </span>
                <span className="sync-mode-option-text">
                  <span className="sync-mode-option-title">
                    {option.title}
                  </span>
                  <span className="sync-mode-option-body">
                    {option.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="sync-mode-continue"
          disabled={selected === null}
          onClick={() => selected !== null && onChoose(selected)}
        >
          Continue
        </button>
        <p className="sync-mode-note">
          You can change this later in Settings &gt; Linked devices &gt;
          Re-sync messages.
        </p>
      </div>
    </div>
  );
}
