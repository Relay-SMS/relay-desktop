import { useCallback, useEffect, useState } from "react";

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
 * Fallback: the observer can miss the first intersection when the
 * element mounts inside a clipped ancestor that is still animating
 * open — the detail pane's tiles mount while `.detail-wrap` is
 * mid-transition (width ~0, overflow hidden), and a missed delivery
 * leaves the tile idle forever: the download and URL effects are
 * one-shot, so only a remount (a tab switch) re-fires them. Past
 * the 300ms transition, a rect check against the settled layout
 * rescues the tile: two checks (600ms, then 2s for a janky open),
 * each a single getBoundingClientRect read, only while still not
 * near. The observer stays primary — scrolling still wakes tiles
 * through it, and a healthy observer fires long before 600ms.
 */
export function useNearViewport<T extends HTMLElement>(): [
  (el: T | null) => void,
  boolean,
] {
  const [element, setElement] = useState<T | null>(null);
  const [near, setNear] = useState(false);
  const ref = useCallback((el: T | null) => {
    setElement(el);
  }, []);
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
    const fallbackTimers: number[] = [];
    const checkRect = () => {
      const rect = element.getBoundingClientRect();
      if (
        isRectNearViewport(rect, window.innerWidth, window.innerHeight)
      ) {
        setNear(true);
        observer.disconnect();
      }
    };
    fallbackTimers.push(window.setTimeout(checkRect, 600));
    fallbackTimers.push(window.setTimeout(checkRect, 2000));
    return () => {
      observer.disconnect();
      for (const timer of fallbackTimers) window.clearTimeout(timer);
    };
  }, [element, near]);
  return [ref, near];
}
