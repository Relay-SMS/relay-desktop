import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useDialogExit } from "../lib/dialogExit";
import { CheckmarkIcon } from "./icons";

export interface ContextMenuItem {
  label: string;
  /** Rendered in the destructive colour (Delete, Block). */
  destructive?: boolean;
  /** The current choice (sort menu) — shown with a checkmark. */
  selected?: boolean;
  onSelect: () => void;
}

interface ContextMenuProps {
  /** Viewport position where the menu was invoked (client coordinates). */
  x: number;
  y: number;
  /** Align the menu's right edge to `x` instead of its left edge. */
  alignRight?: boolean;
  items: ContextMenuItem[];
  onClose: () => void;
}

/**
 * A floating menu anchored at a viewport point (right-click, long-press).
 * Clamps itself inside the window so it never runs off an edge, and closes
 * on an outside pointer-down, Escape, or a scroll/resize. It fades in on
 * mount and fades out on close (the standard dialog exit pattern) — every
 * close path funnels through `requestClose`.
 */
export function ContextMenu({
  x,
  y,
  alignRight = false,
  items,
  onClose,
}: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const { closing, requestClose } = useDialogExit(onClose);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const left = alignRight ? x - rect.width : x;
    setPos({
      left: Math.max(
        margin,
        Math.min(left, window.innerWidth - rect.width - margin),
      ),
      top: Math.max(
        margin,
        Math.min(y, window.innerHeight - rect.height - margin),
      ),
    });
  }, [x, y, alignRight]);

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

  return (
    <div
      ref={ref}
      className={`context-menu${closing ? " closing" : ""}`}
      role="menu"
      style={{ left: pos.left, top: pos.top }}
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className={`context-menu-item${item.destructive ? " destructive" : ""}`}
          onClick={() => {
            requestClose();
            item.onSelect();
          }}
        >
          <span>{item.label}</span>
          {item.selected === true && (
            <CheckmarkIcon size={16} strokeWidth={2} />
          )}
        </button>
      ))}
    </div>
  );
}
