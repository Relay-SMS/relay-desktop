/**
 * Map actions for detected addresses (round 53, reworked round 54):
 * the card under an address is a "Get directions" button opening
 * the address in the user's Settings maps-provider choice — EXCEPT
 * for the Apple Maps provider, where the card is a preview: Relay
 * unfurls an Apple Maps link (`maps.apple.com/?q=ADDRESS&ll=LAT,LON`)
 * through the link-preview Open Graph machinery (og:image, og:title
 * — Apple's own map card in the bubble; free, no key, Relay
 * doesn't own or host the image).
 *
 * The verdicts, verified by web search 2026-11-25:
 * - Apple static images: NO keyless method exists (MapKit JS needs
 *   a paid Developer account + signed JWTs; Maps Web Snapshots need
 *   a signed URL from the same private key). The OG unfurl is the
 *   keyless Apple preview instead.
 * - Google static images: NO keyless method (Static Maps API needs
 *   a billed API key). Button only.
 * - OpenStreetMap: the round-53 static service
 *   (staticmap.openstreetmap.de) is dead (DNS NXDOMAIN, verified
 *   twice). Per Kristin's explicit preference: no preview, button
 *   only.
 * - System default: no provider to preview from. Button only.
 *
 * The Apple OG preview is HONESTLY UNCONFIRMED: the live fetch of
 * a maps.apple.com place page serves the page, but the fetch
 * returned rendered text, not head meta tags, so og:image/og:title
 * were never directly observed. The balance of evidence says they
 * exist and are UA-gated (Clerk.AI's docs: Apple Maps URLs render
 * a map-snapshot card, "pull Open Graph data for title and image",
 * "scrape with a Safari user agent — a Firefox user agent is
 * rejected"; Apple's TN3156 documents the OG image rules — 900px
 * minimum width, 1 MB page limit — and iMessage unfurls
 * maps.apple.com links into map cards in the real world). One
 * counterpoint: a SwiftLinkPreview issue reports Apple Maps
 * previews failing (title came back as "Google maps") — possibly
 * the same UA issue. So the fetch uses a Safari User-Agent, and
 * the card FAILS SOFT: no og:image (or any fetch/geocode failure)
 * → the Apple card is just the "Get directions" button, exactly
 * like OSM. Do NOT present the Apple preview as working until
 * Kristin sees the card on a device — the device test is the final
 * confirmation. A failed OG fetch is cached as "no preview" by the
 * link-preview cache, like every other link, so it sticks for the
 * session; the button still works.
 *
 * Tap-to-load, Apple only: the geocode (Nominatim) and the Apple
 * page fetch happen ONLY after the user taps "Show map" — the
 * address is sent to nobody until then. The other providers fetch
 * nothing at all: their button needs no geocode, since every
 * directions URL takes the address string directly.
 *
 * Nominatim's usage policy is BINDING and this module honors it
 * (same as round 53): max 1 request/second per app (serialized
 * queue), an identifying User-Agent naming Relay + a contact, and
 * results cached (256 entries, eldest evicted). Failures are NOT
 * cached, so a retry can succeed.
 */

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  fetchLinkPreview,
  getCachedLinkPreview,
  type LinkPreview,
} from "./linkPreview";
import { directionsUrl, mapsUrl, type MapsProvider } from "./smartActions";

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

// Apple serves its maps pages' Open Graph tags to a Safari UA and
// rejects other UAs (see the module doc) — the Apple preview fetch
// must use this, not the link preview's default Chrome UA.
const SAFARI_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/18.0 Safari/605.1.15";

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

/** The Nominatim search URL for `address` (exported for tests — the
 * fetch itself runs through the Tauri HTTP plugin). */
export function nominatimSearchUrl(address: string): string {
  return `${NOMINATIM_URL}?format=jsonv2&limit=1&q=${encodeURIComponent(address)}`;
}

/**
 * The Apple Maps link Relay unfurls for the preview: the address as
 * the search query plus the geocoded coordinates as the pin
 * (`ll`). Coordinates are fixed to 6 decimals so the URL is
 * deterministic for the cache key.
 */
export function appleMapsPreviewUrl(
  address: string,
  lat: number,
  lon: number,
): string {
  return (
    `https://maps.apple.com/?q=${encodeURIComponent(address)}` +
    `&ll=${lat.toFixed(6)},${lon.toFixed(6)}`
  );
}

/**
 * The Apple Maps preview for `address`: geocode it (Nominatim),
 * then unfurl the Apple Maps link through the link-preview OG
 * machinery with a Safari User-Agent. Returns the preview, or
 * `null` when there is no preview to show (geocode failure, page
 * fetch failure, or a page with no usable OG tags) — the caller
 * falls back to the "Get directions" button. Never throws. The
 * preview is only usable as a card when it carries an image
 * (`imageUrl`); a title-only preview is also `null` here, so the
 * card never renders a text-only box for Apple.
 */
export async function fetchAppleMapsPreview(
  address: string,
): Promise<LinkPreview | null> {
  const found = await geocodeAddress(address);
  if (found === null) return null;
  const preview = await fetchLinkPreview(
    appleMapsPreviewUrl(address, found.lat, found.lon),
    SAFARI_USER_AGENT,
  );
  return preview !== null && preview.imageUrl !== undefined ? preview : null;
}

/**
 * The cached Apple preview for `address`, if this process already
 * resolved it — a preview with an image, `null` for a cached "no
 * preview" (or a cached preview with no image), or `undefined`
 * when uncached. Lets a card render its cached preview on first
 * paint instead of popping in after mount (the pop-in grows the
 * thread and shifts the view up). Same key cleaning as the
 * geocode cache.
 */
export function getCachedAppleMapsPreview(
  address: string,
): LinkPreview | null | undefined {
  const found = getCachedGeocode(address);
  if (found === undefined) return undefined;
  const cached = getCachedLinkPreview(
    appleMapsPreviewUrl(address, found.lat, found.lon),
  );
  if (cached === undefined) return undefined;
  return cached !== null && cached.imageUrl !== undefined ? cached : null;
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
 * Open directions to an address in the user's maps provider
 * (`directionsUrl`, the map card's "Get directions" button): same
 * System-default rule as `openMapsAddress` — `geo:` first,
 * OpenStreetMap directions on the web when nothing handles it.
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
