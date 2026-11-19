/**
 * Call audio test: the typed JS side of the Rust speaker beep +
 * microphone level meter (Settings → Advanced, "Test call audio";
 * see `audio.rs` for the beep, `mic_test.rs` for the meter).
 *
 * Both tests use the STORED call device picks (the same store the
 * call popup's picker and the Settings audio section use — see
 * `callDevices.ts`), so the test reflects what calls use: the
 * component reads the selection at press time and passes it in
 * ("" = the system default, sent as null). Switching the pick and
 * testing again tests the newly picked device.
 *
 * Everything is fail-soft: outside the desktop app (browser
 * preview) there is no bridge — the commands resolve at once
 * without doing anything, and the event subscriptions return a
 * no-op unlisten — so the section renders (with its buttons
 * disabled) instead of crashing.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AudioDevice } from "./callDevices";
import { isTauri } from "./link";

/** The `mic-test-level` event name (Rust emits it at 20 Hz while
 * a mic test runs). */
export const MIC_TEST_LEVEL_EVENT = "mic-test-level";

/** The `mic-test-ended` event name (Rust emits it when a mic test
 * stops by itself — the device failed or was unplugged). */
export const MIC_TEST_ENDED_EVENT = "mic-test-ended";

/** The speaker beep's length in ms — must match `TEST_BEEP_MS` in
 * `audio.rs`. The component re-enables the button shortly after
 * this (the invoke resolves once the beep STARTS playing, not
 * when it ends). */
export const SPEAKER_TEST_BEEP_MS = 1000;

/** The `mic-test-level` payload: 0.0 (silence) to 1.0 (loud). */
export interface MicTestLevelEvent {
  level: number;
}

/** The `mic-test-ended` payload: a short user-facing reason. */
export interface MicTestEndedEvent {
  reason: string;
}

/**
 * Play the speaker-test beep (a 1 s 880 Hz sine) on the selected
 * speaker (`""` = the system default, sent as null). Resolves
 * once the beep starts playing; rejects when the device is gone
 * or can't be opened — the section shows the reason. Outside the
 * desktop app this resolves at once without doing anything.
 */
export async function testSpeaker(speakerId: string): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("test_speaker", {
    speakerId: speakerId === "" ? null : speakerId,
  });
}

/**
 * Start the microphone level meter on the selected mic (`""` =
 * the system default, sent as null). Levels arrive as
 * `mic-test-level` events. A running test restarts on the newly
 * picked device. Rejects when the device is gone or can't be
 * opened. Outside the desktop app this resolves at once without
 * doing anything.
 */
export async function startMicTest(micId: string): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("start_mic_test", {
    micId: micId === "" ? null : micId,
  });
}

/**
 * Stop the microphone level meter, if one is running. Idempotent
 * — safe on unmount even when no test is running. Outside the
 * desktop app this resolves at once without doing anything.
 */
export async function stopMicTest(): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("stop_mic_test");
}

/**
 * The raw `mic-test-level` payload, validated: the level clamped
 * to 0.0–1.0. A malformed payload (or a NaN level) reads as
 * silence, never as a broken meter.
 */
export function normalizeMicTestLevelEvent(payload: unknown): number {
  if (typeof payload === "number") return clampLevel(payload);
  if (typeof payload !== "object" || payload === null) return 0;
  const { level } = payload as Record<string, unknown>;
  return clampLevel(level);
}

function clampLevel(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * The raw `mic-test-ended` payload, validated: the reason string,
 * or a default sentence when the payload carries none.
 */
export function normalizeMicTestEndedEvent(payload: unknown): string {
  if (typeof payload !== "object" || payload === null)
    return "The microphone test stopped.";
  const { reason } = payload as Record<string, unknown>;
  return typeof reason === "string" && reason.length > 0
    ? reason
    : "The microphone test stopped.";
}

/**
 * Subscribe to the `mic-test-level` events the backend emits
 * while a mic test runs. The handler gets the validated level
 * (0.0–1.0). Returns the unlisten function; outside the desktop
 * app it returns a no-op unlisten.
 */
export async function onMicTestLevel(
  handler: (level: number) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<MicTestLevelEvent>(MIC_TEST_LEVEL_EVENT, (event) =>
    handler(normalizeMicTestLevelEvent(event.payload)),
  );
}

/**
 * Subscribe to the `mic-test-ended` event the backend emits when
 * a mic test stops by itself (the device failed or was
 * unplugged). The handler gets the reason string. Returns the
 * unlisten function; outside the desktop app it returns a no-op
 * unlisten.
 */
export async function onMicTestEnded(
  handler: (reason: string) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<MicTestEndedEvent>(MIC_TEST_ENDED_EVENT, (event) =>
    handler(normalizeMicTestEndedEvent(event.payload)),
  );
}

/**
 * The meter's text label for a level: Silent below 0.05, Quiet
 * below 0.3, Good below 0.75, Loud at and above it. "Good" is the
 * middle band — a normal speaking voice should sit there.
 */
export function micLevelLabel(level: number): string {
  if (!(level > 0.05)) return "Silent";
  if (level < 0.3) return "Quiet";
  if (level < 0.75) return "Good";
  return "Loud";
}

/**
 * The device name shown in the test section: "System default"
 * for the default pick, the device's name when it is listed, and
 * "Selected device (not connected)" when the pick was unplugged
 * (same wording as the dropdown's fallback option).
 */
export function testDeviceLabel(
  devices: AudioDevice[],
  selectedId: string,
): string {
  if (selectedId === "") return "System default";
  const device = devices.find((entry) => entry.id === selectedId);
  return device ? device.name : "Selected device (not connected)";
}
