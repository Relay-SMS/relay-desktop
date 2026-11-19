import { useCallback, useEffect, useRef, useState } from "react";

/** The exit-animation duration, matching the `dialog-in` entry (~180 ms). */
export const DIALOG_EXIT_MS = 180;

/**
 * Whether the user asks for reduced motion — exit animations (and the
 * entry ones) are skipped entirely in that case.
 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * The standard close-animation pattern for popups: a close request
 * plays the exit animation first (the caller applies the `closing`
 * class while `closing` is true) and only then runs the real close
 * callback, so the popup fades out instead of vanishing. Under
 * reduced motion the close runs immediately.
 *
 * Every close path (X button, backdrop click, Escape, parent-driven
 * choice) must funnel through `requestClose` — calling the parent's
 * close callback directly skips the exit.
 *
 * `closing` resets to false once the close completes, so a popup
 * that reopens under the same hook instance (the call device
 * picker, whose hook lives in the still-mounted call popup) starts
 * fresh instead of mounting in its exit state. A reopen DURING
 * the exit must also cancel the pending close — call `reset`
 * before reopening, or the timer still fires the old close.
 */
export function useDialogExit(onClose: () => void, exitMs = DIALOG_EXIT_MS) {
  const [closing, setClosing] = useState(false);
  const timerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const requestClose = useCallback(() => {
    if (timerRef.current !== null) return;
    if (prefersReducedMotion()) {
      onCloseRef.current();
      return;
    }
    setClosing(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      onCloseRef.current();
      // The close completed: the next open starts un-closed. For
      // dialogs that unmount on close this is a no-op (React drops
      // state updates on unmounted components); for dialogs whose
      // hook outlives them it is the reopen fix.
      setClosing(false);
    }, exitMs);
  }, [exitMs]);

  /** Cancel a pending exit (and clear `closing`) — call before
   * reopening a popup that closed under this hook, so a close
   * requested a moment ago doesn't fire under the reopened popup. */
  const reset = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setClosing(false);
  }, []);

  return { closing, requestClose, reset };
}
