import { useLayoutEffect, useState } from "react";
import {
  geocodeAddress,
  openMapsCoords,
  staticMapUrl,
  type GeocodeResult,
} from "../lib/mapPreview";
import type { MapsProvider } from "../lib/smartActions";

/**
 * A tap-to-load map preview for the first address in a message
 * (round 53): a "Show map" pill under the text — nothing is
 * fetched until the user taps it, because geocoding sends the
 * address to OSM's server and addresses can be home addresses.
 * The tap geocodes via Nominatim, then shows the static
 * OpenStreetMap image with its attribution ("© OpenStreetMap
 * contributors") and an "Open in Maps" button (the user's
 * provider choice, at the geocoded coordinates).
 *
 * Fail-soft, both halves: a failed geocode shows a retry pill and
 * the address stays tappable ("Open in Maps" on the span itself);
 * a failed static image (the volunteer-run service has had
 * downtime) keeps the card's text + Open button and drops only
 * the image. The preview image is ALWAYS OpenStreetMap, whatever
 * the provider choice — the choice affects "Open in" only.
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
  const [status, setStatus] = useState<"idle" | "loading" | "loaded" | "failed">(
    "idle",
  );
  const [result, setResult] = useState<GeocodeResult | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);

  // Tell the thread the card's height changed (loading → loaded,
  // the image failed and dropped out, or the open failed and the
  // note appeared). Layout effect: the parent re-renders and
  // re-pins before paint, so the view never jumps.
  // `onContentChange` is intentionally NOT a dep — the parent passes
  // a stable callback, and re-running on its identity would loop.
  useLayoutEffect(() => {
    onContentChange?.();
  }, [status, imageFailed, openFailed, result]);

  const load = () => {
    setStatus("loading");
    setImageFailed(false);
    void geocodeAddress(address).then((found) => {
      if (found === null) {
        setStatus("failed");
        setResult(null);
        return;
      }
      setResult(found);
      setStatus("loaded");
    });
  };

  const open = () => {
    if (result === null) return;
    setOpenFailed(false);
    void openMapsCoords(mapsProvider, result.lat, result.lon).catch(() =>
      setOpenFailed(true),
    );
  };

  if (status === "idle") {
    return (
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
    );
  }

  if (status === "loading") {
    return (
      <div className="map-preview-loading" aria-live="polite">
        Loading map…
      </div>
    );
  }

  if (status === "failed" || result === null) {
    return (
      <button
        type="button"
        className="map-preview-load"
        onClick={(e) => {
          e.stopPropagation();
          load();
        }}
        aria-label={`Map couldn't load — try again for ${address}`}
        title="Try again"
      >
        Map couldn&apos;t load — try again
      </button>
    );
  }

  return (
    <div className="map-preview-card">
      {!imageFailed && (
        <img
          className="map-preview-image"
          src={staticMapUrl(result.lat, result.lon)}
          alt={`Map of ${result.displayName}`}
          draggable={false}
          onError={() => setImageFailed(true)}
        />
      )}
      <div className="map-preview-text">
        <div className="map-preview-name">{result.displayName}</div>
        <div className="map-preview-footer">
          <span className="map-preview-attribution">
            © OpenStreetMap contributors
          </span>
          <button
            type="button"
            className="map-preview-open"
            onClick={(e) => {
              e.stopPropagation();
              open();
            }}
            aria-label={`Open ${result.displayName} in Maps`}
          >
            Open in Maps
          </button>
        </div>
        {openFailed && (
          <div className="map-preview-error" role="status">
            Couldn&apos;t open Maps.
          </div>
        )}
      </div>
    </div>
  );
}
