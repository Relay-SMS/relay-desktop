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
    }, exitMs);
  }, [exitMs]);

  return { closing, requestClose };
}
