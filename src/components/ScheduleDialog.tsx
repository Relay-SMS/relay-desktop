import { useMemo, useRef, useState } from "react";
import {
  defaultCustomDateTime,
  normalizeHour,
  normalizeMinute,
  parseCustomDateTime,
  presetLabel,
  sanitizeTimeDigits,
  schedulePresets,
  stepHour,
  stepMinute,
  toLocalDateValue,
  type Meridiem,
} from "../lib/scheduleTime";
import { Dialog } from "./Dialog";

/**
 * Schedule-a-message popup, mirroring mobile's long-press-send flow
 * (SchedulePresetMenu + the DatePicker → TimePicker pickers): the message
 * to send, four preset times across the next 24 hours, and "Pick a date
 * and time" for anything else. The Schedule button stays disabled until
 * there is a message and a future send time.
 *
 * The custom time is three separate controls, not one datetime-local
 * input: the webview's datetime-local has only ONE popup — the calendar —
 * so tapping the hour, the minute, or the AM/PM segment opened the
 * calendar and there was no way to adjust the time at all. The date input
 * keeps the calendar (correct for the date part); the time is typed
 * hour/minute fields with ArrowUp/ArrowDown stepping, and AM/PM is its
 * own segmented control.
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
  const [customDate, setCustomDate] = useState("");
  const [customHour, setCustomHour] = useState("");
  const [customMinute, setCustomMinute] = useState("");
  const [customMeridiem, setCustomMeridiem] = useState<Meridiem>("AM");
  const customDateRef = useRef<HTMLInputElement>(null);

  // Presets are computed once, when the dialog opens — like mobile, which
  // recomputes them each time the menu opens.
  const presets = useMemo(() => schedulePresets(Date.now()), []);
  const now = useMemo(() => Date.now(), []);

  const customEpoch = customOpen
    ? parseCustomDateTime(customDate, customHour, customMinute, customMeridiem)
    : NaN;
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
            // First open starts from a valid time — one hour from now —
            // so the user only adjusts what they want to change. Later
            // opens keep whatever they already picked.
            if (customDate === "") {
              const defaults = defaultCustomDateTime(Date.now());
              setCustomDate(defaults.dateValue);
              setCustomHour(defaults.hourValue);
              setCustomMinute(defaults.minuteValue);
              setCustomMeridiem(defaults.meridiem);
            }
            window.setTimeout(() => customDateRef.current?.focus(), 0);
          }}
        >
          <span
            className={`radio-circle${customOpen ? " selected" : ""}`}
            aria-hidden="true"
          />
          <span className="schedule-preset-label">Pick a date and time</span>
        </button>
        {customOpen && (
          <div className="schedule-custom-fields">
            <input
              ref={customDateRef}
              className="schedule-custom-input"
              type="date"
              value={customDate}
              min={toLocalDateValue(Date.now())}
              aria-label="Pick a date"
              onChange={(e) => {
                setCustomDate(e.currentTarget.value);
                setSelectedPreset(null);
              }}
            />
            <div className="schedule-custom-time-row">
              <input
                className="schedule-custom-input schedule-time-input"
                type="text"
                inputMode="numeric"
                value={customHour}
                placeholder="HH"
                aria-label="Hour, 1 to 12"
                onChange={(e) => {
                  setCustomHour(sanitizeTimeDigits(e.currentTarget.value));
                  setSelectedPreset(null);
                }}
                onBlur={(e) => setCustomHour(normalizeHour(e.currentTarget.value))}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault();
                    setCustomHour(stepHour(customHour, e.key === "ArrowUp" ? 1 : -1));
                    setSelectedPreset(null);
                  }
                }}
              />
              <span className="schedule-time-separator" aria-hidden="true">:</span>
              <input
                className="schedule-custom-input schedule-time-input"
                type="text"
                inputMode="numeric"
                value={customMinute}
                placeholder="MM"
                aria-label="Minute, 00 to 59"
                onChange={(e) => {
                  setCustomMinute(sanitizeTimeDigits(e.currentTarget.value));
                  setSelectedPreset(null);
                }}
                onBlur={(e) => setCustomMinute(normalizeMinute(e.currentTarget.value))}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault();
                    setCustomMinute(stepMinute(customMinute, e.key === "ArrowUp" ? 1 : -1));
                    setSelectedPreset(null);
                  }
                }}
              />
              <div
                className="schedule-meridiem"
                role="radiogroup"
                aria-label="AM or PM"
              >
                {(["AM", "PM"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={customMeridiem === option}
                    className={`schedule-meridiem-option${customMeridiem === option ? " selected" : ""}`}
                    onClick={() => {
                      setCustomMeridiem(option);
                      setSelectedPreset(null);
                    }}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
