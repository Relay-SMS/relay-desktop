import { useEffect } from "react";

interface DialogProps {
  title: string;
  /** Plain-text body. Omit when rendering `children` instead. */
  body?: string;
  /** Custom content (e.g. a picker list) rendered in place of `body`. */
  children?: React.ReactNode;
  /** Label for the primary button. Omit for an info-only dialog. */
  confirmLabel?: string;
  /** Label for the secondary button. Defaults to "Cancel" with a confirm button, "OK" without. */
  cancelLabel?: string;
  /** The primary button is destructive (Delete). */
  destructive?: boolean;
  /** Disables the primary button (e.g. until a form in `children` is valid). */
  confirmDisabled?: boolean;
  /** Extra class on the card (e.g. a wider manage dialog). */
  className?: string;
  onConfirm?: () => void;
  onClose: () => void;
}

/**
 * A small centered dialog over a dimmed backdrop: confirmations (delete a
 * conversation) and honest notes (things that need the phone link).
 * Closes on the backdrop click or Escape.
 */
export function Dialog({
  title,
  body,
  children,
  confirmLabel,
  cancelLabel,
  destructive,
  confirmDisabled,
  className,
  onConfirm,
  onClose,
}: DialogProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`dialog-card${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        {/* The shared top-right X (`.dialog-close`, like New group /
            New message) — only where a Cancel button exists (i.e. a
            confirm action): the X is the second way to cancel.
            Info-only dialogs (OK button, no Cancel) get no X. No
            closing animation here, so it calls `onClose` directly. */}
        {confirmLabel && (
          <button
            type="button"
            className="dialog-close"
            onClick={onClose}
            aria-label="Close"
          >
            ×
          </button>
        )}
        <h2 className="dialog-title">{title}</h2>
        {children ?? (body !== undefined && <p className="dialog-body">{body}</p>)}
        <div className="dialog-actions">
          <button
            type="button"
            className="dialog-button secondary"
            onClick={onClose}
          >
            {cancelLabel ?? (confirmLabel ? "Cancel" : "OK")}
          </button>
          {confirmLabel && (
            <button
              type="button"
              className={`dialog-button primary${destructive ? " destructive" : ""}`}
              disabled={confirmDisabled}
              onClick={() => {
                onConfirm?.();
                onClose();
              }}
            >
              {confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
