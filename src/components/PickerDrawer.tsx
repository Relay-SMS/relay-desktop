import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  EMOJI_GRID_EMOJIS,
  EMOJI_SECTIONS,
  emojiMatchesQuery,
} from "../lib/emojiData";
import { STICKER_EMOJIS, stickerSvgUrl } from "../lib/twemoji";
import { fetchTrending, hasKlipyKey, searchGifs, type KlipyGif } from "../lib/klipy";
import { loadJson, saveJson } from "../lib/prefs";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  CloseDrawerIcon,
  EmojiIcon,
  GifIcon,
  StickerIcon,
} from "./icons";

/**
 * Emoji / GIF / sticker drawer: a bottom panel below the message list,
 * like the mobile picker's drawer. The emoji tab is the full mobile grid
 * (487 emojis in titled sections, native emoji rendering; tapping one
 * inserts it into the draft). Search matches English keywords, like
 * mobile — typing "cry" finds 😭 and 😢.
 *
 * GIF search is Klipy (the only GIF provider), direct client-side calls
 * only — no caching, no proxying, per Klipy's rules. The "Search KLIPY"
 * placeholder is REQUIRED by Klipy's attribution rule. Without a key
 * baked in (local builds), the tab keeps its honest stub note instead of
 * calling the network.
 *
 * Stickers are mobile's expressive subset (STICKER_EMOJIS, 38 Twemoji
 * graphics from `public/twemoji/`); tapping one stages it like a GIF.
 */
export type PickerTab = "emoji" | "gif" | "sticker";

interface PickerDrawerProps {
  /** The active tab, owned by the parent — it also drives the composer button's icon. */
  tab: PickerTab;
  onTabChange: (tab: PickerTab) => void;
  onInsertEmoji: (emoji: string) => void;
  onSelectGif: (gif: KlipyGif) => void;
  onSelectSticker: (emoji: string) => void;
  onClose: () => void;
  /**
   * Round 36: emoji only — the GIF and sticker tabs hide (the note
   * composer is text-only this round, and a GIF/sticker stages an
   * attachment it cannot send). The parent forces `tab` to "emoji"
   * with this set.
   */
  emojiOnly?: boolean;
}

export function PickerDrawer({ tab, onTabChange, onInsertEmoji, onSelectGif, onSelectSticker, onClose, emojiOnly = false }: PickerDrawerProps) {
  const [query, setQuery] = useState("");
  // Expanded = half the window instead of 300px, for a bigger view of
  // the grid. Persisted: once expanded it stays expanded.
  const [expanded, setExpanded] = useState<boolean>(() =>
    loadJson<boolean>("relay.pickerExpanded", false) === true,
  );
  useEffect(() => {
    saveJson("relay.pickerExpanded", expanded);
  }, [expanded]);

  // Like mobile: a blank query shows the sectioned grid; a non-blank one
  // collapses it into a flat list of keyword matches.
  const trimmedQuery = query.trim();
  const searchResults = useMemo(() => {
    if (!trimmedQuery) return null;
    return EMOJI_GRID_EMOJIS.filter((e) => emojiMatchesQuery(e, trimmedQuery));
  }, [trimmedQuery]);

  const renderEmojiButton = (emoji: string, key: string) => (
    <button
      key={key}
      type="button"
      className="emoji-button"
      onClick={() => onInsertEmoji(emoji)}
      aria-label={`Insert ${emoji}`}
    >
      {emoji}
    </button>
  );

  return (
    <div
      className={`picker-drawer${expanded ? " expanded" : ""}`}
      aria-label={emojiOnly ? "Emoji picker" : "Emoji, GIF and sticker picker"}
    >
      {/* Expand handle, centred at the top of the drawer: half the window
          up, or back down to 300px. The drawer grows smoothly (300ms,
          like the panels). */}
      <button
        type="button"
        className="picker-expand-handle"
        onClick={() => setExpanded((v) => !v)}
        aria-label={expanded ? "Collapse picker" : "Expand picker"}
        title={expanded ? "Collapse picker" : "Expand picker"}
        aria-expanded={expanded}
      >
        {expanded ? <ChevronDownIcon size={20} /> : <ChevronUpIcon size={20} />}
      </button>
      <div className="picker-tabs" role="tablist" aria-label="Picker tabs">
        <PickerTabButton
          active={tab === "emoji"}
          onClick={() => onTabChange("emoji")}
          label="Emoji"
          icon={<EmojiIcon size={24} />}
        />
        {!emojiOnly && (
          <>
            <PickerTabButton
              active={tab === "gif"}
              onClick={() => onTabChange("gif")}
              label="GIFs"
              icon={<GifIcon size={24} />}
            />
            <PickerTabButton
              active={tab === "sticker"}
              onClick={() => onTabChange("sticker")}
              label="Stickers"
              icon={<StickerIcon size={24} />}
            />
          </>
        )}
        <span className="picker-tabs-spacer" />
        <button
          type="button"
          className="icon-button"
          onClick={onClose}
          aria-label="Close picker"
          title="Close picker"
        >
          <CloseDrawerIcon size={26} />
        </button>
      </div>

      {tab === "emoji" && (
        <>
          <div className="picker-search-wrap">
            <input
              className="picker-search"
              type="search"
              placeholder="Search emoji"
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
              aria-label="Search emoji"
            />
          </div>
          <div className="emoji-grid">
            {searchResults === null
              ? EMOJI_SECTIONS.map((section) => (
                  <Fragment key={section.title}>
                    <h3 className="emoji-section-header">{section.title}</h3>
                    {section.emojis.map((emoji) =>
                      renderEmojiButton(emoji, `${section.title}-${emoji}`),
                    )}
                  </Fragment>
                ))
              : searchResults.length === 0
                ? (
                  <p className="picker-stub-text">No emoji match that search.</p>
                )
                : (
                  searchResults.map((emoji) => renderEmojiButton(emoji, emoji))
                )}
          </div>
        </>
      )}

      {tab === "gif" && <GifTab onSelectGif={onSelectGif} />}

      {tab === "sticker" && <StickerTab onSelectSticker={onSelectSticker} />}
    </div>
  );
}

/**
 * Sticker tab (mobile's StickerGrid, round 13): the expressive subset
 * (STICKER_EMOJIS) rendered sticker-sized from the bundled Twemoji SVGs.
 * Live search filters by keyword, same as the emoji tab.
 */
function StickerTab({
  onSelectSticker,
}: {
  onSelectSticker: (emoji: string) => void;
}) {
  const [query, setQuery] = useState("");

  const stickers = useMemo(() => {
    const q = query.trim();
    if (!q) return STICKER_EMOJIS;
    return STICKER_EMOJIS.filter((e) => emojiMatchesQuery(e, q));
  }, [query]);

  return (
    <>
      <div className="picker-search-wrap">
        <input
          className="picker-search"
          type="search"
          placeholder="Search stickers"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          aria-label="Search stickers"
        />
      </div>
      {stickers.length === 0 ? (
        <div className="picker-stub">
          <p className="picker-stub-text">No stickers match that search.</p>
        </div>
      ) : (
        <div className="sticker-grid">
          {stickers.map((emoji) => (
            <button
              key={emoji}
              type="button"
              className="sticker-button"
              onClick={() => onSelectSticker(emoji)}
              aria-label={`Send sticker ${emoji}`}
              title={emoji}
            >
              <img src={stickerSvgUrl(emoji)} alt={emoji} loading="lazy" />
            </button>
          ))}
        </div>
      )}
    </>
  );
}

type GifState =
  | { status: "loading" }
  | { status: "ready"; gifs: KlipyGif[] }
  | { status: "error" };

/** Live search (500ms after typing stops, 2+ chars), else trending. */
const SEARCH_DEBOUNCE_MS = 500;
const MIN_SEARCH_CHARS = 2;

function GifTab({ onSelectGif }: { onSelectGif: (gif: KlipyGif) => void }) {
  const [query, setQuery] = useState("");
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<GifState>({ status: "loading" });
  const requestId = useRef(0);
  const firstRun = useRef(true);
  // Responsive masonry: the column count follows the drawer's width
  // (~150px per column, 2–5 columns), so tiles stay a sensible size on
  // a wide screen and the grid narrows as the window shrinks. A
  // ResizeObserver tracks the masonry itself — the drawer width changes
  // when the detail pane or sidebar opens, not just on window resize.
  const masonryRef = useRef<HTMLDivElement | null>(null);
  const [columnCount, setColumnCount] = useState(2);

  // No key (local builds) → the honest stub, no network attempt.
  const keyed = hasKlipyKey();

  useEffect(() => {
    if (!keyed) return;
    const q = query.trim();
    // Trending loads immediately on first open; searches debounce so
    // typing costs one call per pause, not one per keystroke.
    const delay = firstRun.current ? 0 : SEARCH_DEBOUNCE_MS;
    firstRun.current = false;
    const timer = window.setTimeout(() => {
      const id = ++requestId.current;
      setState({ status: "loading" });
      const run =
        q.length >= MIN_SEARCH_CHARS ? searchGifs(q) : fetchTrending();
      run.then(
        (gifs) => {
          if (requestId.current === id) setState({ status: "ready", gifs });
        },
        () => {
          if (requestId.current === id) setState({ status: "error" });
        },
      );
    }, delay);
    return () => window.clearTimeout(timer);
  }, [query, keyed, retry]);

  // Re-measure when the grid (re)appears: the masonry only exists while
  // the tab is in the ready state with GIFs to show.
  useEffect(() => {
    const el = masonryRef.current;
    if (!el) return;
    const update = (width: number) =>
      setColumnCount(Math.max(2, Math.min(5, Math.round(width / 150))));
    update(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      update(entries[0].contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [state.status]);

  if (!keyed) {
    return (
      <div className="picker-stub">
        <GifIcon size={40} className="picker-stub-icon" />
        <p className="picker-stub-title">GIF search is coming</p>
        <p className="picker-stub-text">
          GIF search needs the desktop GIF key, which is not set up yet. Once
          it is, search and trending GIFs will live here.
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="picker-search-wrap">
        <input
          className="picker-search"
          type="search"
          placeholder="Search KLIPY"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          aria-label="Search KLIPY"
        />
      </div>

      {state.status === "loading" && (
        <div className="picker-stub">
          <p className="picker-stub-text">Loading GIFs…</p>
        </div>
      )}

      {state.status === "error" && (
        <div className="picker-stub">
          <GifIcon size={40} className="picker-stub-icon" />
          <p className="picker-stub-title">GIFs are unavailable</p>
          <p className="picker-stub-text">
            Klipy could not be reached. Check your connection and try again.
          </p>
          <button
            type="button"
            className="picker-retry"
            onClick={() => setRetry((r) => r + 1)}
          >
            Retry
          </button>
        </div>
      )}

      {state.status === "ready" && (
        <>
          {state.gifs.length === 0 ? (
            <div className="picker-stub">
              <p className="picker-stub-text">
                {query.trim().length >= MIN_SEARCH_CHARS
                  ? "No GIFs match that search."
                  : "No trending GIFs right now."}
              </p>
            </div>
          ) : (
            <div className="gif-masonry" ref={masonryRef}>
              {/* Explicit columns, not CSS multicol: a multicol container
                  inside the fixed-height drawer spills its columns sideways
                  (horizontal scrollbar) and squashes the tiles in WebKit.
                  Items deal round-robin down the stacks; each tile keeps
                  its GIF's own aspect ratio. The stack count follows the
                  drawer's width (see the ResizeObserver above). */}
              {Array.from({ length: columnCount }, (_, col) => (
                <div key={col} className="gif-column">
                  {state.gifs
                    .filter((_, i) => i % columnCount === col)
                    .map((gif) => (
                      <button
                        key={gif.id}
                        type="button"
                        className="gif-item"
                        onClick={() => onSelectGif(gif)}
                        aria-label={gif.title || "GIF"}
                        title={gif.title || "GIF"}
                      >
                        <img
                          src={gif.thumbnailUrl}
                          alt={gif.title || "GIF"}
                          loading="lazy"
                          style={{
                            aspectRatio:
                              gif.width > 0 && gif.height > 0
                                ? `${gif.width} / ${gif.height}`
                                : "1 / 1",
                          }}
                        />
                      </button>
                    ))}
                </div>
              ))}
            </div>
          )}
          <p className="gif-attribution">Powered by KLIPY</p>
        </>
      )}
    </>
  );
}

function PickerTabButton({
  active,
  onClick,
  label,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  icon: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      className={`picker-tab${active ? " active" : ""}`}
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      {icon}
    </button>
  );
}
