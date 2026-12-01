import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ACCENT_PRESETS,
  accentValueSolidColor,
  accentValueString,
  DEFAULT_ACCENT,
  parseAccentValue,
} from "../lib/accent";
import {
  clearChatBackground,
  defaultBrightness,
  downscaleBackgroundImage,
  effectiveBrightness,
  getChatBackground,
  getChatBrightness,
  setChatBackground,
  setChatBrightness,
  type ChatBackground,
  type ChatBackgroundPick,
} from "../lib/chatBackground";
import {
  chatBackgroundFileExists,
  chatBackgroundImageUrl,
  deleteChatBackgroundFile,
  saveChatBackgroundImage,
} from "../lib/chatBackgroundFiles";
import { getChatColor, setChatColor } from "../lib/chatColors";
import {
  GRADIENT_PRESETS,
  gradientValue,
  parseGradientValue,
} from "../lib/chatGradients";
import { useDialogExit } from "../lib/dialogExit";
import { CheckmarkIcon } from "./icons";
import "./ChatColors.css";

interface ChatColorsPopupProps {
  /** The conversation the override applies to. */
  conversationId: string;
  /** The app accent (null = default Relay blue) — what "Default"
   * resolves to, and the swatch the Default row shows. An accent
   * VALUE: a solid hex or a `gradient:<id>`. */
  appAccent: string | null;
  /** The current theme — the per-theme default brightness for an
   * image background (dark 50, light 70). */
  dark?: boolean;
  /** Viewport position where the popup was invoked (client
   * coordinates) — the Chat colors row's bottom-left corner. */
  x: number;
  y: number;
  /** Fired after every color pick, so App re-reads the store and
   * the thread re-colors live. */
  onSelect: () => void;
  /**
   * Round 62 — fired after every color pick with the picked accent
   * value (a solid `#RRGGBB`, a `gradient:<id>`, or null = Default,
   * i.e. clear), so the caller can write it through to the phone.
   * The local store is already updated by the time this fires. A
   * gradient rides the `set_chat_color` frame's `gradient` field
   * (with `color` null) — the phone's gradient model has landed,
   * so gradient picks sync like solids.
   */
  onPick?: (conversationId: string, color: string | null) => void;
  /** Round 71, item 15 — fired after every background / brightness
   * pick, so App re-reads the background store and the thread
   * re-renders live. (The sync send is the separate
   * `onBackgroundPick` below.) */
  onBackgroundChange?: () => void;
  /**
   * Round 72 — background sync: fired on every background pick
   * COMMIT (a color pick, an image pick, a clear, or a brightness
   * slider release), so App can send the pick to the hub. The local
   * store is already updated by the time this fires. Carries the
   * pick itself — for a fresh image pick the downscaled bytes ride
   * along (no extra file read); a brightness commit carries no
   * bytes (the sender re-reads the local file). Gradients do NOT
   * sync (a background is a color or an image, never a gradient).
   */
  onBackgroundPick?: (
    conversationId: string,
    pick: ChatBackgroundPick,
  ) => void;
  onClose: () => void;
}

/**
 * Per-chat accent + background picker, anchored to the detail
 * pane's "Chat colors and background" row. Mirrors the Settings
 * accent picker (same presets, same custom color input, same swatch
 * classes) plus a Default row that clears the override, a Gradients
 * section (round 71, item 14), and a Background section (round 71,
 * item 15: a solid color or a custom image, with a brightness
 * slider for images). Picks apply immediately and the popup stays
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
  dark = false,
  x,
  y,
  onSelect,
  onPick,
  onBackgroundChange,
  onBackgroundPick,
  onClose,
}: ChatColorsPopupProps) {
  const ref = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const { closing, requestClose } = useDialogExit(onClose);
  // The override as stored (null = none). This popup is the only
  // writer, so local state + the store stay in sync; every pick
  // reads back from the store to be sure. An accent VALUE: a solid
  // hex or a `gradient:<id>`.
  const [color, setColor] = useState<string | null>(() =>
    getChatColor(conversationId),
  );
  // The background as stored (null = none), its brightness override
  // (null = per-theme default), and the resolved display URL for an
  // image background. Same read-back-after-pick rule as the color.
  const [background, setBackground] = useState<ChatBackground | null>(() =>
    getChatBackground(conversationId),
  );
  const [brightness, setBrightness] = useState<number | null>(() =>
    getChatBrightness(conversationId),
  );
  const [backgroundImageUrl, setBackgroundImageUrl] = useState<string | null>(
    null,
  );
  // Round 72 — a failed image pick / save, shown in the Background
  // section instead of silently keeping the old background.
  const [backgroundError, setBackgroundError] = useState<string | null>(
    null,
  );
  // Round 72 — the brightness last synced to the hub, so a slider
  // release that changed nothing sends no redundant frame.
  const lastSyncedBrightness = useRef<number | null>(null);

  // What "no override" looks like: the app accent, or default blue
  // when the app accent is unset (or unparseable). Normalized, so
  // comparing a pick against it is a plain string comparison.
  const effectiveDefaultParsed = parseAccentValue(appAccent);
  const effectiveDefault =
    effectiveDefaultParsed === null
      ? DEFAULT_ACCENT
      : accentValueString(effectiveDefaultParsed);
  const effectiveDefaultSolid =
    effectiveDefaultParsed === null
      ? DEFAULT_ACCENT
      : accentValueSolidColor(effectiveDefaultParsed);

  // Resolve an image background's display URL (an `asset://` URL —
  // see chatBackgroundFiles.ts). A solid color or no background
  // clears it. When the URL cannot be resolved at all AND the file
  // is confirmed absent — not merely a failed probe, which can be
  // transient — the store entry is dangling, so clear it: the
  // slider hides and the thread falls back to the theme background.
  // The next (re)connect re-sends the hub's current background via
  // the snapshot, which restores it. The store is only cleared when
  // it still points at the same file, so a newer pick made while
  // the check was in flight is never clobbered.
  useEffect(() => {
    let cancelled = false;
    if (background?.kind !== "image") {
      setBackgroundImageUrl(null);
      return;
    }
    const file = background.file;
    void chatBackgroundImageUrl(file).then(async (url) => {
      if (cancelled) return;
      setBackgroundImageUrl(url);
      if (url !== null) return;
      const present = await chatBackgroundFileExists(file);
      if (cancelled || present) return;
      const current = getChatBackground(conversationId);
      if (current?.kind !== "image" || current.file !== file) return;
      clearChatBackground(conversationId);
      setBackground(getChatBackground(conversationId));
      setBrightness(getChatBrightness(conversationId));
      onBackgroundChange?.();
    });
    return () => {
      cancelled = true;
    };
  }, [background]);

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
    const parsed = next === null ? null : parseAccentValue(next);
    const normalized =
      parsed === null ? null : accentValueString(parsed);
    // Picking the app accent itself is the same as Default — clear
    // the override instead of storing a redundant copy. Mirrors the
    // Settings picker, where the default-blue preset clears.
    const value =
      normalized !== null && normalized === effectiveDefault
        ? null
        : normalized;
    setChatColor(conversationId, value);
    setColor(getChatColor(conversationId));
    onSelect();
    // Round 62 — the local store is updated; now write the pick
    // through to the phone (a no-op when the caller has no sync).
    // Solids and gradients both sync: a gradient rides the frame's
    // `gradient` field (see the onPick doc above).
    onPick?.(conversationId, value);
  };

  const chooseBackgroundColor = (hex: string) => {
    // Replacing an image background deletes its file; picking a
    // color resets the brightness to the per-theme default
    // (setChatBackground drops the stored override).
    if (background?.kind === "image") {
      void deleteChatBackgroundFile(background.file);
    }
    setChatBackground(conversationId, hex);
    setBackground(getChatBackground(conversationId));
    setBrightness(getChatBrightness(conversationId));
    setBackgroundError(null);
    onBackgroundChange?.();
    // Round 72 — background sync: the color pick goes to the hub.
    onBackgroundPick?.(conversationId, { kind: "color", color: hex });
  };

  const chooseBackgroundImage = async (file: File) => {
    setBackgroundError(null);
    const bytes = await downscaleBackgroundImage(file);
    if (bytes === null) {
      // A file that cannot be read or decoded — say so instead of
      // silently keeping the old background.
      setBackgroundError("Couldn't read that image. Try a different file.");
      return;
    }
    const relativePath = await saveChatBackgroundImage(
      conversationId,
      bytes,
    );
    if (relativePath === null) {
      // The write failed (missing scope, full disk) — say so instead
      // of silently keeping the old background.
      setBackgroundError("Couldn't save the background. Try again.");
      return;
    }
    // Replacing an image background deletes the old file (after
    // the new one lands, so a failed save keeps the old image).
    if (
      background?.kind === "image" &&
      background.file !== relativePath
    ) {
      void deleteChatBackgroundFile(background.file);
    }
    setChatBackground(conversationId, `file:${relativePath}`);
    setBackground(getChatBackground(conversationId));
    setBrightness(getChatBrightness(conversationId));
    onBackgroundChange?.();
    // Round 72 — background sync: the image pick goes to the hub
    // with its downscaled bytes and the effective brightness
    // (picking resets the stored override, so this is the
    // per-theme default).
    const effective = effectiveBrightness(
      getChatBrightness(conversationId),
      dark,
    );
    lastSyncedBrightness.current = effective;
    onBackgroundPick?.(conversationId, {
      kind: "image",
      bytes,
      brightness: effective,
    });
  };

  const clearBackground = () => {
    if (background?.kind === "image") {
      void deleteChatBackgroundFile(background.file);
    }
    clearChatBackground(conversationId);
    setBackground(getChatBackground(conversationId));
    setBrightness(getChatBrightness(conversationId));
    setBackgroundError(null);
    onBackgroundChange?.();
    // Round 72 — background sync: the clear goes to the hub.
    lastSyncedBrightness.current = null;
    onBackgroundPick?.(conversationId, { kind: "clear" });
  };

  const changeBrightness = (next: number) => {
    setChatBrightness(conversationId, next);
    setBrightness(getChatBrightness(conversationId));
    // Live preview: the thread behind the popup re-renders on
    // every drag step (App bumps its background version).
    onBackgroundChange?.();
  };

  // Round 72 — background sync: the brightness commit (slider
  // release / keyboard commit), NOT every drag step — a full image
  // frame per step would spam the hub. The bytes ride along only
  // for a fresh pick; here the sender re-reads the local file. A
  // release that changed nothing sends nothing.
  const commitBrightness = (value: number) => {
    if (lastSyncedBrightness.current === value) return;
    lastSyncedBrightness.current = value;
    onBackgroundPick?.(conversationId, {
      kind: "image",
      brightness: value,
    });
  };

  // The custom color input needs a hex: the current solid, a
  // gradient's top color, or the app accent's solid when unset.
  const colorInputValue =
    color === null
      ? effectiveDefaultSolid
      : (parseAccentValue(color)?.kind === "solid"
          ? color
          : (parseGradientValue(color)?.top ?? effectiveDefaultSolid));

  // The Default row's swatch: the app accent, solid or gradient.
  const defaultGradient = parseGradientValue(effectiveDefault);

  return createPortal(
    <div
      ref={ref}
      className={`chat-colors-popup${closing ? " closing" : ""}`}
      role="dialog"
      aria-label="Chat colors and background"
      style={{ left: pos.left, top: pos.top }}
    >
      <p className="chat-colors-title">Chat colors and background</p>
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
          value={colorInputValue}
          onChange={(e) => choose(e.target.value)}
        />
      </div>
      <p className="chat-colors-section">Gradients</p>
      <div className="accent-swatches">
        {GRADIENT_PRESETS.map((gradient) => {
          const value = gradientValue(gradient.id);
          const selected =
            color === value ||
            (color === null && value === effectiveDefault);
          return (
            <button
              key={gradient.id}
              type="button"
              className={`accent-swatch${selected ? " selected" : ""}`}
              style={{
                background: `linear-gradient(180deg, ${gradient.top}, ${gradient.bottom})`,
              }}
              aria-label={`Chat gradient ${gradient.name}`}
              aria-pressed={selected}
              onClick={() => choose(value)}
            />
          );
        })}
      </div>
      <button
        type="button"
        className="chat-colors-default"
        onClick={() => choose(null)}
      >
        <span
          className="chat-colors-default-swatch"
          style={
            defaultGradient === null
              ? { backgroundColor: effectiveDefault }
              : {
                  background: `linear-gradient(180deg, ${defaultGradient.top}, ${defaultGradient.bottom})`,
                }
          }
          aria-hidden="true"
        />
        <span className="chat-colors-default-label">Default</span>
        {color === null && <CheckmarkIcon size={16} strokeWidth={2} />}
      </button>
      <p className="chat-colors-section">Background</p>
      <div className="accent-swatches">
        {ACCENT_PRESETS.map((preset) => {
          const selected =
            background?.kind === "color" && background.color === preset;
          return (
            <button
              key={`bg-${preset}`}
              type="button"
              className={`accent-swatch${selected ? " selected" : ""}`}
              style={{ backgroundColor: preset }}
              aria-label={`Background color ${preset}`}
              aria-pressed={selected}
              onClick={() => chooseBackgroundColor(preset)}
            />
          );
        })}
      </div>
      <div className="chat-colors-background-actions">
        {background?.kind === "image" && backgroundImageUrl !== null && (
          <span
            className="chat-colors-background-thumb"
            style={{ backgroundImage: `url("${backgroundImageUrl}")` }}
            aria-label="Current background image"
          />
        )}
        <button
          type="button"
          className="chat-colors-background-pick"
          onClick={() => fileInputRef.current?.click()}
        >
          Choose image
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          hidden
          aria-label="Choose a background image"
          onChange={(e) => {
            const file = e.target.files?.[0];
            // Reset so picking the same file again still fires.
            e.target.value = "";
            if (file) void chooseBackgroundImage(file);
          }}
        />
        {background !== null && (
          <button
            type="button"
            className="chat-colors-background-clear"
            onClick={clearBackground}
          >
            Default
          </button>
        )}
      </div>
      {backgroundError !== null && (
        <p className="chat-colors-background-error" role="alert">
          {backgroundError}
        </p>
      )}
      {/* The slider keys off the RESOLVED image URL, like the
          thumbnail above — not just the store's kind. The store can
          say "image" while the file is unreadable (a dangling
          reference), and then there is no image to dim: showing the
          slider anyway reads as "there is an image here" when there
          isn't. */}
      {background?.kind === "image" && backgroundImageUrl !== null && (
        <label className="chat-colors-brightness">
          <span className="chat-colors-brightness-label">Brightness</span>
          <input
            type="range"
            className="chat-colors-brightness-slider"
            aria-label="Background brightness"
            min={0}
            max={100}
            step={1}
            value={brightness ?? defaultBrightness(dark)}
            onChange={(e) => changeBrightness(Number(e.target.value))}
            onPointerUp={(e) =>
              commitBrightness(Number(e.currentTarget.value))
            }
            onKeyUp={(e) =>
              commitBrightness(Number(e.currentTarget.value))
            }
          />
        </label>
      )}
    </div>,
    document.getElementById("overlay-root") ?? document.body,
  );
}
