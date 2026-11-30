/**
 * Voice-message recording settings (round 71, item 20 — default to
 * better sound, with a compatibility switch and a length-limit
 * toggle, both under Settings → Sending).
 *
 * Both are DESKTOP-LOCAL (localStorage, never synced): each device
 * records with its own codec, and the phone has its own matching
 * toggles. Both default OFF:
 *
 * - Compatibility mode OFF = record in wideband AMR-WB (16 kHz),
 *   the default — clearer sound, what modern apps do. ON = record
 *   in the older narrowband AMR-NB (8 kHz) for carriers that reject
 *   wideband voice messages.
 * - Length limit OFF = record without a length limit (the MMS size
 *   cap still bounds what can be sent — an over-cap clip fails at
 *   send with a visible error, never a silent drop). ON = auto-stop
 *   at the cap, as before.
 *
 * The loaders are strict: only a stored JSON `true` counts as on —
 * a missing key, a corrupt value, or any non-boolean stored value
 * reads as OFF, so a bad write can never strand the recorder in a
 * mode the user didn't pick. `loadJson` alone would return the raw
 * parsed value, which is why this module wraps it.
 */
import { loadJson, saveJson } from "./prefs";

/** Settings → Sending → Voice compatibility mode. */
export const VOICE_COMPAT_MODE_STORAGE_KEY = "relay.voice.compatMode";
/** Settings → Sending → Limit voice message length. */
export const VOICE_LIMIT_LENGTH_STORAGE_KEY = "relay.voice.limitLength";

/** True only for a stored JSON `true` — everything else is OFF. */
function loadVoiceFlag(key: string): boolean {
  return loadJson<unknown>(key, false) === true;
}

/** True when voice records in AMR-NB (compatibility) instead of AMR-WB. */
export function loadVoiceCompatMode(): boolean {
  return loadVoiceFlag(VOICE_COMPAT_MODE_STORAGE_KEY);
}

export function saveVoiceCompatMode(value: boolean): void {
  saveJson(VOICE_COMPAT_MODE_STORAGE_KEY, value);
}

/** True when recordings auto-stop at the MMS size limit. */
export function loadVoiceLimitLength(): boolean {
  return loadVoiceFlag(VOICE_LIMIT_LENGTH_STORAGE_KEY);
}

export function saveVoiceLimitLength(value: boolean): void {
  saveJson(VOICE_LIMIT_LENGTH_STORAGE_KEY, value);
}
