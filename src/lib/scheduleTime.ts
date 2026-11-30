/**
 * Pure schedule-time logic for the Schedule dialog: the four preset send
 * times (moved here from ScheduleDialog so they are unit-testable) and
 * the 12-hour custom time controls.
 *
 * The custom time used to be a single native `datetime-local` input, but
 * in the desktop webview that control has only ONE popup — the calendar —
 * so tapping the hour, the minute, or the AM/PM segment opened the
 * calendar and there was no way to adjust the time at all. The dialog now
 * uses three separate controls instead: a `date` input (whose popup IS
 * the calendar, which is correct for the date part), typed hour/minute
 * fields, and an AM/PM segmented control. This module is the pure half of
 * that split: parsing, formatting, and stepping, with no DOM in it.
 */
import { formatTime } from "./dateGroups";

export interface SchedulePreset {
  epochMillis: number;
  isInOneHour: boolean;
}

export type Meridiem = "AM" | "PM";

const ONE_HOUR_MS = 3_600_000;
const MIN_PRESET_GAP_MS = 15 * 60_000;
const BACKFILL_OFFSET_HOURS = [2, 6, 12, 18];

/** Four preset send times across the next 24 hours — mobile's schedulePresets. */
export function schedulePresets(nowMillis: number): SchedulePreset[] {
  const candidates = [
    { epochMillis: nowMillis + ONE_HOUR_MS, isInOneHour: true },
    { epochMillis: nextClockTime(nowMillis, 20, 0), isInOneHour: false },
    { epochMillis: nextClockTime(nowMillis, 9, 0), isInOneHour: false },
    { epochMillis: nextClockTime(nowMillis, 12, 0), isInOneHour: false },
  ].sort((a, b) => a.epochMillis - b.epochMillis);
  const kept: SchedulePreset[] = [];
  for (const candidate of candidates) {
    if (
      kept.length === 0 ||
      candidate.epochMillis - kept[kept.length - 1].epochMillis >=
        MIN_PRESET_GAP_MS
    ) {
      kept.push(candidate);
    }
  }
  if (kept.length < 4) {
    for (const offsetHours of BACKFILL_OFFSET_HOURS) {
      if (kept.length >= 4) break;
      const epoch = nowMillis + offsetHours * ONE_HOUR_MS;
      if (kept.every((k) => Math.abs(epoch - k.epochMillis) >= MIN_PRESET_GAP_MS)) {
        kept.push({ epochMillis: epoch, isInOneHour: false });
      }
    }
    kept.sort((a, b) => a.epochMillis - b.epochMillis);
  }
  return kept.slice(0, 4);
}

/** The next occurrence of hour:minute after now (today, else tomorrow). */
export function nextClockTime(nowMillis: number, hour: number, minute: number): number {
  const d = new Date(nowMillis);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= nowMillis) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** "In 1 hour · 5:50 PM", or "Today, 8:00 PM" / "Tomorrow, 9:00 AM". */
export function presetLabel(preset: SchedulePreset, nowMillis: number): string {
  const time = formatTime(new Date(preset.epochMillis));
  if (preset.isInOneHour) return `In 1 hour · ${time}`;
  const day = isSameDay(preset.epochMillis, nowMillis) ? "Today" : "Tomorrow";
  return `${day}, ${time}`;
}

/**
 * The in-bubble line for a scheduled message (round 71, items 21–22):
 * "Scheduled for Today at 8:00 PM" / "Scheduled for Tomorrow at 9:00 AM" /
 * "Scheduled for Mon at 10:49 PM" / "Scheduled for 11/14 at 12:00 PM".
 * Same day vocabulary as the Scheduled list ("Today" / "Tomorrow" /
 * weekday / M-D) — the "Scheduled for" prefix is what the bubble
 * carries, so the list's bare "Sends ..." line is not reused here.
 * `nowMillis` is injectable for tests. A stale (past) send time reads
 * as Today — a pending schedule is always a future send.
 */
export function formatScheduledFor(sendAt: number, nowMillis: number = Date.now()): string {
  const date = new Date(sendAt);
  const time = formatTime(date);
  const dayMs = 24 * 60 * 60 * 1000;
  const startOfDayMs = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round(
    (startOfDayMs(date) - startOfDayMs(new Date(nowMillis))) / dayMs,
  );
  if (diffDays <= 0) return `Scheduled for Today at ${time}`;
  if (diffDays === 1) return `Scheduled for Tomorrow at ${time}`;
  if (diffDays <= 6) {
    return `Scheduled for ${date.toLocaleDateString(undefined, { weekday: "short" })} at ${time}`;
  }
  return `Scheduled for ${date.getMonth() + 1}/${date.getDate()} at ${time}`;
}

function isSameDay(aMillis: number, bMillis: number): boolean {
  const a = new Date(aMillis);
  const b = new Date(bMillis);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** 12-hour clock hour + AM/PM → 24-hour hour (12 AM is 0, 12 PM is 12). */
export function to24Hour(hour12: number, meridiem: Meridiem): number {
  if (meridiem === "AM") return hour12 % 12;
  return (hour12 % 12) + 12;
}

/** 24-hour hour → 12-hour hour + AM/PM (0 is 12 AM, 12 is 12 PM). */
export function to12Hour(hour24: number): { hour: number; meridiem: Meridiem } {
  if (hour24 === 0) return { hour: 12, meridiem: "AM" };
  if (hour24 < 12) return { hour: hour24, meridiem: "AM" };
  if (hour24 === 12) return { hour: 12, meridiem: "PM" };
  return { hour: hour24 - 12, meridiem: "PM" };
}

export interface CustomDateTime {
  /** "yyyy-mm-dd", the value of a date input. */
  dateValue: string;
  /** 12-hour hour, "1"–"12" (unpadded while typing). */
  hourValue: string;
  /** Minute, "0"–"59" (padded to 2 digits on blur). */
  minuteValue: string;
  meridiem: Meridiem;
}

const DATE_VALUE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Combines the three custom controls into an epoch timestamp (local time),
 * or NaN when any part is missing or out of range — an invalid custom time
 * keeps the Schedule button disabled, same as before. The round-trip check
 * rejects impossible dates (e.g. Feb 30) that the Date constructor would
 * otherwise roll over silently.
 */
export function parseCustomDateTime(
  dateValue: string,
  hourValue: string,
  minuteValue: string,
  meridiem: Meridiem,
): number {
  const dateMatch = DATE_VALUE_RE.exec(dateValue);
  if (!dateMatch) return NaN;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour12 = Number(hourValue);
  const minute = Number(minuteValue);
  if (
    !Number.isInteger(hour12) ||
    hour12 < 1 ||
    hour12 > 12 ||
    hourValue.trim() === "" ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    minuteValue.trim() === ""
  ) {
    return NaN;
  }
  const d = new Date(year, month - 1, day, to24Hour(hour12, meridiem), minute, 0, 0);
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return NaN;
  }
  return d.getTime();
}

/** The custom controls' initial value: one hour from now. */
export function defaultCustomDateTime(nowMillis: number): CustomDateTime {
  const d = new Date(nowMillis + ONE_HOUR_MS);
  const { hour, meridiem } = to12Hour(d.getHours());
  return {
    dateValue: toLocalDateValue(d.getTime()),
    hourValue: String(hour),
    minuteValue: String(d.getMinutes()).padStart(2, "0"),
    meridiem,
  };
}

/** Formats a timestamp for a date input ("yyyy-mm-dd", local time). */
export function toLocalDateValue(millis: number): string {
  const d = new Date(millis);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Live typing filter for the hour/minute fields: digits only, max 2 chars. */
export function sanitizeTimeDigits(value: string): string {
  return value.replace(/[^0-9]/g, "").slice(0, 2);
}

/**
 * Blur normalization for the hour field: an empty field stays empty (still
 * invalid, Schedule stays disabled); anything else clamps into 1–12.
 * ("0" clamps to 1, "13" clamps to 12 — the field never holds a value the
 * parser would reject once the user has finished with it.)
 */
export function normalizeHour(value: string): string {
  if (value.trim() === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return String(Math.min(12, Math.max(1, Math.trunc(n))));
}

/** Blur normalization for the minute field: empty stays empty, else 00–59. */
export function normalizeMinute(value: string): string {
  if (value.trim() === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return String(Math.min(59, Math.max(0, Math.trunc(n)))).padStart(2, "0");
}

/** ArrowUp/ArrowDown stepping for the hour field: wraps 12 ↔ 1. */
export function stepHour(value: string, delta: 1 | -1): string {
  const n = Number(value);
  if (value.trim() === "" || !Number.isInteger(n) || n < 1 || n > 12) {
    return delta === 1 ? "1" : "12";
  }
  const next = (((n - 1 + delta) % 12) + 12) % 12;
  return String(next + 1);
}

/** ArrowUp/ArrowDown stepping for the minute field: wraps 59 ↔ 00. */
export function stepMinute(value: string, delta: 1 | -1): string {
  const n = Number(value);
  if (value.trim() === "" || !Number.isInteger(n) || n < 0 || n > 59) {
    return delta === 1 ? "00" : "59";
  }
  const next = (((n + delta) % 60) + 60) % 60;
  return String(next).padStart(2, "0");
}
