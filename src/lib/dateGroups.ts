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
