/**
 * Video MIME sniffing + blob URLs, shared by the thumbnail probe
 * (`videoThumbnails.ts`) and the lightbox player (`MediaLightbox.tsx`).
 * Pure (no imports), so the node tests can cover the sniff table.
 */

/**
 * The MIME type for a video blob, from the CONTENT — not the file
 * extension and not always the sync metadata. An MP4 whose bytes
 * carry an `ftyp` box with an MP4 brand plays as `video/mp4` even
 * when the phone filed it as `video/3gpp` (or the cache file ends
 * in `.3gp`); the brand is what the demuxer actually needs. WebM
 * sniffs from the EBML header. Anything unrecognized falls back to
 * the sync MIME type, which is right for the common cases.
 */
export function sniffVideoMimeType(
  bytes: Uint8Array,
  fallbackMimeType: string,
): string {
  // MP4 / 3GP: a 4-byte size, "ftyp", then the 4-byte major brand.
  if (bytes.length >= 12) {
    const box =
      bytes[4] === 0x66 && // f
      bytes[5] === 0x74 && // t
      bytes[6] === 0x79 && // y
      bytes[7] === 0x70; // p
    if (box) {
      const brand = String.fromCharCode(
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
      );
      if (
        brand.startsWith("mp4") ||
        brand === "isom" ||
        brand === "iso2" ||
        brand === "iso3" ||
        brand === "avc1" ||
        brand === "dash" ||
        brand === "M4V " ||
        brand === "M4VH" ||
        brand === "M4VP"
      ) {
        return "video/mp4";
      }
      if (brand.startsWith("3gp") || brand.startsWith("3g2")) {
        return "video/3gpp";
      }
    }
  }
  // WebM / Matroska: the EBML header.
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return "video/webm";
  }
  return fallbackMimeType;
}

/** A blob URL for cached video bytes, typed by content (see above). */
export function videoBlobUrl(bytes: Uint8Array, mimeType: string): string {
  const blob = new Blob([bytes as BlobPart], {
    type: sniffVideoMimeType(bytes, mimeType),
  });
  return URL.createObjectURL(blob);
}

/** The MIME type with any `; codecs=…` parameters stripped, lowercased. */
function baseMimeType(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

/**
 * True for the 3GP family (`video/3gpp`, `video/3gpp2`) — the
 * container whose probe freezes the Videos tab (see
 * `videoThumbnails.ts`): never capture a frame from it, by content
 * sniff or by sync metadata alike.
 */
export function is3gpMimeType(mimeType: string): boolean {
  const base = baseMimeType(mimeType);
  return base === "video/3gpp" || base === "video/3gpp2";
}

/**
 * True when a video MAY have a thumbnail captured from it by the
 * NATIVE probe (`<video>` + canvas — see `videoThumbnails.ts`):
 * MP4 and WebM only. 3GP is out by decision (its probe freezes
 * the app — those tiles get their frame from the ffmpeg sidecar
 * instead), and anything else is out by caution (an unknown
 * container is an unknown probe risk in the webview's media
 * stack — the sidecar covers those too). The lightbox still
 * PLAYS every type — this gate is capture-route-only.
 */
export function isThumbnailableVideoMime(mimeType: string): boolean {
  const base = baseMimeType(mimeType);
  return base === "video/mp4" || base === "video/webm";
}
