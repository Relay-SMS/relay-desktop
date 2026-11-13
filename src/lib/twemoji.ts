/**
 * Twemoji helpers — a TypeScript port of the mobile app's TwemojiAssets.kt
 * (ui/components/TwemojiAssets.kt). The emoji sent in a text is just
 * Unicode; the sticker art is the same Twemoji graphics rendered larger.
 *
 * Sticker SVGs live in `public/twemoji/` (the sticker subset only, 38
 * files copied from the mobile repo's bundled assets — text files, so the
 * snapshot push carries them). They render as <img>, vector-crisp at any
 * size, like mobile's Coil SVG rendering (round 16: the 72x72 PNGs were
 * too grainy at the 240px thread size, so mobile renders the SVG at
 * 512px; on desktop the vector itself is the render — no raster step).
 *
 * Twemoji graphics: jdecked/twemoji fork (Unicode 17), Copyright Twitter,
 * Inc. and contributors, CC-BY 4.0 — see THIRD_PARTY_NOTICES.md.
 */

/** Zero-width joiner, U+200D — the glue in ZWJ sequences. */
const EMOJI_ZERO_WIDTH_JOINER = 0x200d;
/** Variation selector 16, U+FE0F — requests the emoji presentation. */
const EMOJI_VARIATION_SELECTOR = 0xfe0f;
/** Combining enclosing keycap, U+20E3. */
const EMOJI_KEYCAP_MARK = 0x20e3;
/** Skin-tone modifiers, U+1F3FB–U+1F3FF. */
const EMOJI_SKIN_TONE_MIN = 0x1f3fb;
const EMOJI_SKIN_TONE_MAX = 0x1f3ff;
/** Regional indicators, U+1F1E6–U+1F1FF (flag pairs). */
const EMOJI_REGIONAL_MIN = 0x1f1e6;
const EMOJI_REGIONAL_MAX = 0x1f1ff;

/** A digit, # or * — only an emoji with its keycap mark after it. */
function isKeycapBase(codePoint: number): boolean {
  return (
    (codePoint >= 0x30 && codePoint <= 0x39) ||
    codePoint === 0x23 ||
    codePoint === 0x2a
  );
}

/** Code points that can START an emoji (Unicode emoji-data ranges, pragmatic subset). */
function isEmojiBase(codePoint: number): boolean {
  switch (codePoint) {
    case 0x00a9:
    case 0x00ae:
    case 0x203c:
    case 0x2049:
    case 0x2122:
    case 0x2139:
    case 0x2328:
    case 0x2388:
    case 0x23cf:
    case 0x24c2:
    case 0x25b6:
    case 0x25c0:
    case 0x2b50:
    case 0x2b55:
    case 0x3030:
    case 0x303d:
    case 0x3297:
    case 0x3299:
      return true;
    default:
      return (
        (codePoint >= 0x2194 && codePoint <= 0x21aa) ||
        (codePoint >= 0x231a && codePoint <= 0x231b) ||
        (codePoint >= 0x23e9 && codePoint <= 0x23f3) ||
        (codePoint >= 0x23f8 && codePoint <= 0x23fa) ||
        (codePoint >= 0x25aa && codePoint <= 0x25ab) ||
        (codePoint >= 0x25fb && codePoint <= 0x25fe) ||
        (codePoint >= 0x2600 && codePoint <= 0x27bf) ||
        (codePoint >= 0x2934 && codePoint <= 0x2935) ||
        (codePoint >= 0x2b05 && codePoint <= 0x2b07) ||
        (codePoint >= 0x2b1b && codePoint <= 0x2b1c) ||
        (codePoint >= 0x1f000 && codePoint <= 0x1faff)
      );
  }
}

/**
 * Round 17 — true when the text is only emoji, up to `maxEmojis` of them
 * (default 3): a message that gets the big-emoji treatment in its bubble
 * (no background, enlarged glyph). A hand-rolled code-point scan, not a
 * grapheme splitter: the usual splitters disagree on ZWJ sequences and
 * skin tones, so the detector is written out in full. Counts grapheme
 * clusters: a ZWJ chain, a skin tone, VS16, a flag pair and a keycap each
 * count as ONE emoji. Any other character — letter, digit without its
 * keycap mark, space inside the text, punctuation — makes it not
 * emoji-only.
 */
export function isEmojiOnlyMessage(text: string, maxEmojis = 3): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  let count = 0;
  let index = 0;
  let valid = true;
  let expectSecondRegional = false;
  let justSawJoiner = false;
  while (valid && index < trimmed.length) {
    const codePoint = trimmed.codePointAt(index) ?? -1;
    const charCount = codePoint > 0xffff ? 2 : 1;
    if (codePoint === EMOJI_ZERO_WIDTH_JOINER) {
      justSawJoiner = true;
    } else if (
      codePoint === EMOJI_VARIATION_SELECTOR ||
      (codePoint >= EMOJI_SKIN_TONE_MIN && codePoint <= EMOJI_SKIN_TONE_MAX) ||
      codePoint === EMOJI_KEYCAP_MARK
    ) {
      // Continuation of the current emoji: no count.
    } else if (
      codePoint >= EMOJI_REGIONAL_MIN &&
      codePoint <= EMOJI_REGIONAL_MAX
    ) {
      // Flags are RI pairs; a pair counts as one emoji.
      if (expectSecondRegional) {
        expectSecondRegional = false;
      } else if (justSawJoiner) {
        valid = false;
      } else {
        count++;
        expectSecondRegional = true;
      }
      justSawJoiner = false;
    } else if (isKeycapBase(codePoint)) {
      // A digit, # or * only counts with its keycap mark after it —
      // with an optional VS16 in between ("1" + VS16 + U+20E3 is the
      // usual form; VS16 is BMP, so one char).
      const afterBase = index + charCount;
      const next =
        afterBase < trimmed.length ? (trimmed.codePointAt(afterBase) ?? -1) : -1;
      const vs16Keycap =
        next === EMOJI_VARIATION_SELECTOR &&
        afterBase + 1 < trimmed.length &&
        (trimmed.codePointAt(afterBase + 1) ?? -1) === EMOJI_KEYCAP_MARK;
      const marked = next === EMOJI_KEYCAP_MARK || vs16Keycap;
      if (marked && !justSawJoiner && !expectSecondRegional) {
        count++;
      } else {
        valid = false;
      }
      justSawJoiner = false;
    } else if (isEmojiBase(codePoint)) {
      if (expectSecondRegional) {
        valid = false;
      } else if (!justSawJoiner) {
        count++;
      }
      justSawJoiner = false;
    } else {
      valid = false;
    }
    if (count > maxEmojis) valid = false;
    index += charCount;
  }
  return valid && !expectSecondRegional && count >= 1 && count <= maxEmojis;
}

/**
 * The Twemoji asset file name for an emoji: its code points in lowercase
 * hex joined with `-`. U+FE0F is stripped ONLY for a single-codepoint
 * emoji — the red heart is `2764`, not `2764-fe0f` — but KEPT in
 * multi-codepoint sequences (see mobile's `twemojiFileName`, round 14).
 */
export function twemojiFileName(unicode: string): string {
  const codePoints: number[] = [];
  let index = 0;
  while (index < unicode.length) {
    const codePoint = unicode.codePointAt(index) ?? 0;
    codePoints.push(codePoint);
    index += codePoint > 0xffff ? 2 : 1;
  }
  const single =
    codePoints.filter((cp) => cp !== EMOJI_VARIATION_SELECTOR).length === 1;
  return codePoints
    .filter((cp) => !single || cp !== EMOJI_VARIATION_SELECTOR)
    .map((cp) => cp.toString(16))
    .join("-");
}

/**
 * The sticker tab's expressive subset, in mobile's order
 * (STICKER_EMOJIS, round 13). Every one has a bundled SVG in
 * `public/twemoji/`.
 */
export const STICKER_EMOJIS: string[] = [
  "😂",
  "🤣",
  "😊",
  "😍",
  "😘",
  "😭",
  "😅",
  "😁",
  "😉",
  "😋",
  "😎",
  "🥰",
  "😜",
  "🤔",
  "😢",
  "😡",
  "🤗",
  "😇",
  "😏",
  "🙃",
  "🤯",
  "🥳",
  "😴",
  "🫠",
  "🥹",
  "🙈",
  "🙉",
  "🙊",
  "❤️",
  "💔",
  "💕",
  "🔥",
  "💯",
  "👍",
  "👏",
  "🙌",
  "💪",
  "🎉",
];

/** The bundled SVG URL for a sticker emoji. */
export function stickerSvgUrl(emoji: string): string {
  return `/twemoji/${twemojiFileName(emoji)}.svg`;
}
