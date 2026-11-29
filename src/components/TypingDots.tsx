/**
 * Round 66 — the animated three-dot typing mark, shared by the
 * thread indicator (above the composer, next to "Name is typing")
 * and the conversation-list row (in place of the preview text).
 * The dots themselves carry no text: the thread wraps them in a
 * `role="status"` line with the wording, the list row gives the
 * mark an `aria-label` instead.
 */
export function TypingDots({
  className = "typing-dots",
  label,
}: {
  className?: string;
  /** Accessible name — the list row passes "Typing"; the thread
      leaves it unset (the status line already says it). */
  label?: string;
}) {
  return (
    <span
      className={className}
      aria-hidden={label === undefined}
      aria-label={label}
      role={label !== undefined ? "img" : undefined}
    >
      <span />
      <span />
      <span />
    </span>
  );
}
