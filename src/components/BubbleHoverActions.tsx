import type { MouseEvent } from "react";
import { CopyOutlineIcon, EllipsisHorizontalIcon, EmojiIcon } from "./icons";
import "./BubbleHover.css";

interface BubbleHoverActionsProps {
  outgoing: boolean;
  /** Copy — own messages with text to copy (see hoverActionsFor). */
  showCopy: boolean;
  /** React — other people's messages with a phone id to react to. */
  showReact: boolean;
  /** Copy the message text (the bubble menu's Copy action). */
  onCopy: () => void;
  /** Open the reactions-only popup, anchored to the bubble. */
  onReact: (bubbleEl: HTMLElement) => void;
  /** Open the full bubble menu, anchored to the bubble. */
  onOpenMenu: (bubbleEl: HTMLElement) => void;
}

/**
 * The bubble's hover strip: the quick action (copy for own messages,
 * react for other people's) plus the 3-dots menu button. Rendered as
 * a sibling of the bubble inside `.message-row-bubble-wrap` — the
 * CSS shows it only while the row is hovered or focused, so it never
 * shifts layout. The 3-dots opens the ENTIRE existing bubble menu
 * (the same popup the bubble click opens); the emoji button opens
 * that same popup in reactions-only mode — the quick-reaction row
 * and nothing else. Neither forks a second menu implementation.
 *
 * The buttons are real <button>s, so keyboard users can reach them
 * once the row has focus (the `:focus-within` rule reveals the
 * strip); no new focus system — the bubble itself is not focusable
 * today, and this does not change that.
 */
export function BubbleHoverActions({
  outgoing,
  showCopy,
  showReact,
  onCopy,
  onReact,
  onOpenMenu,
}: BubbleHoverActionsProps) {
  // The popup anchors to the bubble's viewport rect — the strip is a
  // sibling of the bubble inside the same wrap, so the bubble is one
  // query away. The wrap holds exactly one `.bubble`: the media
  // image's class is `bubble-image`, a different token.
  const bubbleFor = (e: MouseEvent<HTMLButtonElement>) =>
    e.currentTarget
      .closest(".message-row-bubble-wrap")
      ?.querySelector<HTMLElement>(".bubble") ?? null;

  const handleReact = (e: MouseEvent<HTMLButtonElement>) => {
    const el = bubbleFor(e);
    if (el) onReact(el);
  };

  const handleMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const el = bubbleFor(e);
    if (el) onOpenMenu(el);
  };

  return (
    <div
      className={`bubble-hover-actions${outgoing ? " outgoing" : " incoming"}`}
      role="group"
      aria-label="Message actions"
    >
      {showCopy && (
        <button
          type="button"
          className="bubble-hover-action"
          onClick={(e) => {
            e.stopPropagation();
            onCopy();
          }}
          aria-label="Copy message"
          title="Copy"
        >
          <CopyOutlineIcon size={18} />
        </button>
      )}
      {showReact && (
        <button
          type="button"
          className="bubble-hover-action"
          onClick={(e) => {
            e.stopPropagation();
            handleReact(e);
          }}
          aria-label="React to message"
          title="React"
        >
          <EmojiIcon size={20} />
        </button>
      )}
      <button
        type="button"
        className="bubble-hover-action"
        onClick={(e) => {
          e.stopPropagation();
          handleMenu(e);
        }}
        aria-label="More actions"
        title="More actions"
      >
        <EllipsisHorizontalIcon size={20} />
      </button>
    </div>
  );
}
