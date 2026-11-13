/**
 * Sync progress dialog — Kristin's mockup: a simple centered card with a
 * ring spinner, "Syncing messages…" and an "X of Y" counter. No buttons;
 * it dismisses itself when the sync finishes. Shown on launch and whenever
 * the connection drops and comes back.
 */
export function SyncDialog({
  imported,
  total,
}: {
  imported: number;
  total: number;
}) {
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
