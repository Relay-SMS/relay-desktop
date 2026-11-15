import { useMemo, useRef, useState } from "react";
import { formatTime } from "../lib/dateGroups";
import { Dialog } from "./Dialog";

/**
 * Schedule-a-message popup, mirroring mobile's long-press-send flow
 * (SchedulePresetMenu + the DatePicker → TimePicker pickers): the message
 * to send, four preset times across the next 24 hours, and "Pick a date
 * and time" for anything else. The Schedule button stays disabled until
 * there is a message and a future send time.
 *
 * The schedule goes to the hub phone (the phone sends it at the chosen
 * time); the Scheduled view keeps the local record until it fires.
 * Text only — scheduled media needs its own design.
 */
export function ScheduleDialog({
  conversationTitle,
  initialBody,
  onSchedule,
  onClose,
}: {
  conversationTitle: string;
  /** Prefilled message text (the composer's draft, when scheduling from there). */
  initialBody?: string;
  onSchedule: (body: string, sendAt: number) => void;
  onClose: () => void;
}) {
  const [body, setBody] = useState(initialBody ?? "");
  const [selectedPreset, setSelectedPreset] = useState<number | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customValue, setCustomValue] = useState("");
  const customInputRef = useRef<HTMLInputElement>(null);

  // Presets are computed once, when the dialog opens — like mobile, which
  // recomputes them each time the menu opens.
  const presets = useMemo(() => schedulePresets(Date.now()), []);
  const now = useMemo(() => Date.now(), []);

  const customEpoch = customValue ? new Date(customValue).getTime() : NaN;
  const customValid =
    Number.isFinite(customEpoch) && customEpoch > Date.now() + 60_000;
  const sendAt =
    selectedPreset !== null
      ? selectedPreset
      : customValid
        ? customEpoch
        : null;
  const canSchedule = body.trim().length > 0 && sendAt !== null;

  return (
    <Dialog
      title={`Schedule message to ${conversationTitle}`}
      confirmLabel="Schedule"
      confirmDisabled={!canSchedule}
      onConfirm={() => {
        if (canSchedule && sendAt !== null) onSchedule(body.trim(), sendAt);
      }}
      onClose={onClose}
    >
      <textarea
        className="schedule-message-input"
        value={body}
        onChange={(e) => setBody(e.currentTarget.value)}
        placeholder="Message to schedule…"
        aria-label="Message to schedule"
        autoFocus
      />
      <div className="schedule-presets" role="radiogroup" aria-label="Send time">
        {presets.map((preset) => (
          <button
            key={preset.epochMillis}
            type="button"
            role="radio"
            aria-checked={selectedPreset === preset.epochMillis}
            className="schedule-preset"
            onClick={() => {
              setSelectedPreset(preset.epochMillis);
              setCustomOpen(false);
              setCustomValue("");
            }}
          >
            <span
              className={`radio-circle${selectedPreset === preset.epochMillis ? " selected" : ""}`}
              aria-hidden="true"
            />
            <span className="schedule-preset-label">
              {presetLabel(preset, now)}
            </span>
          </button>
        ))}
        <button
          type="button"
          role="radio"
          aria-checked={customOpen}
          className="schedule-preset"
          onClick={() => {
            setSelectedPreset(null);
            setCustomOpen(true);
            window.setTimeout(() => customInputRef.current?.focus(), 0);
          }}
        >
          <span
            className={`radio-circle${customOpen ? " selected" : ""}`}
            aria-hidden="true"
          />
          <span className="schedule-preset-label">Pick a date and time</span>
        </button>
        {customOpen && (
          <input
            ref={customInputRef}
            className="schedule-custom-input"
            type="datetime-local"
            value={customValue}
            min={toLocalInputValue(Date.now() + 60_000)}
            aria-label="Pick a date and time"
            onChange={(e) => {
              setCustomValue(e.currentTarget.value);
              setSelectedPreset(null);
            }}
          />
        )}
      </div>
    </Dialog>
  );
}

interface SchedulePreset {
  epochMillis: number;
  isInOneHour: boolean;
}

const ONE_HOUR_MS = 3_600_000;
const MIN_PRESET_GAP_MS = 15 * 60_000;
const BACKFILL_OFFSET_HOURS = [2, 6, 12, 18];

/** Four preset send times across the next 24 hours — mobile's schedulePresets. */
function schedulePresets(nowMillis: number): SchedulePreset[] {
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
function nextClockTime(nowMillis: number, hour: number, minute: number): number {
  const d = new Date(nowMillis);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= nowMillis) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** "In 1 hour · 5:50 PM", or "Today, 8:00 PM" / "Tomorrow, 9:00 AM". */
function presetLabel(preset: SchedulePreset, nowMillis: number): string {
  const time = formatTime(new Date(preset.epochMillis));
  if (preset.isInOneHour) return `In 1 hour · ${time}`;
  const day = isSameDay(preset.epochMillis, nowMillis) ? "Today" : "Tomorrow";
  return `${day}, ${time}`;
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

/** Formats a timestamp for a datetime-local input (local time, no seconds). */
function toLocalInputValue(millis: number): string {
  const d = new Date(millis);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
