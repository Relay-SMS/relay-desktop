/**
 * Sync progress dialog — Kristin's mockup: a simple centered card with a
 * ring spinner, "Syncing messages…" and an "X of Y" counter. No buttons
 * while syncing; it dismisses itself when the sync finishes. Shown on
 * launch and whenever the connection drops and comes back.
 *
 * Error variant: when the phone can't sync right now (or the channel
 * drops mid-sync), the card shows the reason and a Retry button instead
 * of the spinner — retry re-issues the sync request.
 */
import type { SyncErrorInfo } from "../lib/sync";

export function SyncDialog({
  imported,
  total,
  error,
  onRetry,
  onDismiss,
}: {
  imported: number;
  total: number;
  error?: SyncErrorInfo | null;
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  if (error) {
    return (
      <div
        className="sync-backdrop"
        role="alertdialog"
        aria-modal="true"
        aria-label="Sync failed"
      >
        <div className="sync-card">
          {/* The shared top-right X, wired to Dismiss — only when a
             dismiss path exists. The progress variant has none by
             design (it dismisses itself when the sync finishes). */}
          {onDismiss && (
            <button
              type="button"
              className="dialog-close"
              onClick={onDismiss}
              aria-label="Close"
            >
              ×
            </button>
          )}
          <p className="sync-title">Couldn't sync messages</p>
          <p className="sync-count">{error.message}</p>
          <div className="sync-actions">
            {onRetry && (
              <button
                type="button"
                className="sync-retry-button"
                onClick={onRetry}
              >
                Retry
              </button>
            )}
            {onDismiss && (
              <button
                type="button"
                className="sync-dismiss-button"
                onClick={onDismiss}
              >
                Dismiss
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div
      className="sync-backdrop"
      role="status"
      aria-live="polite"
      aria-label="Syncing messages"
    >
      <div className="sync-card">
        <span className="sync-spinner" aria-hidden="true" />
        <p className="sync-title">Syncing messages…</p>
        <p className="sync-count">
          {imported} of {total}
        </p>
      </div>
    </div>
  );
}
