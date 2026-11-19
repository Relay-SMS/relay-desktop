/**
 * Call audio devices: enumeration (via the `list_audio_devices`
 * Tauri command) + the selected mic/speaker store, shared by the
 * call popup's device picker and the Settings → Advanced audio
 * section.
 *
 * On a PipeWire/PulseAudio system the list comes from `pactl` —
 * the real input sources and output sinks, ids are PipeWire node
 * names — because the call itself routes via PipeWire, so the
 * dropdown and the call share one namespace: what you pick is what
 * the call uses. Elsewhere (macOS, Windows, bare ALSA) the list
 * comes from cpal (through rodio) and ids are cpal device names.
 * A stored pick from the older cpal namespace is migrated by
 * `migrateStoredSelection` (via the `resolve_audio_pick` command,
 * the same tiered matcher the call uses) the first time the list
 * loads — so it shows as the connected device instead of
 * stranding as "not connected".
 *
 * Selection is persisted in localStorage ("" = the system default
 * device). The selection ROUTES: `hfp.ts` subscribes to this store
 * and sends every change to the HFP session (`hfp_set_audio_devices`),
 * and re-sends it when a call becomes active — so a pick made in
 * either the call popup's picker or Settings → Advanced takes
 * effect at once.
 *
 * Everything is fail-soft: outside the desktop app (browser preview)
 * there is no bridge and enumeration returns empty lists; a failed
 * invoke or a malformed response does the same. A stored device id
 * that isn't in the current list (unplugged) is kept and shown as
 * "not connected" rather than silently dropped.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./link";
import { loadJson, saveJson } from "./prefs";

/** One input or output device, as the Rust side reports it. `id`
 * is a PipeWire node name on a PipeWire/PulseAudio system and a
 * cpal device name elsewhere — either way the stable pick value;
 * `name` is the display name (the PipeWire Description, or the
 * cpal name). */
export interface AudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface AudioDeviceList {
  inputs: AudioDevice[];
  outputs: AudioDevice[];
}

export const EMPTY_AUDIO_DEVICES: AudioDeviceList = {
  inputs: [],
  outputs: [],
};

const MIC_STORAGE_KEY = "relay.call.micId";
const SPEAKER_STORAGE_KEY = "relay.call.speakerId";

/** The selected devices. "" on either side means the system
 * default — the same as never having picked. */
export interface CallDeviceSelection {
  micId: string;
  speakerId: string;
}

/** The raw invoke result, validated — a malformed entry is skipped,
 * a malformed list becomes empty. */
function normalizeDevices(value: unknown): AudioDevice[] {
  if (!Array.isArray(value)) return [];
  const devices: AudioDevice[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, name, isDefault } = entry as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string") continue;
    devices.push({ id, name, isDefault: isDefault === true });
  }
  return devices;
}

/**
 * Enumerate the input/output devices. Outside the desktop app, or
 * when the invoke fails, both lists come back empty — the pickers
 * then offer only "System default".
 */
export async function listAudioDevices(): Promise<AudioDeviceList> {
  if (!isTauri()) return EMPTY_AUDIO_DEVICES;
  try {
    const result = (await invoke("list_audio_devices")) as {
      inputs?: unknown;
      outputs?: unknown;
    } | null;
    if (typeof result !== "object" || result === null)
      return EMPTY_AUDIO_DEVICES;
    return {
      inputs: normalizeDevices(result.inputs),
      outputs: normalizeDevices(result.outputs),
    };
  } catch {
    return EMPTY_AUDIO_DEVICES;
  }
}

/**
 * Dropdown options for a device list: "System default" first, then
 * the devices (the OS default marked). A selected id that isn't in
 * the list — the device was unplugged — stays as a "not connected"
 * option so the select never shows a blank value.
 */
export function audioDeviceOptions(
  devices: AudioDevice[],
  selectedId: string,
): { value: string; label: string }[] {
  const options: { value: string; label: string }[] = [
    { value: "", label: "System default" },
  ];
  for (const device of devices) {
    options.push({
      value: device.id,
      label: device.isDefault ? `${device.name} (Default)` : device.name,
    });
  }
  if (
    selectedId !== "" &&
    !devices.some((device) => device.id === selectedId)
  ) {
    options.push({
      value: selectedId,
      label: "Selected device (not connected)",
    });
  }
  return options;
}

function loadStoredId(key: string): string {
  const value = loadJson<unknown>(key, "");
  return typeof value === "string" ? value : "";
}

function readSelection(): CallDeviceSelection {
  return {
    micId: loadStoredId(MIC_STORAGE_KEY),
    speakerId: loadStoredId(SPEAKER_STORAGE_KEY),
  };
}

// The cached selection — lazily read from storage on first access,
// so `useSyncExternalStore` gets a stable reference until a change.
let cachedSelection: CallDeviceSelection | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function getSelection(): CallDeviceSelection {
  if (cachedSelection === null) cachedSelection = readSelection();
  return cachedSelection;
}

/** The external store behind `useCallDeviceSelection`. */
export const callDeviceStore = {
  getSnapshot: getSelection,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** Subscribe to the selected mic/speaker. */
export function useCallDeviceSelection(): CallDeviceSelection {
  return useSyncExternalStore(
    callDeviceStore.subscribe,
    callDeviceStore.getSnapshot,
  );
}

/** Pick the microphone ("" = system default). Persists + notifies. */
export function setSelectedMic(id: string): void {
  const current = getSelection();
  if (current.micId === id) return;
  cachedSelection = { ...current, micId: id };
  saveJson(MIC_STORAGE_KEY, id);
  emit();
}

/** Pick the speaker ("" = system default). Persists + notifies. */
export function setSelectedSpeaker(id: string): void {
  const current = getSelection();
  if (current.speakerId === id) return;
  cachedSelection = { ...current, speakerId: id };
  saveJson(SPEAKER_STORAGE_KEY, id);
  emit();
}

/**
 * Test-only: drop the cached selection so the next read re-reads
 * localStorage. Lets the persistence tests pre-populate storage
 * before the first access.
 */
export function resetCallDeviceSelectionCache(): void {
  cachedSelection = null;
}

/**
 * Resolve a stored pick from an older device namespace (a cpal
 * device name from before the PipeWire enumeration) to the
 * PipeWire node it means now — the Rust side runs the same tiered
 * matcher the call uses. `null` when it matches nothing or the
 * bridge is unavailable. Never throws.
 */
async function resolveAudioPick(
  id: string,
  input: boolean,
): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const resolved = await invoke<string | null>("resolve_audio_pick", {
      name: id,
      input,
    });
    return typeof resolved === "string" && resolved !== "" ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Migrate stored picks from an older device namespace: a pick that
 * isn't in the current list (a cpal name from before the PipeWire
 * enumeration) is resolved to the PipeWire node it means now and
 * adopted, so it shows as the connected device instead of
 * stranding as "not connected". A pick that matches nothing is
 * left alone — the device really is gone. Idempotent: an adopted
 * pick is in the list, so later loads no-op. Runs after the list
 * loads; the store notifications re-render the pickers (and
 * re-route the pick to the HFP session) with the adopted value.
 */
export async function migrateStoredSelection(
  list: AudioDeviceList,
): Promise<void> {
  const selection = getSelection();
  if (
    selection.micId !== "" &&
    !list.inputs.some((device) => device.id === selection.micId)
  ) {
    const resolved = await resolveAudioPick(selection.micId, true);
    if (resolved !== null) setSelectedMic(resolved);
  }
  if (
    selection.speakerId !== "" &&
    !list.outputs.some((device) => device.id === selection.speakerId)
  ) {
    const resolved = await resolveAudioPick(selection.speakerId, false);
    if (resolved !== null) setSelectedSpeaker(resolved);
  }
}

/**
 * Load the device list once (on mount). While loading, the lists
 * are empty and the pickers show only "System default". Once the
 * list lands, stored picks from an older namespace are migrated
 * (see `migrateStoredSelection`).
 */
export function useAudioDevices(): {
  devices: AudioDeviceList;
  loading: boolean;
} {
  const [devices, setDevices] = useState<AudioDeviceList>(
    EMPTY_AUDIO_DEVICES,
  );
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void listAudioDevices().then((list) => {
      if (!cancelled) {
        setDevices(list);
        setLoading(false);
        void migrateStoredSelection(list);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return { devices, loading };
}
