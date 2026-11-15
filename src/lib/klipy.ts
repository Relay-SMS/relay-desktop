/**
 * Klipy GIF search for the desktop app — a TypeScript port of the mobile
 * app's KlipyClient (data/klipy/KlipyClient.kt), same endpoints and same
 * response shape, verified against the live API 2026-11-11:
 *
 * - search:   GET https://api.klipy.com/api/v1/{key}/gifs/search?q=…&per_page=25&content_filter=high
 * - trending: GET https://api.klipy.com/api/v1/{key}/gifs/trending?per_page=25&content_filter=high
 *
 * The key is a path segment, not a query parameter, so a request URL is a
 * secret and is never logged. The key comes from the build-time env var
 * `VITE_KLIPY_API_KEY` (injected by CI from the KLIPY_API_KEY repository
 * secret); local builds have no key and the GIF tab degrades to its honest
 * stub instead of calling the network.
 *
 * Klipy's rules (docs.klipy.com, "Integration Requirements" and "API Usage
 * & Attribution Guidelines"):
 * - Direct client-side calls only — no proxy, no server, no cache. Every
 *   GIF tab open fetches trending fresh; every search fetches fresh.
 * - Media loads directly from the URLs in the API response — nothing is
 *   stored, mirrored, or re-hosted.
 * - Results are shown in the order returned, never reordered or filtered
 *   (except ad objects, which are dropped — the Ads API is off).
 * - "Search KLIPY" as the search field placeholder — REQUIRED (see the
 *   GIF tab in PickerDrawer).
 *
 * Response shape: `{ result: boolean, data: { data: [...] } }`. Each item
 * carries `title`, `slug` (the id), `type` ("ad" items are dropped), and a
 * `file` object keyed by size tier first (`hd`/`md`/`sm`/`xs`), each tier
 * holding formats (`gif`/`webp`/`jpg`/`mp4`/`webm`) with `url`/`width`/
 * `height`. The thumbnail is the SMALL gif, the download is the MEDIUM
 * gif, each falling back through the other tiers.
 */

export interface KlipyGif {
  id: string;
  title: string;
  thumbnailUrl: string;
  downloadUrl: string;
  width: number;
  height: number;
  extraSmallUrl: string;
  /**
   * Alias of `extraSmallUrl` — the EXTRA-SMALL rendition URL, the last
   * tier of the GIF send walk (MEDIUM → SMALL → EXTRA-SMALL). Empty
   * when the API response carries no `xs` tier for this GIF.
   */
  xsUrl: string;
}

const BASE_URL = "https://api.klipy.com/api/v1";
const DEFAULT_LIMIT = 25;
const CONTENT_FILTER = "high";
const REQUEST_TIMEOUT_MS = 10_000;

// Must match the placeholder the CI workflow would write when no secret is
// set: that value counts as "no key yet".
const API_KEY_PLACEHOLDER = "YOUR_KLIPY_API_KEY";

function apiKey(): string {
  const key = import.meta.env.VITE_KLIPY_API_KEY as string | undefined;
  return typeof key === "string" ? key : "";
}

/** True once a real key is baked in at build time. */
export function hasKlipyKey(): boolean {
  const key = apiKey();
  return key.length > 0 && key !== API_KEY_PLACEHOLDER;
}

interface KlipyRenditionDto {
  url?: unknown;
  width?: unknown;
  height?: unknown;
}

interface KlipyTierDto {
  gif?: KlipyRenditionDto;
}

interface KlipyFileDto {
  hd?: KlipyTierDto;
  md?: KlipyTierDto;
  sm?: KlipyTierDto;
  xs?: KlipyTierDto;
}

interface KlipyGifDto {
  title?: unknown;
  slug?: unknown;
  file?: KlipyFileDto;
  type?: unknown;
}

interface KlipyResponseDto {
  result?: unknown;
  data?: { data?: KlipyGifDto[] };
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function gifAt(tier: KlipyTierDto | undefined): KlipyRenditionDto | null {
  const gif = tier?.gif;
  if (gif && asString(gif.url).length > 0) return gif;
  return null;
}

function thumbnailGif(file: KlipyFileDto): KlipyRenditionDto | null {
  return gifAt(file.sm) ?? gifAt(file.xs) ?? gifAt(file.md) ?? gifAt(file.hd);
}

function downloadGif(file: KlipyFileDto): KlipyRenditionDto | null {
  return gifAt(file.md) ?? gifAt(file.sm) ?? gifAt(file.xs) ?? gifAt(file.hd);
}

function toKlipyGif(dto: KlipyGifDto): KlipyGif | null {
  if (dto.type === "ad") return null;
  const id = asString(dto.slug);
  if (!id) return null;
  const file = dto.file;
  if (!file) return null;
  const thumb = thumbnailGif(file);
  const download = downloadGif(file);
  if (!thumb || !download) return null;
  const xsUrl = asString(gifAt(file.xs)?.url);
  return {
    id,
    title: asString(dto.title),
    thumbnailUrl: asString(thumb.url),
    downloadUrl: asString(download.url),
    width: asNumber(download.width),
    height: asNumber(download.height),
    extraSmallUrl: xsUrl,
    xsUrl,
  };
}

function parseResponse(body: unknown): KlipyGif[] {
  const response = body as KlipyResponseDto | null;
  if (!response || typeof response !== "object" || response.result !== true) {
    throw new Error("Klipy result=false");
  }
  const items = response.data?.data;
  if (!Array.isArray(items)) return [];
  const gifs: KlipyGif[] = [];
  for (const item of items) {
    const gif = toKlipyGif(item);
    if (gif) gifs.push(gif);
  }
  return gifs;
}

async function fetchGifs(path: string): Promise<KlipyGif[]> {
  const key = apiKey();
  // The full URL carries the key as a path segment — never log it.
  const url = `${BASE_URL}/${encodeURIComponent(key)}/gifs/${path}`;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Klipy HTTP ${response.status}`);
    return parseResponse((await response.json()) as unknown);
  } finally {
    window.clearTimeout(timeout);
  }
}

/** Trending GIFs, fetched fresh every time — no cache (Klipy's rule). */
export function fetchTrending(): Promise<KlipyGif[]> {
  if (!hasKlipyKey()) return Promise.resolve([]);
  return fetchGifs(`trending?per_page=${DEFAULT_LIMIT}&content_filter=${CONTENT_FILTER}`);
}

/** GIFs matching the query, fetched fresh — no cache. Blank query → []. */
export function searchGifs(query: string): Promise<KlipyGif[]> {
  if (!hasKlipyKey() || query.trim().length === 0) return Promise.resolve([]);
  const q = encodeURIComponent(query);
  return fetchGifs(`search?q=${q}&per_page=${DEFAULT_LIMIT}&content_filter=${CONTENT_FILTER}`);
}
