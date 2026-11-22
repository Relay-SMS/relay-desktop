/**
 * Date grouping for the conversation list, mirroring the mobile app:
 * Today / Yesterday / This week / This month / Older. "This week" is the
 * last 7 days excluding today and yesterday; "This month" is the last 30
 * days excluding this week.
 */
export type DateGroup =
  | "Today"
  | "Yesterday"
  | "This week"
  | "This month"
  | "Older";

export const GROUP_ORDER: DateGroup[] = [
  "Today",
  "Yesterday",
  "This week",
  "This month",
  "Older",
];

const DAY_MS = 24 * 60 * 60 * 1000;

export function groupFor(timestamp: number, now: Date = new Date()): DateGroup {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (timestamp >= startOfToday) return "Today";
  if (timestamp >= startOfToday - DAY_MS) return "Yesterday";
  if (timestamp >= startOfToday - 7 * DAY_MS) return "This week";
  if (timestamp >= startOfToday - 30 * DAY_MS) return "This month";
  return "Older";
}

/**
 * Round 42 — the THREAD date-separator label, mirroring mobile's
 * `daySeparatorLabel` (DateTimeFormatters.kt). This is a DIFFERENT
 * mechanism from the conversation-list buckets above: the list
 * groups rows into Today / Yesterday / This week / This month /
 * Older, while the thread labels each calendar day in the message
 * flow. The ladder: Today → "Today"; Yesterday → "Yesterday"; same
 * calendar week → the full weekday name ("Tuesday"); same year →
 * day + short month, DAY FIRST ("27 Mar" — mobile's pattern is
 * `d MMM`, not "Mar 27"); earlier → weekday + day + full month +
 * year with NO comma ("Tuesday 27 March 2024" — mobile's pattern
 * is `EEEE d MMMM yyyy`). The parts are composed manually:
 * `toLocaleDateString` inserts a comma and US month-first order.
 * The inline separator and the floating date pill share this one
 * function, so they can never drift apart.
 *
 * Same-week rule: mobile uses the locale's WEEK_OF_YEAR /
 * firstDayOfWeek — the desktop is English-only, so this uses a
 * Sunday-start calendar week (en-US). Like mobile, the week must
 * be in the same year: a week straddling New Year shows the full
 * date, not the weekday name.
 */
export function threadDateLabel(
  timestamp: number,
  now: Date = new Date(),
): string {
  const date = new Date(timestamp);
  const todayStart = startOfDay(now);
  const dayStart = startOfDay(date);
  if (dayStart === todayStart) return "Today";
  // Yesterday via calendar components, not todayStart - 24h: fixed-day
  // arithmetic is off by an hour across a DST transition (mobile uses
  // Calendar.add(DATE, -1) for the same reason).
  const yesterdayStart = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
  ).getTime();
  if (dayStart === yesterdayStart) return "Yesterday";
  // Sunday-start calendar week (en-US): the week's first day is the
  // Sunday on or before the date, via calendar components (DST-safe).
  const weekStart = (d: Date): number =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay()).getTime();
  if (
    date.getFullYear() === now.getFullYear() &&
    weekStart(date) === weekStart(now)
  ) {
    return date.toLocaleDateString("en-US", { weekday: "long" });
  }
  if (date.getFullYear() === now.getFullYear()) {
    const month = date.toLocaleDateString("en-US", { month: "short" });
    return `${date.getDate()} ${month}`;
  }
  const weekday = date.toLocaleDateString("en-US", { weekday: "long" });
  const month = date.toLocaleDateString("en-US", { month: "long" });
  return `${weekday} ${date.getDate()} ${month} ${date.getFullYear()}`;
}

/** Local-midnight epoch millis for the calendar day holding `date`. */
export function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Whether two epoch-millis timestamps fall on the same local calendar day. */
export function isSameDay(a: number, b: number): boolean {
  return startOfDay(new Date(a)) === startOfDay(new Date(b));
}

/** 12-hour clock, like the mobile app ("3:42 PM"). */
export function formatTime(date: Date): string {
  return date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

/**
 * Short time for a conversation row: the clock time for today, "Yesterday",
 * the weekday for this week, and a short date for anything older.
 */
export function formatListTime(timestamp: number, now: Date = new Date()): string {
  const group = groupFor(timestamp, now);
  const date = new Date(timestamp);
  if (group === "Today") return formatTime(date);
  if (group === "Yesterday") return "Yesterday";
  if (group === "This week") {
    return date.toLocaleDateString(undefined, { weekday: "short" });
  }
  return date.toLocaleDateString(undefined, {
    month: "numeric",
    day: "numeric",
    year: "2-digit",
  });
}
