import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { diag } from "./diag";

/** How far past the viewport an element still counts as near (px). */
export const NEAR_VIEWPORT_MARGIN_PX = 200;

/**
 * Pure geometry for the fallback check: true when `rect` intersects
 * the viewport expanded by `marginPx` on every side. A zero-area
 * rect (a `display: none` or zero-size element) is never near — the
 * observer reports those as not intersecting too.
 */
export function isRectNearViewport(
  rect: { top: number; bottom: number; left: number; right: number },
  viewportWidth: number,
  viewportHeight: number,
  marginPx: number = NEAR_VIEWPORT_MARGIN_PX,
): boolean {
  if (rect.bottom <= rect.top || rect.right <= rect.left) return false;
  return (
    rect.bottom >= -marginPx &&
    rect.top <= viewportHeight + marginPx &&
    rect.right >= -marginPx &&
    rect.left <= viewportWidth + marginPx
  );
}

/**
 * What a rescue rect check found (see `classifyNearViewportRescue`):
 * - `rescued` — the rect is near the viewport: flip near.
 * - `zero-rect` — the element has no layout (zero-area rect): it
 *   can't be near yet, whatever the observer says.
 * - `offscreen` — a real rect, but outside the viewport (plus the
 *   margin): legitimately not near — a tile below the fold.
 */
export type NearViewportRescue = "rescued" | "zero-rect" | "offscreen";

/**
 * Pure classification for a rescue rect check: a zero-area rect is
 * `zero-rect` (never near), a rect intersecting the expanded
 * viewport is `rescued`, anything else is `offscreen`. The hook
 * logs the first two (a rescue means the observer missed; a
 * zero rect after the rescue window means the element never got
 * layout) and stays silent for `offscreen` — most tiles in a long
 * grid are below the fold on purpose.
 */
export function classifyNearViewportRescue(
  rect: { top: number; bottom: number; left: number; right: number },
  viewportWidth: number,
  viewportHeight: number,
  marginPx: number = NEAR_VIEWPORT_MARGIN_PX,
): NearViewportRescue {
  if (rect.bottom <= rect.top || rect.right <= rect.left) return "zero-rect";
  return isRectNearViewport(rect, viewportWidth, viewportHeight, marginPx)
    ? "rescued"
    : "offscreen";
}

/**
 * True once the element is near the viewport (200px margin) — and true
 * forever after. Media tiles and file rows stay cheap placeholders
 * until then, so a conversation with hundreds of photos doesn't mount
 * hundreds of images, URL resolutions, and download requests the
 * moment the tab opens. Without an IntersectionObserver (an old
 * webview) everything counts as near at once.
 *
 * The ref is a callback ref, so it works when the element mounts
 * LATE: a thread video tile only renders its button once the
 * download lands, and the observer attaches when the button
 * appears — a ref object checked once on mount would miss it.
 * The Videos tab's tiles and file rows render their element from
 * the first paint, so they behave exactly as before.
 *
 * Three rescues, in order — the observer alone proved unreliable
 * for tiles mounting while the detail pane opens (2026-11-18: all
 * Photos tiles blank on first open, fixed by a tab-switch remount,
 * and the timer fallback alone did not rescue them on device):
 * 1. A synchronous rect check in a layout effect on mount: a tile
 *    mounting into settled layout flips near before its first
 *    paint — no observer delivery and no timer needed, so it
 *    survives remounts (every mount checks again) and a missed
 *    observer. Only one forced layout per commit: consecutive
 *    reads share the cached layout.
 * 2. The IntersectionObserver (primary for scrolling): still the
 *    only thing that wakes a tile scrolled into view.
 * 3. The timer fallback (600ms, then 2s): each check reads the rect
 *    once, only while still not near — for a tile whose mount-time
 *    layout wasn't settled yet (the pane mid-transition).
 * TEMP-DIAG: a timer rescue logs (the observer + mount check both
 * missed), and a zero-area rect at the 2s check logs with the rect
 * numbers — the device test that decides which rescue failed and
 * why. Off-screen tiles stay silent. `debugLabel` (an attachment
 * id) names the element in those lines; without one the lines say
 * "element".
 */
export function useNearViewport<T extends HTMLElement>(
  debugLabel?: string,
): [(el: T | null) => void, boolean] {
  const [element, setElement] = useState<T | null>(null);
  const [near, setNear] = useState(false);
  const ref = useCallback((el: T | null) => {
    setElement(el);
  }, []);
  // The mount-time check (rescue 1): a tile mounting into settled
  // layout flips near synchronously, before first paint — no timer
  // to reset, no observer delivery to wait for. A mid-transition
  // mount reads a clipped rect and stays not-near; the observer and
  // the timers below still cover it.
  useLayoutEffect(() => {
    if (near) return;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    if (
      isRectNearViewport(
        element.getBoundingClientRect(),
        window.innerWidth,
        window.innerHeight,
      )
    ) {
      setNear(true);
    }
  }, [element, near]);
  useEffect(() => {
    if (near) return;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: `${NEAR_VIEWPORT_MARGIN_PX}px` },
    );
    observer.observe(element);
    const label = debugLabel ?? "element";
    const checkRect = (atMs: number) => {
      const rect = element.getBoundingClientRect();
      const rescue = classifyNearViewportRescue(
        rect,
        window.innerWidth,
        window.innerHeight,
      );
      if (rescue === "rescued") {
        // TEMP-DIAG: the observer missed the initial delivery and
        // the mount-time check didn't catch it either — the timer
        // did. Silent on a healthy run (the observer fires first
        // and the timers are cleared).
        diag(
          "info",
          `nearViewport: ${label} rescued by the ${atMs}ms rect check`,
        );
        setNear(true);
        observer.disconnect();
      } else if (rescue === "zero-rect" && atMs >= 2000) {
        // TEMP-DIAG: still not near after the rescue window, with a
        // zero-area rect — the element never got layout (a clipped
        // ancestor, or a mount that never settled). Rect numbers
        // only, no PII. A zero rect at 600ms can still be a
        // mid-transition mount, so only the 2s check logs it.
        diag(
          "info",
          `nearViewport: ${label} still not near after ${atMs}ms — zero rect ` +
            `top=${rect.top} bottom=${rect.bottom} left=${rect.left} ` +
            `right=${rect.right} viewport=${window.innerWidth}x${window.innerHeight}`,
        );
      }
      // Offscreen: legitimately below the fold — silent.
    };
    const fallbackTimers: number[] = [];
    fallbackTimers.push(window.setTimeout(() => checkRect(600), 600));
    fallbackTimers.push(window.setTimeout(() => checkRect(2000), 2000));
    return () => {
      observer.disconnect();
      for (const timer of fallbackTimers) window.clearTimeout(timer);
    };
  }, [element, near, debugLabel]);
  return [ref, near];
}
