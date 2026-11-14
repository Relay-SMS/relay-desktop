import { useEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  displayHost,
  fetchLinkPreview,
  firstPreviewUrl,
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
 */
export function LinkPreviewCard({ body }: { body: string }) {
  const url = useMemo(() => firstPreviewUrl(body), [body]);
  // `undefined` while loading, `null` when the page yields no preview.
  const [preview, setPreview] = useState<LinkPreview | null | undefined>(undefined);
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    setPreview(undefined);
    setImageFailed(false);
    void fetchLinkPreview(url).then((loaded) => {
      if (!cancelled) setPreview(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (!url || preview === undefined || preview === null) return null;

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
      {preview.imageUrl && !imageFailed && (
        <img
          className="link-preview-image"
          src={preview.imageUrl}
          // Decorative: the title below carries the meaning.
          alt=""
          draggable={false}
          onError={() => setImageFailed(true)}
        />
      )}
      <div className="link-preview-text">
        {headline && <div className="link-preview-title">{headline}</div>}
        {domain && <div className="link-preview-domain">{domain}</div>}
      </div>
    </div>
  );
}
