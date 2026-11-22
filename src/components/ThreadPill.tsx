/**
 * Round 42 — the ONE pill for the thread's centered system rows:
 * date separators, E2E notice pills, and the floating date pill all
 * render through this component (and the one `.thread-pill` style),
 * so they can never drift apart. Mobile renders its E2E notice row
 * with the day separator's styling; the desktop does the same by
 * construction.
 *
 * The pill itself is just the rounded label; the caller decides the
 * placement — an inline `.thread-pill-row` (centered, in the flow)
 * for separators + notices, or the absolutely positioned
 * `.floating-date-pill` for the sticky date pill.
 */
export function ThreadPill({
  label,
  className = "",
}: {
  label: string;
  className?: string;
}) {
  return (
    <span className={`thread-pill${className ? ` ${className}` : ""}`}>
      {label}
    </span>
  );
}
