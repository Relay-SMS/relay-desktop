/**
 * Map directions for detected addresses (round 53, reworked round 54,
 * preview removed round 56): the inline map preview is gone — Kristin
 * tested Apple/Google/OSM and none of them really work — so the
 * address pill ("Get directions") is the only map action left, and
 * this module keeps only the opener it taps. The geocode (Nominatim)
 * + Apple OG unfurl machinery went with the preview card
 * (`MapPreviewCard.tsx`, deleted round 56).
 */

import { openUrl } from "@tauri-apps/plugin-opener";
import { directionsUrl, type MapsProvider } from "./smartActions";

/**
 * Open directions to an address in the user's maps provider
 * (`directionsUrl`, the address pill's "Get directions" action):
 * System default tries the `geo:` URI first (the OS handler takes it
 * when one exists — macOS opens Apple Maps, GNOME Maps takes it on
 * Linux), falling back to OpenStreetMap directions on the web when the
 * opener rejects it (no handler registered, e.g. Windows). The other
 * providers go straight to their directions URL. The caller reports a
 * failure when even the fallback rejects (nothing can open a link at
 * all).
 */
export async function openMapsDirections(
  provider: MapsProvider,
  address: string,
): Promise<void> {
  if (provider === "system") {
    try {
      await openUrl(directionsUrl("system", address));
      return;
    } catch {
      // No geo: handler — fall through to the web fallback.
    }
    await openUrl(directionsUrl("osm", address));
    return;
  }
  await openUrl(directionsUrl(provider, address));
}
