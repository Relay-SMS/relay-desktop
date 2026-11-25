import { useEffect, useLayoutEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  fetchAppleMapsPreview,
  getCachedAppleMapsPreview,
  openMapsDirections,
} from "../lib/mapPreview";
import {
  displayHost,
  getCachedPreviewImageUrl,
  resolvePreviewImageUrl,
  type LinkPreview,
} from "../lib/linkPreview";
import type { MapsProvider } from "../lib/smartActions";

/**
 * The map card for the first address in a message (round 53,
 * reworked round 54): what it shows follows the Settings
 * maps-provider choice.
 *
 * - Apple Maps: a tap-to-load PREVIEW — Relay unfurls the Apple
 *   Maps link for the address through the link-preview Open Graph
 *   machinery (og:image, og:title — Apple's own map card, fetched
 *   with a Safari User-Agent; see `mapPreview.ts`). The tap
 *   geocodes (Nominatim) and fetches the Apple page, so nothing is
 *   sent to anyone until the user taps "Show map". A cached
 *   preview renders on first paint, like the link preview card.
 *   The card's image opens the Apple Maps page; the "Get
 *   directions" button under it opens directions in Apple Maps.
 * - Every other provider (Google, OpenStreetMap, System default):
 *   no preview image exists (Google needs a billed API key, the
 *   OSM static service is dead, System has no provider), so the
 *   card IS the "Get directions" button — no tap-to-load step, no
 *   fetch of any kind before the tap.
 *
 * Fail-soft, Apple: a geocode failure, a page with no usable OG
 * tags (og:image is UNCONFIRMED — see `mapPreview.ts`, the device
 * test is the final confirmation), or a failed image all land on
 * the "Get directions" button, exactly like the other providers.
 * A failed open shows a note under the button; the address itself
 * stays tappable ("Open in Maps" on the span itself).
 *
 * `onContentChange` (optional) fires after every layout commit
 * that changes the card's height, like `LinkPreviewCard` — the
 * thread's scroll-anchoring polyfill re-pins the view.
 */
export function MapPreviewCard({
  address,
  mapsProvider,
  onContentChange,
}: {
  address: string;
  mapsProvider: MapsProvider;
  onContentChange?: () => void;
}) {
  // The Apple preview's load state. Non-Apple providers never use
  // it — they render the button directly below.
  const [status, setStatus] = useState<"idle" | "loading" | "loaded" | "nopreview">(
    () => {
      if (mapsProvider !== "apple") return "nopreview";
      const cached = getCachedAppleMapsPreview(address);
      return cached === undefined ? "idle" : cached === null ? "nopreview" : "loaded";
    },
  );
  const [preview, setPreview] = useState<LinkPreview | null>(() => {
    if (mapsProvider !== "apple") return null;
    const cached = getCachedAppleMapsPreview(address);
    return cached ?? null;
  });
  const [imageFailed, setImageFailed] = useState(false);
  // The image source, pinned like LinkPreviewCard's: the cached
  // blob URL when warmed, else the disk blob URL when cached, else
  // the remote URL (which this mount then warms for the next one).
  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [openFailed, setOpenFailed] = useState(false);

  // Tell the thread the card's height changed (pill → loading →
  // card, the image failed and dropped out, or the open failed and
  // the note appeared). Layout effect: the parent re-renders and
  // re-pins before paint, so the view never jumps.
  // `onContentChange` is intentionally NOT a dep — the parent passes
  // a stable callback, and re-running on its identity would loop.
  useLayoutEffect(() => {
    onContentChange?.();
  }, [status, preview, imageSrc, imageFailed, openFailed]);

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

  const open = () => {
    setOpenFailed(false);
    void openMapsDirections(mapsProvider, address).catch(() =>
      setOpenFailed(true),
    );
  };

  const directionsButton = (
    <DirectionsButton
      address={address}
      openFailed={openFailed}
      onOpen={open}
    />
  );

  // Every provider but Apple: the card is the button, no fetch.
  if (mapsProvider !== "apple") return directionsButton;

  const load = () => {
    setStatus("loading");
    setImageFailed(false);
    void fetchAppleMapsPreview(address).then((found) => {
      if (found === null) {
        setPreview(null);
        setStatus("nopreview");
        return;
      }
      setPreview(found);
      setStatus("loaded");
    });
  };

  if (status === "idle") {
    return (
      <div className="map-preview-directions-wrap">
        <button
          type="button"
          className="map-preview-load"
          onClick={(e) => {
            // Inside the bubble, whose click opens the bubble menu —
            // the pill tap wins (same rule as the OTP pill).
            e.stopPropagation();
            load();
          }}
          aria-label={`Show map for ${address}`}
          title="Show map"
        >
          Show map
        </button>
      </div>
    );
  }

  if (status === "loading") {
    return (
      <div className="map-preview-directions-wrap">
        <div className="map-preview-loading" aria-live="polite">
          Loading map…
        </div>
      </div>
    );
  }

  if (status === "nopreview" || preview === null) {
    // No preview for this address (geocode failed, or Apple served
    // no usable OG image) — just the button, like OSM.
    return directionsButton;
  }

  const headline = preview.title ?? preview.description;
  const domain =
    preview.siteName ?? displayHost(preview.url) ?? "Apple Maps";
  const openLink = () => {
    void openUrl(preview.url).catch(() => undefined);
  };

  return (
    <div
      className="link-preview-card"
      role="link"
      tabIndex={0}
      aria-label={headline ? `Open link: ${headline}` : `Open link: ${preview.url}`}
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
      {preview.imageUrl && !imageFailed && imageSrc && (
        <img
          className="link-preview-image"
          src={imageSrc}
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
      <div className="map-preview-apple-footer">{directionsButton}</div>
    </div>
  );
}

/** The "Get directions" button (+ failed-open note) — the whole card
 * for non-Apple providers, the footer for the Apple preview card. */
function DirectionsButton({
  address,
  openFailed,
  onOpen,
}: {
  address: string;
  openFailed: boolean;
  onOpen: () => void;
}) {
  return (
    <div className="map-preview-directions-wrap">
      <button
        type="button"
        className="map-preview-directions"
        onClick={(e) => {
          // Inside the bubble, whose click opens the bubble menu —
          // the button tap wins (same rule as the OTP pill).
          e.stopPropagation();
          onOpen();
        }}
        aria-label={`Get directions to ${address}`}
        title="Get directions"
      >
        Get directions
      </button>
      {openFailed && (
        <div className="map-preview-error" role="status">
          Couldn&apos;t open Maps.
        </div>
      )}
    </div>
  );
}
