/**
 * Map previews for detected addresses (round 53): the same open
 * stack as the phone — Nominatim geocoding
 * (nominatim.openstreetmap.org, free, no key) into a staticmap
 * (staticmap.openstreetmap.de) PNG. The preview image is ALWAYS
 * OpenStreetMap, whatever the user's "Open in" provider choice
 * (see `smartActions.ts` — the choice affects "Open in" only).
 *
 * TAP-TO-LOAD only: geocoding sends the address to OSM's server,
 * and addresses can be home addresses — so nothing is fetched
 * until the user taps "Show map" on the card (`MapPreviewCard`).
 * The fetch goes through `@tauri-apps/plugin-http`, the same
 * Rust-side fetch the link previews use (the webview cannot fetch
 * arbitrary URLs — CORS); the static image itself loads as a plain
 * remote `<img>`, like an Open Graph image.
 *
 * Nominatim's usage policy is BINDING and this module honors it:
 * - Max 1 request/second per app: geocode requests are serialized
 *   through one queue, each starting ≥1000 ms after the previous
 *   one started (a burst of taps queues instead of hammering).
 * - An identifying User-Agent naming Relay + a contact.
 * - Results MUST be cached: geocodes are cached in memory per
 *   normalized address (256 entries, eldest evicted — the link
 *   preview cache's shape). Failures are NOT cached (unlike the
 *   link preview's cached "no preview"): a transient Nominatim or
 *   static-service outage must not stick for the session, since
 *   the card offers a retry.
 *
 * Fail-soft everywhere: any failure is a `null` geocode, never a
 * throw — the address stays tappable ("Open in Maps") with no
 * preview. The static service is volunteer-run and has had
 * downtime; the card's `<img>` error state covers that side.
 */

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  mapsUrl,
  mapsUrlForCoords,
  type MapsProvider,
} from "./smartActions";

/** A geocoded address: the coordinates + the name Nominatim resolved. */
export interface GeocodeResult {
  lat: number;
  lon: number;
  displayName: string;
}

const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
// Identifying UA, per the usage policy: the app name + a contact.
const NOMINATIM_USER_AGENT = "Relay Desktop/1.0 (support@getrelaysms.com)";
const CONNECT_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 15_000;
/** Nominatim's rate limit: at most one request per second per app. */
const MIN_GEOCODE_INTERVAL_MS = 1000;
/** In-memory geocode cache, 256 entries, eldest evicted. */
const MAX_CACHE_ENTRIES = 256;
const geocodeCache = new Map<string, GeocodeResult>();
/** In-flight geocodes, deduped by normalized address. */
const pendingGeocodes = new Map<string, Promise<GeocodeResult | null>>();
/** The throttle chain: each geocode waits its turn, ≥1s after the
 * previous request started. */
let throttleChain: Promise<void> = Promise.resolve();
let lastGeocodeStartMs = 0;

/** The cache key for `address`: lowercased, whitespace collapsed,
 * surrounding punctuation trimmed — "123 Main St" and " 123  MAIN
 * ST " geocode once. */
export function normalizeAddressForCache(address: string): string {
  return address
    .toLowerCase()
    .replace(/[\s]+/g, " ")
    .replace(/^[.,;:!?\s]+|[.,;:!?\s]+$/g, "")
    .trim();
}

/** The cached geocode for `address`, if this process already resolved
 * it — `undefined` when uncached. Failures are never cached (see the
 * module doc), so this only ever returns a hit. */
export function getCachedGeocode(address: string): GeocodeResult | undefined {
  return geocodeCache.get(normalizeAddressForCache(address));
}

/** Forget every cached geocode (tests; nothing in the app calls this). */
export function clearGeocodeCache(): void {
  geocodeCache.clear();
}

/** How many geocodes are cached (tests assert the cap with this). */
export function geocodeCacheSize(): number {
  return geocodeCache.size;
}

/**
 * The static map image URL for a coordinate pair: the
 * staticmap.openstreetmap.de PNG, 600×300 at zoom 15 with a red
 * pushpin on the spot. `width`/`height` are the requested pixel
 * size (the card renders it at its own width — the image is a
 * fixed-size raster, so a larger request just sharpens it).
 */
export function staticMapUrl(
  lat: number,
  lon: number,
  width = 600,
  height = 300,
): string {
  const center = `${lat},${lon}`;
  return (
    `https://staticmap.openstreetmap.de/staticmap.php` +
    `?center=${center}&zoom=15&size=${width}x${height}` +
    `&markers=${center},red-pushpin`
  );
}

/** The Nominatim search URL for `address` (exported for tests — the
 * fetch itself runs through the Tauri HTTP plugin). */
export function nominatimSearchUrl(address: string): string {
  return `${NOMINATIM_URL}?format=jsonv2&limit=1&q=${encodeURIComponent(address)}`;
}

/**
 * Geocode `address` via Nominatim — or `null` when it doesn't
 * resolve (or the request fails). Cached per normalized address;
 * concurrent callers for the same address share one request; all
 * requests are serialized ≥1s apart (the usage policy). Never
 * throws.
 */
export async function geocodeAddress(
  address: string,
): Promise<GeocodeResult | null> {
  const key = normalizeAddressForCache(address);
  if (key.length === 0) return null;
  const cached = geocodeCache.get(key);
  if (cached !== undefined) return cached;
  const inflight = pendingGeocodes.get(key);
  if (inflight !== undefined) return inflight;
  const promise = (async () => {
    // Serialize: wait until ≥1s after the previous request started.
    const run = throttleChain.then(async () => {
      const wait = Math.max(
        0,
        MIN_GEOCODE_INTERVAL_MS - (Date.now() - lastGeocodeStartMs),
      );
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      lastGeocodeStartMs = Date.now();
      return fetchGeocode(address);
    });
    // Serialize whole requests through the chain: each request
    // waits for the previous one to finish AND until ≥1s after it
    // started, so starts are always ≥1s apart (the 1 req/sec rule)
    // and a burst of taps queues instead of hammering.
    throttleChain = run.then(
      () => undefined,
      () => undefined,
    );
    let result: GeocodeResult | null = null;
    try {
      result = await run;
    } catch {
      result = null;
    }
    // Cache successes only — a failure must not stick (see the
    // module doc: the card's retry re-fetches).
    if (result !== null) {
      if (geocodeCache.size >= MAX_CACHE_ENTRIES) {
        const eldest = geocodeCache.keys().next().value;
        if (eldest !== undefined) geocodeCache.delete(eldest);
      }
      geocodeCache.set(key, result);
    }
    return result;
  })();
  pendingGeocodes.set(key, promise);
  try {
    return await promise;
  } finally {
    pendingGeocodes.delete(key);
  }
}

/** One Nominatim request: the first result's coordinates + display
 * name, or `null` on any failure (non-200, unparseable, no
 * results, non-finite coordinates). */
async function fetchGeocode(address: string): Promise<GeocodeResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const response = await tauriFetch(nominatimSearchUrl(address), {
      method: "GET",
      headers: {
        "User-Agent": NOMINATIM_USER_AGENT,
        Accept: "application/json",
      },
      redirect: "follow",
      connectTimeout: CONNECT_TIMEOUT_MS,
      signal: controller.signal,
    });
    if (response.status !== 200) return null;
    const parsed: unknown = JSON.parse(await response.text());
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const first = parsed[0] as Record<string, unknown>;
    const lat = typeof first.lat === "string" ? Number(first.lat) : NaN;
    const lon = typeof first.lon === "string" ? Number(first.lon) : NaN;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const displayName =
      typeof first.display_name === "string" ? first.display_name : address;
    return { lat, lon, displayName };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Open an address in the user's maps provider (`mapsUrl`): a
 * `geo:` URI for System default — the OS handler takes it when one
 * exists (macOS opens Apple Maps, GNOME Maps takes it on Linux) —
 * falling back to OpenStreetMap on the web when the opener rejects
 * it (no handler registered, e.g. Windows). The other providers go
 * straight to their web URL. The caller reports a failure when
 * even the fallback rejects (nothing can open a link at all).
 */
export async function openMapsAddress(
  provider: MapsProvider,
  address: string,
): Promise<void> {
  if (provider === "system") {
    try {
      await openUrl(mapsUrl("system", address));
      return;
    } catch {
      // No geo: handler — fall through to the web fallback.
    }
    await openUrl(mapsUrl("osm", address));
    return;
  }
  await openUrl(mapsUrl(provider, address));
}

/**
 * Open a coordinate pair in the user's maps provider (the map
 * preview card's "Open" link): same System-default rule as
 * `openMapsAddress` — `geo:lat,lon` first, OpenStreetMap on the
 * web when nothing handles it.
 */
export async function openMapsCoords(
  provider: MapsProvider,
  lat: number,
  lon: number,
): Promise<void> {
  if (provider === "system") {
    try {
      await openUrl(mapsUrlForCoords("system", lat, lon));
      return;
    } catch {
      // No geo: handler — fall through to the web fallback.
    }
    await openUrl(mapsUrlForCoords("osm", lat, lon));
    return;
  }
  await openUrl(mapsUrlForCoords(provider, lat, lon));
}
