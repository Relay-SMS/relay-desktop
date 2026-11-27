import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  displayHost,
  fetchLinkPreview,
  firstPreviewUrl,
  getCachedLinkPreview,
  getCachedPreviewImageUrl,
  resolvePreviewImageUrl,
  type LinkPreview,
} from "../lib/linkPreview";

/**
 * A link preview card for the first URL in a message body: the page's
 * Open Graph image, title and site, fetched on-device for display only
 * (see `src/lib/linkPreview.ts`). Renders nothing when the body has no
 * URL or the page yields no preview. Port of mobile's LinkPreviewCard
 * (round 17): the image on top (16:9 crop), then the title (or the
 * description when there is no title) and the site name (or the URL
 * host). The card is display-only: tapping it opens the URL in the
 * browser; nothing is ever attached to a message.
 *
 * The caller (ThreadView) skips this on FAILED messages: the card tap
 * would fight the tap-to-retry, the same reason linkification is off
 * there on mobile.
 *
 * `onContentChange` (optional) fires after every layout commit that
 * changes the card's height, so the thread's scroll-anchoring
 * polyfill can re-pin the view — the card's own `setPreview`
 * re-renders only the card, and the parent would otherwise never see
 * the growth. The image box itself is reserved (16:9) from the first
 * paint of a preview with an image (`.link-preview-image-reserve`),
 * so the image landing changes no height — the tick covers the
 * preview landing and the image failing, not the image arriving.
 */
export function LinkPreviewCard({
  body,
  onContentChange,
}: {
  body: string;
  onContentChange?: () => void;
}) {
  const url = useMemo(() => firstPreviewUrl(body), [body]);
  // `undefined` while loading, `null` when the page yields no preview.
  // Initialized from the fetch cache, so a re-entered thread renders
  // its cards on first paint instead of popping them in after mount
  // (the pop-in grows the thread and shifts the view up).
  const [preview, setPreview] = useState<LinkPreview | null | undefined>(
    () => (url ? getCachedLinkPreview(url) : undefined),
  );
  const [imageFailed, setImageFailed] = useState(false);
  // The image source is pinned when the preview lands: the cached
  // blob URL when the image was already warmed (instant on re-entry),
  // else the disk blob URL when cached (instant on the first mount
  // after a restart), else the remote URL — which this mount then
  // warms for the next one. Pinned in state so a blob landing
  // mid-mount never swaps the src under a loading image.
  const [imageSrc, setImageSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    setImageFailed(false);
    // A cached URL already renders from the initial state — no reset
    // to `undefined`, or the card would flash to the placeholder and
    // grow back on every mount.
    const cached = getCachedLinkPreview(url);
    if (cached !== undefined) {
      setPreview(cached);
      return;
    }
    setPreview(undefined);
    void fetchLinkPreview(url).then((loaded) => {
      if (!cancelled) setPreview(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  // Pin the image source when the preview (or its image URL) lands.
  // A session hit pins at once (instant on re-entry, unchanged).
  // Otherwise the disk lookup is awaited BEFORE the remote URL is
  // pinned — the lookup is local and fast, and pinning the remote
  // URL first would re-download an image the disk cache already
  // holds (the first mount after a restart). A miss pins the remote
  // URL and warms both caches for the next mount (inside the
  // resolve). The src resets to null while resolving so a previous
  // image never shows under the new card's text.
  const imageUrl = preview?.imageUrl;
  useEffect(() => {
    if (!imageUrl) {
      setImageSrc(null);
      return;
    }
    const cached = getCachedPreviewImageUrl(imageUrl);
    if (cached !== undefined) {
      setImageSrc(cached);
      return;
    }
    let cancelled = false;
    setImageSrc(null);
    void resolvePreviewImageUrl(imageUrl).then((src) => {
      if (!cancelled) setImageSrc(src);
    });
    return () => {
      cancelled = true;
    };
  }, [imageUrl]);

  // Tell the thread the card's height changed (preview resolved, the
  // image source pinned in and the image appeared, or the image
  // failed and dropped out). Layout effect: the parent re-renders
  // and re-pins before paint, so the view never jumps.
  // `onContentChange` is intentionally NOT a dep — the parent passes
  // a stable callback, and re-running on its identity would loop.
  useLayoutEffect(() => {
    onContentChange?.();
  }, [preview, imageFailed, imageSrc]);

  if (!url || preview === null) return null;
  if (preview === undefined) {
    // Loading: reserve the card's space so the thread doesn't grow
    // when the preview lands (the growth shifted the view up onto the
    // card). Text-only cards are ~90px; image cards are taller, and the
    // scroll-anchoring polyfill covers the rest.
    return <div className="link-preview-placeholder" aria-hidden="true" />;
  }

  const headline = preview.title ?? preview.description;
  const domain = preview.siteName ?? displayHost(preview.url);
  const openLink = () => {
    // Outside the desktop app (or if the opener is unavailable) the
    // open fails silently — the card is display-only, never critical.
    void openUrl(preview.url).catch(() => undefined);
  };

  return (
    <div
      className="link-preview-card"
      role="link"
      tabIndex={0}
      aria-label={headline ? `Open link: ${headline}` : `Open link: ${preview.url}`}
      // The card sits inside the bubble, whose click opens the bubble
      // popup — the card tap wins (opens the browser), like mobile's
      // clickable card inside its bubble.
      onClick={(e) => {
        e.stopPropagation();
        openLink();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          openLink();
        }
      }}
    >
      {preview.imageUrl && !imageFailed &&
        (imageSrc ? (
          <img
            className="link-preview-image"
            src={imageSrc}
            // Decorative: the title below carries the meaning.
            alt=""
            draggable={false}
            onError={() => setImageFailed(true)}
          />
        ) : (
          // Round 60, item t — reserve the 16:9 image box while the
          // source resolves: the src lands async (even a disk-cache
          // hit goes through readFile → blob URL), and without this
          // the card grows by the image height after mount, jumping
          // the thread. Same aspect-ratio as the image, so swapping
          // the box for the <img> changes no height. A failed image
          // drops the box (and the card shrinks to text — the
          // thread's anchor compensates the shrink).
          <div className="link-preview-image-reserve" aria-hidden="true" />
        ))}
      <div className="link-preview-text">
        {headline && <div className="link-preview-title">{headline}</div>}
        {domain && <div className="link-preview-domain">{domain}</div>}
      </div>
    </div>
  );
}
