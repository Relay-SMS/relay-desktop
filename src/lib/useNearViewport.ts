import { useCallback, useEffect, useState } from "react";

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
      { rootMargin: "200px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, near]);
  return [ref, near];
}
