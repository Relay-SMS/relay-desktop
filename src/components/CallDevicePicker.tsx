/**
 * Audio device picker: a CENTERED popup with a microphone row and a
 * speakers row, each a dropdown to pick the device. Opens from the
 * gear on the large call popup; the selection is the same store the
 * Settings → Advanced audio section uses, so a pick in either place
 * shows in the other.
 *
 * Slides down from the top on open and back up on close (300ms,
 * the call slide — see CallPopup.css), like every call popup. The
 * close plays the exit first: the parent holds the picker mounted
 * with `closing` (via `useDialogExit`) and only then unmounts it.
 *
 * The pick routes at once: `hfp.ts` subscribes to the selection
 * store and sends every change to the HFP session
 * (`hfp_set_audio_devices`). Outside the desktop app (browser
 * preview) there are no devices to list and both rows offer only
 * "System default".
 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import {
  audioDeviceOptions,
  setSelectedMic,
  setSelectedSpeaker,
  useAudioDevices,
  useCallDeviceSelection,
} from "../lib/callDevices";
import { isTauri } from "../lib/link";
import "./CallPopup.css";

export function CallDevicePicker({
  closing = false,
  onClose,
}: {
  /** The exit slide — set while the picker slides up, before the
   * parent unmounts it. */
  closing?: boolean;
  onClose: () => void;
}) {
  const { devices, loading } = useAudioDevices();
  const selection = useCallDeviceSelection();

  // Escape closes, like the shared dialogs.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const micOptions = audioDeviceOptions(devices.inputs, selection.micId);
  const speakerOptions = audioDeviceOptions(
    devices.outputs,
    selection.speakerId,
  );

  return createPortal(
    <div
      className={`call-device-backdrop${closing ? " closing" : ""}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`call-device-card${closing ? " closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="Audio devices"
      >
        {/* The shared top-right X, like the other dialogs. */}
        <button
          type="button"
          className="dialog-close"
          onClick={onClose}
          aria-label="Close"
        >
          ×
        </button>
        <h2 className="call-device-title">Audio devices</h2>
        <div className="call-device-row">
          <label className="call-device-label" htmlFor="call-mic-select">
            Microphone
          </label>
          <select
            id="call-mic-select"
            className="call-device-select"
            value={selection.micId}
            onChange={(e) => setSelectedMic(e.currentTarget.value)}
          >
            {micOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="call-device-row">
          <label className="call-device-label" htmlFor="call-speaker-select">
            Speakers
          </label>
          <select
            id="call-speaker-select"
            className="call-device-select"
            value={selection.speakerId}
            onChange={(e) => setSelectedSpeaker(e.currentTarget.value)}
          >
            {speakerOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        {loading ? (
          <p className="call-device-note">Loading devices…</p>
        ) : !isTauri() ? (
          <p className="call-device-note">
            Audio devices are listed in the desktop app.
          </p>
        ) : (
          devices.inputs.length === 0 &&
          devices.outputs.length === 0 && (
            <p className="call-device-note">
              No audio devices found — using the system default.
            </p>
          )
        )}
        <div className="call-device-actions">
          <button
            type="button"
            className="call-device-done"
            onClick={onClose}
          >
            Done
          </button>
        </div>
      </div>
    </div>,
    // #overlay-root, not document.body — see CallPopup.tsx.
    document.getElementById("overlay-root") ?? document.body,
  );
}
