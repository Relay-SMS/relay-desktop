/**
 * Link previews for the first URL in a message body — a TypeScript port
 * of mobile's LinkPreviewFetcher (round 17) + LinkPreviewCard wiring
 * (round 18 platform rules), with the fetch done Tauri-side because the
 * webview cannot fetch arbitrary URLs (CORS). The fetch goes through
 * `@tauri-apps/plugin-http`, which runs the request in the Rust backend
 * (reqwest) — a direct fetch of the linked page, no proxy, no
 * third-party service, exactly like mobile's plain HTTP GET.
 *
 * Rules, ported exactly from mobile:
 * - The FIRST URL in the body gets a card (image + title/description +
 *   site, tap opens the browser); display-only, never attached; both
 *   directions; the caller skips FAILED messages.
 * - YouTube (watch, Shorts, youtu.be, …): the official oEmbed endpoint
 *   first (title + channel + thumbnail), Open Graph fallback.
 * - X post URLs (`/status/…`): the page's own Open Graph tags reshaped
 *   to the post (text as title, author on the domain line, author's
 *   avatar dropped).
 * - TikTok: a card only when the page yields an image — the script shell
 *   has no Open Graph tags, so in practice no card.
 * - Instagram/Facebook post pages stay on the generic Open Graph path
 *   (login-walled, no anonymous oEmbed).
 *
 * Caching matches mobile: results (including "no preview") are cached
 * in memory, 256 entries, eldest evicted — a URL is fetched once per
 * process no matter how many bubbles show it. Fail-soft everywhere: any
 * failure is a `null` preview, never a throw.
 */

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import {
  MAX_PREVIEW_IMAGE_BYTES,
  readPreviewImage,
  storePreviewImage,
} from "./linkPreviewImageCache";

/** A link preview for a URL in a message body (mobile's `LinkPreview`). */
export interface LinkPreview {
  /** The page URL the preview was fetched for. */
  url: string;
  /** `og:title` (or the `<title>` element, or `twitter:title`). */
  title?: string;
  /** `og:description` (or `twitter:description`). */
  description?: string;
  /** `og:image`, resolved to an absolute http(s) URL. */
  imageUrl?: string;
  /** `og:site_name` — the card falls back to the URL host when absent. */
  siteName?: string;
}

// Mobile's browser UA: sites serve their real page (with Open Graph
// tags) to it. Verified live 2026-11-12 for YouTube and X.
const USER_AGENT =
  "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/126.0.0.0 Mobile Safari/537.36";
const CONNECT_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 15_000;
const MAX_HTML_CHARS = 512 * 1024;
const MAX_OEMBED_CHARS = 64 * 1024;
const MAX_TEXT_CHARS = 500;
const YOUTUBE_OEMBED_URL = "https://www.youtube.com/oembed";
/** Mobile's linkify input cap: no URL detection past 2,000 chars. */
const LINKIFY_INPUT_CAP = 2_000;
/** In-memory preview cache, 256 entries, eldest evicted (like mobile). */
const MAX_CACHE_ENTRIES = 256;
const cache = new Map<string, LinkPreview | null>();
/** In-flight preview fetches, deduped by URL: N cards showing the same
    uncached URL mount at once (a link pasted twice in one thread) and
    must fetch it once, not N times. */
const pendingFetches = new Map<string, Promise<LinkPreview | null>>();
/**
 * OG-image blob cache: remote image URL → blob URL. The preview
 * metadata cache makes re-entry instant for the card's TEXT, but the
 * card's image is a plain remote `<img>` — re-fetched from the
 * network on every mount, which is the "site URLs reload each time"
 * she sees on re-entry. The first mount warms this cache in the
 * background (`warmPreviewImage`); the next mount renders the blob
 * URL instantly, no network. Bounded (64 entries, eldest evicted
 * with its blob URL revoked) — OG images are small, and a session
 * rarely shows more distinct ones. The disk cache
 * (`linkPreviewImageCache.ts`, the mobile cache's mirror) is the
 * persistence layer under this session cache: a warm checks the
 * disk first and stores a network fetch for later launches, so a
 * restart no longer re-downloads every preview image.
 */
const MAX_IMAGE_CACHE_ENTRIES = 64;
const imageCache = new Map<string, string>();
const imagePending = new Set<string>();
/**
 * In-flight disk lookups, deduped by URL: the card's
 * `resolvePreviewImageUrl` and the background `warmPreviewImage`
 * share one lookup when they race on the same image.
 */
const diskPending = new Map<string, Promise<boolean>>();

/**
 * Every URL span in `text` — the same URL recognition as
 * `firstPreviewUrl` (same pattern, same email guard, same trailing
 * punctuation trim, same scheme rules), but all of them, with their
 * positions. The smart-actions segmenter (`smartActions.ts`) uses
 * this so a tracking number or email inside a URL never fragments
 * the URL: URL spans win every overlap. `null` when the body
 * exceeds the input cap (no URL detection past 2,000 chars).
 */
export interface UrlSpan {
  start: number;
  end: number;
  /** The normalized https target (see `toSafeHttpsTargetOrNull`). */
  url: string;
}

export function findUrlSpans(text: string): UrlSpan[] | null {
  if (text.length === 0 || text.length > LINKIFY_INPUT_CAP) return null;
  const spans: UrlSpan[] = [];
  URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    const start = match.index;
    // A domain inside an email address ("user@example.com") is not a
    // link — skip it and keep looking.
    if (start > 0 && text[start - 1] === "@") continue;
    const raw = match[0].replace(/[.,;:!?)\]}»"']+$/, "");
    if (raw.length === 0) continue;
    const url = toSafeHttpsTargetOrNull(raw);
    if (url === null) continue;
    spans.push({ start, end: start + raw.length, url });
  }
  return spans;
}

/**
 * The first fetchable URL in `text`, for the link preview card — a port
 * of mobile's `firstPreviewUrl` (same trailing-punctuation trim, same
 * scheme rules; the URL regex is a pragmatic equivalent of Android's
 * `Patterns.WEB_URL`: scheme URLs, `www.` hosts, and bare domains).
 * `null` when there is no URL, the body exceeds the input cap, or the
 * first URL has an exotic scheme.
 */
export function firstPreviewUrl(text: string): string | null {
  const spans = findUrlSpans(text);
  return spans !== null && spans.length > 0 ? spans[0].url : null;
}

const URL_PATTERN =
  /\b(?:https?:\/\/|www\.)[^\s<>"']+|\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/gi;

/** Mobile's `toSafeHttpsTargetOrNull`: keep http(s), refuse exotic schemes, else add https. */
function toSafeHttpsTargetOrNull(raw: string): string | null {
  const lower = raw.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) return raw;
  // A suspect scheme: `xxx:yyy` before any `/`.
  const colonIdx = raw.indexOf(":");
  const slashIdx = raw.indexOf("/");
  if (colonIdx > 0 && (slashIdx < 0 || colonIdx < slashIdx)) return null;
  return `https://${raw}`;
}

/** The preview for `url`, or `null` when none can be built. Only http/https URLs are fetched.
 * `userAgent` overrides the fetch UA (Apple Maps serves its Open
 * Graph tags to a Safari UA — see `mapPreview.ts` — while the
 * default Chrome UA serves every other site its real page). */
export async function fetchLinkPreview(
  url: string,
  userAgent: string = USER_AGENT,
): Promise<LinkPreview | null> {
  const clean = url.trim();
  const scheme = clean.slice(0, clean.indexOf("://")).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return null;
  const cached = cache.get(clean);
  if (cached !== undefined) return cached;
  const inflight = pendingFetches.get(clean);
  if (inflight) return inflight;
  const promise = (async () => {
    let preview: LinkPreview | null = null;
    try {
      preview = await resolvePreview(clean, userAgent);
    } catch {
      preview = null;
    }
    if (cache.size >= MAX_CACHE_ENTRIES) {
      // Elide the eldest entry (Map keeps insertion order).
      const eldest = cache.keys().next().value;
      if (eldest !== undefined) cache.delete(eldest);
    }
    cache.set(clean, preview);
    return preview;
  })();
  pendingFetches.set(clean, promise);
  try {
    return await promise;
  } finally {
    pendingFetches.delete(clean);
  }
}

/**
 * The cached preview for `url`, if this process already fetched it: a
 * preview, `null` for a cached "no preview", or `undefined` when
 * uncached. Lets a card render its cached preview on first paint
 * instead of popping in after mount (the pop-in grows the thread and
 * shifts the view up — the scroll-anchoring polyfill covers it, but
 * no growth at all is better). Same key cleaning as `fetchLinkPreview`.
 */
export function getCachedLinkPreview(url: string): LinkPreview | null | undefined {
  return cache.get(url.trim());
}

/**
 * The cached blob URL for a preview image, or `undefined` when it
 * hasn't been warmed yet (sync for render — the card falls back to
 * the remote URL and warms the cache in the background).
 */
export function getCachedPreviewImageUrl(imageUrl: string): string | undefined {
  return imageCache.get(imageUrl.trim());
}

/**
 * Inserts a blob into the session cache (evicting the eldest entry
 * past the cap, with its blob URL revoked). A no-op when the URL is
 * already cached — the callers never re-derive a blob for a URL
 * they already hold, and revoking a blob a mounted `<img>` is
 * showing would break the image.
 */
function cachePreviewImageBlob(clean: string, blob: Blob): void {
  if (imageCache.has(clean)) return;
  if (imageCache.size >= MAX_IMAGE_CACHE_ENTRIES) {
    const eldest = imageCache.keys().next().value;
    if (eldest !== undefined) {
      URL.revokeObjectURL(imageCache.get(eldest) as string);
      imageCache.delete(eldest);
    }
  }
  imageCache.set(clean, URL.createObjectURL(blob));
}

/**
 * Loads a preview image from the DISK cache into the session blob
 * cache, returning whether it hit. Deduped across concurrent
 * callers (the card's resolve and the background warm share one
 * lookup). The blob carries no explicit MIME type — the original
 * content-type isn't stored, and the browser sniffs the image type
 * from the bytes. Fail-soft: any failure is a miss.
 */
async function loadPreviewImageFromDisk(clean: string): Promise<boolean> {
  const pending = diskPending.get(clean);
  if (pending !== undefined) return pending;
  const promise = (async () => {
    const bytes = await readPreviewImage(clean);
    if (bytes === null || bytes.length === 0) return false;
    // `readFile` returns a generic `Uint8Array<ArrayBufferLike>`,
    // which TS won't accept as a `BlobPart` (the `SharedArrayBuffer`
    // arm) — the bytes are a plain view at runtime, so the cast is
    // safe and avoids a copy.
    cachePreviewImageBlob(clean, new Blob([bytes as BlobPart]));
    return true;
  })();
  diskPending.set(clean, promise);
  try {
    return await promise;
  } finally {
    diskPending.delete(clean);
  }
}

/**
 * The image URL a card should render for `imageUrl`: the session
 * blob URL when warmed, else the disk blob URL when cached (a
 * local, fast lookup — this is what makes the first mount after a
 * restart instant), else the remote URL — in which case the warm
 * is kicked off so the next mount finds it cached. Non-http(s)
 * URLs are returned unchanged (the card only ever passes a
 * validated preview image URL). Never throws.
 */
export async function resolvePreviewImageUrl(imageUrl: string): Promise<string> {
  const clean = imageUrl.trim();
  const scheme = clean.slice(0, clean.indexOf("://")).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return imageUrl;
  const cached = imageCache.get(clean);
  if (cached !== undefined) return cached;
  try {
    if (await loadPreviewImageFromDisk(clean)) {
      return imageCache.get(clean) ?? clean;
    }
  } catch {
    // Fail-soft: fall through to the remote URL.
  }
  // Miss: the card shows the remote URL while this mount warms both
  // caches (disk + session) for the next one.
  warmPreviewImage(clean);
  return clean;
}

/**
 * Fetch a preview image into the blob cache (fire-and-forget): the
 * bytes come down once per session, and later mounts render them
 * instantly instead of re-fetching from the network. The disk cache
 * is checked first — a cached image never re-downloads — and a
 * network fetch is stored to disk for later launches. Fail-soft —
 * a refused image just never lands in the cache, and the card keeps
 * using the remote URL. The URL is validated the same way a
 * preview fetch is (http/https only, same timeouts, same UA);
 * non-image content is never cached, and an image over the disk
 * cache's per-image cap is cached nowhere (mobile's download
 * returns null for those).
 */
export function warmPreviewImage(imageUrl: string): void {
  const clean = imageUrl.trim();
  const scheme = clean.slice(0, clean.indexOf("://")).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return;
  if (imageCache.has(clean) || imagePending.has(clean)) return;
  imagePending.add(clean);
  void (async () => {
    // Same timeout shape as the page fetches: a connect timeout on
    // the request plus an abort timer for the whole read.
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
    try {
      // Disk first: a cached image never re-downloads.
      if (await loadPreviewImageFromDisk(clean)) return;
      const response = await tauriFetch(clean, {
        method: "GET",
        headers: { "User-Agent": USER_AGENT },
        redirect: "follow",
        connectTimeout: CONNECT_TIMEOUT_MS,
        signal: controller.signal,
      });
      if (response.status !== 200) return;
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("image/")) return;
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_PREVIEW_IMAGE_BYTES) {
        return;
      }
      const blob = new Blob([bytes], { type: contentType.split(";")[0] });
      cachePreviewImageBlob(clean, blob);
      // Persist for later launches (fail-soft inside the store).
      await storePreviewImage(clean, new Uint8Array(bytes));
    } catch {
      // Fail-soft: the remote URL stays the card's source.
    } finally {
      clearTimeout(timer);
      imagePending.delete(clean);
    }
  })();
}

/**
 * The preview image URLs to warm for `bodies` (round 60, item t):
 * the first URL of each body whose preview this process already
 * holds, resolved to its image URL via `resolveImageUrl` (ThreadView
 * passes the in-process metadata cache). Bodies with no URL, with
 * an uncached preview, or with a text-only preview yield nothing —
 * warming never starts a page fetch for a message the user has not
 * seen — and a repeated image URL is returned once. The resolver
 * is a parameter (rather than the cache read inline) so the
 * collection is unit-testable without seeding the process cache.
 */
export function collectWarmPreviewImageUrls(
  bodies: string[],
  resolveImageUrl: (pageUrl: string) => string | undefined,
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const body of bodies) {
    const pageUrl = firstPreviewUrl(body);
    if (pageUrl === null) continue;
    const imageUrl = resolveImageUrl(pageUrl);
    if (imageUrl === undefined || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    urls.push(imageUrl);
  }
  return urls;
}

/**
 * The preview for `url`, per platform (see the module doc): YouTube goes
 * to oEmbed first, X post URLs get their Open Graph tags reshaped to the
 * post, TikTok suppresses its generic shell, and everything else takes
 * the plain Open Graph fetch. `userAgent` is the fetch UA (see
 * `fetchLinkPreview`).
 */
async function resolvePreview(url: string, userAgent: string): Promise<LinkPreview | null> {
  const host = hostOf(url);
  if (isYouTubeHost(host)) {
    return (
      (await fetchOEmbed(url, YOUTUBE_OEMBED_URL, userAgent)) ??
      (await fetchOpenGraph(url, userAgent))
    );
  }
  if (isXHost(host) && url.includes("/status/")) {
    const preview = await fetchOpenGraph(url, userAgent);
    return preview ? shapeXPost(preview) : null;
  }
  if (isTikTokHost(host)) {
    const preview = await fetchOpenGraph(url, userAgent);
    return preview && preview.imageUrl ? preview : null;
  }
  return fetchOpenGraph(url, userAgent);
}

/** The page's Open Graph preview, or `null` when the page yields none. */
async function fetchOpenGraph(url: string, userAgent: string): Promise<LinkPreview | null> {
  const html = await fetchHtml(url, userAgent);
  return html === null ? null : parseOpenGraph(html, url);
}

/** The oEmbed preview for `pageUrl` (`title` + author + thumbnail), or `null`. */
async function fetchOEmbed(
  pageUrl: string,
  endpoint: string,
  userAgent: string,
): Promise<LinkPreview | null> {
  const json = await fetchOEmbedJson(pageUrl, endpoint, userAgent);
  return json === null ? null : parseOEmbed(json, pageUrl);
}

/**
 * The oEmbed endpoint's JSON body (capped at `MAX_OEMBED_CHARS` —
 * oEmbed answers are small), or `null` on any failure. Non-200 (a
 * channel or playlist URL, which has no video to embed) is a plain
 * miss, not an error: the caller falls back to Open Graph.
 */
async function fetchOEmbedJson(
  pageUrl: string,
  endpoint: string,
  userAgent: string,
): Promise<string | null> {
  const target = `${endpoint}?url=${encodeURIComponent(pageUrl)}&format=json`;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const response = await tauriFetch(target, {
      method: "GET",
      headers: { "User-Agent": userAgent, Accept: "application/json" },
      redirect: "follow",
      connectTimeout: CONNECT_TIMEOUT_MS,
      signal: controller.signal,
    });
    if (response.status !== 200) return null;
    return (await response.text()).slice(0, MAX_OEMBED_CHARS);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * The page's `<head>` as text, or `null` when the URL is not a fetchable
 * HTML page: a 200 HTML response whose final URL is still HTTP(S) (the
 * scheme is re-checked after redirects). Reading stops at `</head>`
 * (Open Graph tags live there) or at `MAX_HTML_CHARS` — a page body is
 * never needed.
 */
async function fetchHtml(pageUrl: string, userAgent: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const response = await tauriFetch(pageUrl, {
      method: "GET",
      headers: {
        "User-Agent": userAgent,
        Accept: "text/html,application/xhtml+xml",
      },
      redirect: "follow",
      connectTimeout: CONNECT_TIMEOUT_MS,
      signal: controller.signal,
    });
    if (response.status !== 200) return null;
    const finalScheme = response.url.slice(0, response.url.indexOf("://")).toLowerCase();
    if (finalScheme !== "http" && finalScheme !== "https") return null;
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) return null;
    const buffer = await response.arrayBuffer();
    const charset = charsetFrom(contentType) ?? "utf-8";
    let text: string;
    try {
      text = new TextDecoder(charset).decode(buffer);
    } catch {
      text = new TextDecoder("utf-8").decode(buffer);
    }
    const headEnd = text.toLowerCase().indexOf("</head>");
    const head = headEnd >= 0 ? text.slice(0, headEnd) : text;
    return head.slice(0, MAX_HTML_CHARS);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/** `text/html; charset=UTF-8` → `UTF-8`; absent → `null` (caller falls back). */
function charsetFrom(contentType: string): string | null {
  const after = contentType.split("charset=")[1];
  if (!after) return null;
  const name = after.split(";")[0].trim();
  return name.length > 0 ? name : null;
}

/** The URL's host, lowercased, or `null` when the URL does not parse. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isYouTubeHost(host: string | null): boolean {
  return (
    host === "youtube.com" ||
    (host?.endsWith(".youtube.com") ?? false) ||
    host === "youtu.be" ||
    (host?.endsWith(".youtu.be") ?? false) ||
    host === "youtube-nocookie.com" ||
    (host?.endsWith(".youtube-nocookie.com") ?? false)
  );
}

function isXHost(host: string | null): boolean {
  return (
    host === "x.com" ||
    (host?.endsWith(".x.com") ?? false) ||
    host === "twitter.com" ||
    (host?.endsWith(".twitter.com") ?? false)
  );
}

function isTikTokHost(host: string | null): boolean {
  return host === "tiktok.com" || (host?.endsWith(".tiktok.com") ?? false);
}

/** The URL host for the card's domain line (`www.` stripped), or `null` when unparseable. */
export function displayHost(url: string): string | null {
  const host = hostOf(url)?.replace(/^www\./, "");
  return host && host.length > 0 ? host : null;
}

/** `<meta …>` elements, in document order. */
const META_TAG_REGEX = /<meta\b[^>]*>/gi;
/** One `name="value"` (or `name='value'`, or bare `name=value`) attribute. */
const META_ATTR_REGEX = /([\w-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g;
/** `<title>` element content, across line breaks. */
const TITLE_REGEX = /<title[^>]*>(.*?)<\/title>/is;
/** Numeric character references: `&#123;` and `&#x1F;`. */
const NUMERIC_ENTITY_REGEX = /&#(x[0-9a-fA-F]+|[0-9]+);/g;

/**
 * The named HTML entities that show up in page titles, descriptions
 * and site names — the HTML 4 Latin-1 set plus the common
 * punctuation, symbols and Greek letters (`&middot;` `&mdash;`
 * `&ldquo;` `&eacute;` …). A plain map, no dependency.
 * `&amp;` `&lt;` `&gt;` `&quot;` `&apos;` are NOT here: they are
 * decoded by the literal replaces in `decodeHtmlEntities` (`&amp;`
 * last, so `&amp;middot;` decodes once to `&middot;`, not twice
 * to `·`). Values are `\u` escapes so the table survives any
 * encoding round-trip.
 */
const NAMED_ENTITIES: Record<string, string> = {
  // Latin-1 punctuation and symbols.
  nbsp: " ",
  iexcl: "¡",
  cent: "¢",
  pound: "£",
  curren: "¤",
  yen: "¥",
  brvbar: "¦",
  sect: "§",
  uml: "¨",
  copy: "©",
  ordf: "ª",
  laquo: "«",
  not: "¬",
  shy: "­",
  reg: "®",
  macr: "¯",
  deg: "°",
  plusmn: "±",
  sup2: "²",
  sup3: "³",
  acute: "´",
  micro: "µ",
  para: "¶",
  middot: "·",
  cedil: "¸",
  sup1: "¹",
  ordm: "º",
  raquo: "»",
  frac14: "¼",
  frac12: "½",
  frac34: "¾",
  iquest: "¿",
  // Latin-1 letters, upper then lower.
  Agrave: "À",
  Aacute: "Á",
  Acirc: "Â",
  Atilde: "Ã",
  Auml: "Ä",
  Aring: "Å",
  AElig: "Æ",
  Ccedil: "Ç",
  Egrave: "È",
  Eacute: "É",
  Ecirc: "Ê",
  Euml: "Ë",
  Igrave: "Ì",
  Iacute: "Í",
  Icirc: "Î",
  Iuml: "Ï",
  ETH: "Ð",
  Ntilde: "Ñ",
  Ograve: "Ò",
  Oacute: "Ó",
  Ocirc: "Ô",
  Otilde: "Õ",
  Ouml: "Ö",
  times: "×",
  Oslash: "Ø",
  Ugrave: "Ù",
  Uacute: "Ú",
  Ucirc: "Û",
  Uuml: "Ü",
  Yacute: "Ý",
  THORN: "Þ",
  szlig: "ß",
  agrave: "à",
  aacute: "á",
  acirc: "â",
  atilde: "ã",
  auml: "ä",
  aring: "å",
  aelig: "æ",
  ccedil: "ç",
  egrave: "è",
  eacute: "é",
  ecirc: "ê",
  euml: "ë",
  igrave: "ì",
  iacute: "í",
  icirc: "î",
  iuml: "ï",
  eth: "ð",
  ntilde: "ñ",
  ograve: "ò",
  oacute: "ó",
  ocirc: "ô",
  otilde: "õ",
  ouml: "ö",
  divide: "÷",
  oslash: "ø",
  ugrave: "ù",
  uacute: "ú",
  ucirc: "û",
  uuml: "ü",
  yacute: "ý",
  thorn: "þ",
  yuml: "ÿ",
  // General punctuation, quotes, dashes, spaces.
  fnof: "ƒ",
  circ: "ˆ",
  tilde: "˜",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  zwnj: "‌",
  zwj: "‍",
  lrm: "‎",
  rlm: "‏",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  dagger: "†",
  Dagger: "‡",
  bull: "•",
  hellip: "…",
  permil: "‰",
  prime: "′",
  Prime: "″",
  lsaquo: "‹",
  rsaquo: "›",
  oline: "‾",
  frasl: "⁄",
  euro: "€",
  trade: "™",
  alefsym: "ℵ",
  // Arrows.
  larr: "←",
  uarr: "↑",
  rarr: "→",
  darr: "↓",
  harr: "↔",
  crarr: "↵",
  // Mathematical symbols.
  forall: "∀",
  part: "∂",
  exist: "∃",
  empty: "∅",
  nabla: "∇",
  isin: "∈",
  notin: "∉",
  ni: "∋",
  prod: "∏",
  sum: "∑",
  minus: "−",
  lowast: "∗",
  radic: "√",
  prop: "∝",
  infin: "∞",
  ang: "∠",
  and: "∧",
  or: "∨",
  cap: "∩",
  cup: "∪",
  int: "∫",
  there4: "∴",
  sim: "∼",
  cong: "≅",
  asymp: "≈",
  ne: "≠",
  equiv: "≡",
  le: "≤",
  ge: "≥",
  sub: "⊂",
  sup: "⊃",
  nsub: "⊄",
  sube: "⊆",
  supe: "⊇",
  oplus: "⊕",
  otimes: "⊗",
  perp: "⊥",
  sdot: "⋅",
  lceil: "⌈",
  rceil: "⌉",
  lfloor: "⌊",
  rfloor: "⌋",
  lang: "⟨",
  rang: "⟩",
  // Shapes, cards, miscellaneous.
  loz: "◊",
  spades: "♠",
  clubs: "♣",
  hearts: "♥",
  diams: "♦",
  OElig: "Œ",
  oelig: "œ",
  Scaron: "Š",
  scaron: "š",
  Yuml: "Ÿ",
  // Greek letters, upper then lower.
  Alpha: "Α",
  Beta: "Β",
  Gamma: "Γ",
  Delta: "Δ",
  Epsilon: "Ε",
  Zeta: "Ζ",
  Eta: "Η",
  Theta: "Θ",
  Iota: "Ι",
  Kappa: "Κ",
  Lambda: "Λ",
  Mu: "Μ",
  Nu: "Ν",
  Xi: "Ξ",
  Omicron: "Ο",
  Pi: "Π",
  Rho: "Ρ",
  Sigma: "Σ",
  Tau: "Τ",
  Upsilon: "Υ",
  Phi: "Φ",
  Chi: "Χ",
  Psi: "Ψ",
  Omega: "Ω",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  omicron: "ο",
  pi: "π",
  rho: "ρ",
  sigmaf: "ς",
  sigma: "σ",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  thetasym: "ϑ",
  upsih: "ϒ",
  piv: "ϖ",
};

/**
 * The `property`/`name` → `content` pairs of every `<meta>` element, first
 * occurrence wins (a page that repeats `og:title` keeps its first one).
 * Attribute order does not matter: `content` before `property` parses the
 * same. Keys are lowercased; values keep their quotes stripped.
 */
function extractMetaProperties(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const tag of html.matchAll(META_TAG_REGEX)) {
    const attrs = new Map<string, string>();
    for (const attr of tag[0].matchAll(META_ATTR_REGEX)) {
      const name = attr[1].toLowerCase();
      const raw = attr[2];
      const value =
        raw.length >= 2 &&
        ((raw.startsWith('"') && raw.endsWith('"')) ||
          (raw.startsWith("'") && raw.endsWith("'")))
          ? raw.slice(1, -1)
          : raw;
      if (!attrs.has(name)) attrs.set(name, value);
    }
    const key = (attrs.get("property") ?? attrs.get("name"))?.toLowerCase();
    const content = attrs.get("content");
    if (key !== undefined && content !== undefined && !out.has(key)) {
      out.set(key, content);
    }
  }
  return out;
}

/**
 * Decodes the entities that appear in titles, descriptions and URLs:
 * `&lt;` `&gt;` `&quot;` `&apos;` `&#39;` `&#x27;`, the named
 * entities in `NAMED_ENTITIES` (`&middot;` `&mdash;` `&eacute;` …),
 * numeric references (`&#233;`, `&#xE9;` — full code points, emoji
 * included), and `&amp;` LAST, so `&amp;lt;` decodes once to `&lt;`
 * instead of twice to `<`. The named pass runs BEFORE the numeric
 * one for the same reason: `&#38;copy;` must decode once to the
 * literal `&copy;`, not twice to `©` (the numeric pass would create
 * the `&copy;` after the named pass already ran). A string without
 * `&` is returned untouched; unknown named entities stay as-is.
 */
function decodeHtmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  // `replaceAll` is ES2021 and this project targets ES2020, so the
  // global-regex form is used instead.
  let out = text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
  out = out.replace(
    /&([a-zA-Z][a-zA-Z0-9]+);/g,
    (whole: string, name: string) => NAMED_ENTITIES[name] ?? whole,
  );
  out = out.replace(NUMERIC_ENTITY_REGEX, (whole: string, raw: string) => {
    const code = raw.startsWith("x") ? parseInt(raw.slice(1), 16) : parseInt(raw, 10);
    if (
      Number.isNaN(code) ||
      code < 0 ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff)
    ) {
      return whole;
    }
    return String.fromCodePoint(code);
  });
  return out.replace(/&amp;/g, "&");
}

/**
 * Resolves `imageUrl` against `pageUrl` (relative and protocol-relative
 * `//host/path` URLs included) and refuses anything that does not come
 * back `http`/`https` — a `data:` image is never handed to the card.
 */
function resolveImageUrl(pageUrl: string, imageUrl: string): string | null {
  let resolved: string;
  try {
    resolved = new URL(imageUrl, pageUrl).toString();
  } catch {
    return null;
  }
  const scheme = resolved.slice(0, resolved.indexOf("://")).toLowerCase();
  return scheme === "http" || scheme === "https" ? resolved : null;
}

/** Trims, drops blanks, and caps at `MAX_TEXT_CHARS` — mobile's `take` on titles/descriptions. */
function cleanText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = decodeHtmlEntities(value).trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_TEXT_CHARS) : undefined;
}

/**
 * The preview for `pageUrl` from its HTML, or `null` when the page carries
 * nothing usable (no title, no description, no image). Title falls back
 * `og:title` → `twitter:title` → `<title>`; image `og:image` →
 * `og:image:url` → `twitter:image`; description `og:description` →
 * `twitter:description`. Exported for the unit tests (the fetch that
 * calls it has no IPC in node, so the parser is tested directly).
 */
export function parseOpenGraph(html: string, pageUrl: string): LinkPreview | null {
  const meta = extractMetaProperties(html);
  const title = cleanText(
    meta.get("og:title") ?? meta.get("twitter:title") ?? extractTitle(html),
  );
  const description = cleanText(
    meta.get("og:description") ?? meta.get("twitter:description"),
  );
  const imageRaw = meta.get("og:image") ?? meta.get("og:image:url") ?? meta.get("twitter:image");
  const imageTrimmed =
    imageRaw !== undefined ? decodeHtmlEntities(imageRaw).trim() : "";
  const imageUrl =
    imageTrimmed.length > 0 ? resolveImageUrl(pageUrl, imageTrimmed) : null;
  // The site name is decoded + trimmed like the rest, but not capped
  // (mobile caps only titles and descriptions).
  const siteRaw = meta.get("og:site_name");
  const siteName =
    siteRaw !== undefined && decodeHtmlEntities(siteRaw).trim().length > 0
      ? decodeHtmlEntities(siteRaw).trim()
      : undefined;
  if (title === undefined && description === undefined && imageUrl === null) return null;
  return { url: pageUrl, title, description, imageUrl: imageUrl ?? undefined, siteName };
}

/** The `<title>` element's text, or `undefined` when the page has none. */
function extractTitle(html: string): string | undefined {
  const found = TITLE_REGEX.exec(html)?.[1]?.trim();
  return found && found.length > 0 ? found : undefined;
}

/**
 * Reshapes an X post page's Open Graph preview to the post itself: the
 * page puts the author's name in `og:title` ("Name (@handle) on X") and
 * the post text in `og:description`, so the card would otherwise show
 * the profile header for every post. The post text becomes the title,
 * the author moves to the domain line, and the author's avatar
 * (`/profile_images/`) is dropped — a text-only post shows its text
 * with no image instead of the profile picture. A post with media keeps
 * its first image (`og:image` is the attached media).
 */
function shapeXPost(preview: LinkPreview): LinkPreview {
  const postText = preview.description;
  const author =
    preview.title !== undefined &&
    preview.title.endsWith(" on X") &&
    preview.title.slice(0, -" on X".length).length > 0
      ? preview.title.slice(0, -" on X".length)
      : undefined;
  const image =
    preview.imageUrl !== undefined && preview.imageUrl.includes("/profile_images/")
      ? undefined
      : preview.imageUrl;
  return {
    ...preview,
    title: postText ?? preview.title,
    description: undefined,
    imageUrl: image,
    siteName: author ?? preview.siteName,
  };
}

/**
 * The preview for `pageUrl` from an oEmbed JSON body (YouTube): `title`
 * is the video title, `author_name` the channel (shown on the card's
 * domain line), `thumbnail_url` the thumbnail. `null` when the body
 * carries neither a title nor a thumbnail.
 */
function parseOEmbed(json: string, pageUrl: string): LinkPreview | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const title = cleanText(typeof record.title === "string" ? record.title : undefined);
  const author = cleanText(
    typeof record.author_name === "string" ? record.author_name : undefined,
  );
  const thumbnailRaw =
    typeof record.thumbnail_url === "string" ? record.thumbnail_url.trim() : "";
  const thumbnail =
    thumbnailRaw.length > 0 ? resolveImageUrl(pageUrl, thumbnailRaw) : null;
  if (title === undefined && thumbnail === null) return null;
  return {
    url: pageUrl,
    title,
    imageUrl: thumbnail ?? undefined,
    siteName: author,
  };
}
