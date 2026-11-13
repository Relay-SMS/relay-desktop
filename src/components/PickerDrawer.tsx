import { useMemo, useState } from "react";
import { CloseDrawerIcon, EmojiIcon, GifIcon, StickerIcon } from "./icons";

/**
 * Emoji / GIF / sticker drawer: a bottom panel below the message list,
 * like the mobile picker's drawer. The emoji tab is a working grid
 * (native emoji rendering; tapping one inserts it into the draft).
 *
 * GIF and sticker tabs are stubs for now: GIF search needs the desktop
 * GIF key (no key exists for the desktop repo yet — the mobile key is
 * baked into the Android CI builds only), and stickers arrive with phone
 * sync. Both tabs are present in the UI so the layout is final, with an
 * honest note instead of results.
 */
type PickerTab = "emoji" | "gif" | "sticker";

const EMOJIS = [
  "😀", "😁", "😂", "🤣", "😊", "😍", "😘", "🥰",
  "😎", "🤔", "😅", "😭", "😡", "😴", "🤯", "🥳",
  "👍", "👎", "👏", "🙏", "💪", "👋", "✌️", "🤞",
  "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍",
  "🔥", "🎉", "🎂", "🍕", "☕", "🍺", "⚽", "🎵",
  "🚗", "✈️", "🏠", "🌞", "🌙", "⭐", "💡", "🎁",
  "🐶", "🐱", "🦊", "🐼", "🦁", "🐸", "🦄", "🐝",
  "🌸", "🌹", "🍀", "🌊", "⛄", "🎄", "🎃", "💀",
];

interface PickerDrawerProps {
  onInsertEmoji: (emoji: string) => void;
  onClose: () => void;
}

export function PickerDrawer({ onInsertEmoji, onClose }: PickerDrawerProps) {
  const [tab, setTab] = useState<PickerTab>("emoji");
  const [query, setQuery] = useState("");

  const filteredEmojis = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return EMOJIS;
    // No emoji names are stored — match the query against the emoji itself.
    return EMOJIS.filter((e) => e.includes(q));
  }, [query]);

  return (
    <div className="picker-drawer" aria-label="Emoji, GIF and sticker picker">
      <div className="picker-tabs" role="tablist" aria-label="Picker tabs">
        <PickerTabButton
          active={tab === "emoji"}
          onClick={() => setTab("emoji")}
          label="Emoji"
          icon={<EmojiIcon size={24} />}
        />
        <PickerTabButton
          active={tab === "gif"}
          onClick={() => setTab("gif")}
          label="GIFs"
          icon={<GifIcon size={24} />}
        />
        <PickerTabButton
          active={tab === "sticker"}
          onClick={() => setTab("sticker")}
          label="Stickers"
          icon={<StickerIcon size={24} />}
        />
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
            {filteredEmojis.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className="emoji-button"
                onClick={() => onInsertEmoji(emoji)}
                aria-label={`Insert ${emoji}`}
              >
                {emoji}
              </button>
            ))}
            {filteredEmojis.length === 0 && (
              <p className="picker-stub-text">No emoji match that search.</p>
            )}
          </div>
        </>
      )}

      {tab === "gif" && (
        <div className="picker-stub">
          <GifIcon size={40} className="picker-stub-icon" />
          <p className="picker-stub-title">GIF search is coming</p>
          <p className="picker-stub-text">
            GIF search needs the desktop GIF key, which is not set up yet. Once
            it is, search and trending GIFs will live here.
          </p>
        </div>
      )}

      {tab === "sticker" && (
        <div className="picker-stub">
          <StickerIcon size={40} className="picker-stub-icon" />
          <p className="picker-stub-title">Stickers are coming</p>
          <p className="picker-stub-text">
            Stickers arrive with phone sync — your sticker packs will show up
            here once the phone is linked.
          </p>
        </div>
      )}
    </div>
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
