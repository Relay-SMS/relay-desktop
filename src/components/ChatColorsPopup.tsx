import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT,
  parseAccentColor,
} from "../lib/accent";
import { getChatColor, setChatColor } from "../lib/chatColors";
import { useDialogExit } from "../lib/dialogExit";
import { CheckmarkIcon } from "./icons";
import "./ChatColors.css";

interface ChatColorsPopupProps {
  /** The conversation the override applies to. */
  conversationId: string;
  /** The app accent (null = default Relay blue) — what "Default"
   * resolves to, and the swatch the Default row shows. */
  appAccent: string | null;
  /** Viewport position where the popup was invoked (client
   * coordinates) — the Chat colors row's bottom-left corner. */
  x: number;
  y: number;
  /** Fired after every pick, so App re-reads the store and the
   * thread re-colors live. */
  onSelect: () => void;
  /**
   * Round 62 — fired after every pick with the picked color
   * (null = Default, i.e. clear), so the caller can write it
   * through to the phone. The local store is already updated by
   * the time this fires.
   */
  onPick?: (conversationId: string, color: string | null) => void;
  onClose: () => void;
}

/**
 * Per-chat accent picker, anchored to the detail pane's Chat colors
 * row. Mirrors the Settings accent picker (same 7 presets, same
 * custom color input, same swatch classes) plus a Default row that
 * clears the override. Picks apply immediately and the popup stays
 * open, so the thread re-colors live behind it; it closes on an
 * outside pointer-down, Escape, or a scroll/resize, like the
 * context menu.
 *
 * Portaled to #overlay-root (a direct child of .app): the detail
 * pane lives inside `.detail-wrap` (overflow hidden for the slide),
 * and a popup rendered inside it would clip — the portal takes it
 * out of the pane entirely. It must NOT go to document.body: the
 * theme colors are custom properties scoped to .app[data-theme], so
 * a body-level portal loses its background completely. The body
 * fallback only guards a render without App (never in the real
 * app); createPortal would throw on a null container.
 */
export function ChatColorsPopup({
  conversationId,
  appAccent,
  x,
  y,
  onSelect,
  onPick,
  onClose,
}: ChatColorsPopupProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const { closing, requestClose } = useDialogExit(onClose);
  // The override as stored (null = none). This popup is the only
  // writer, so local state + the store stay in sync; every pick
  // reads back from the store to be sure.
  const [color, setColor] = useState<string | null>(() =>
    getChatColor(conversationId),
  );

  // What "no override" looks like: the app accent, or default blue
  // when the app accent is unset (or unparseable).
  const effectiveDefault = parseAccentColor(appAccent) ?? DEFAULT_ACCENT;

  // Clamp inside the window so the popup never runs off an edge.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    setPos({
      left: Math.max(
        margin,
        Math.min(x, window.innerWidth - rect.width - margin),
      ),
      top: Math.max(
        margin,
        Math.min(y, window.innerHeight - rect.height - margin),
      ),
    });
  }, [x, y]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        requestClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestClose();
    };
    const onScroll = () => requestClose();
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScroll);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [requestClose]);

  const choose = (next: string | null) => {
    const parsed = next === null ? null : parseAccentColor(next);
    // Picking the app accent itself is the same as Default — clear
    // the override instead of storing a redundant copy. Mirrors the
    // Settings picker, where the default-blue preset clears.
    const value =
      parsed !== null && parsed === effectiveDefault ? null : parsed;
    setChatColor(conversationId, value);
    setColor(getChatColor(conversationId));
    onSelect();
    // Round 62 — the local store is updated; now write the pick
    // through to the phone (a no-op when the caller has no sync).
    onPick?.(conversationId, value);
  };

  return createPortal(
    <div
      ref={ref}
      className={`chat-colors-popup${closing ? " closing" : ""}`}
      role="dialog"
      aria-label="Chat colors"
      style={{ left: pos.left, top: pos.top }}
    >
      <p className="chat-colors-title">Chat colors</p>
      <div className="accent-swatches">
        {ACCENT_PRESETS.map((preset) => {
          // No override reads as the app accent, so the preset
          // matching it shows selected — like the Settings picker,
          // where an unset accent selects the default-blue preset.
          const selected =
            color === preset ||
            (color === null && preset === effectiveDefault);
          return (
            <button
              key={preset}
              type="button"
              className={`accent-swatch${selected ? " selected" : ""}`}
              style={{ backgroundColor: preset }}
              aria-label={`Chat color ${preset}`}
              aria-pressed={selected}
              onClick={() => choose(preset)}
            />
          );
        })}
        <input
          type="color"
          className="accent-custom"
          aria-label="Custom chat color"
          value={color ?? effectiveDefault}
          onChange={(e) => choose(e.target.value)}
        />
      </div>
      <button
        type="button"
        className="chat-colors-default"
        onClick={() => choose(null)}
      >
        <span
          className="chat-colors-default-swatch"
          style={{ backgroundColor: effectiveDefault }}
          aria-hidden="true"
        />
        <span className="chat-colors-default-label">Default</span>
        {color === null && <CheckmarkIcon size={16} strokeWidth={2} />}
      </button>
    </div>,
    document.getElementById("overlay-root") ?? document.body,
  );
}
