/**
 * Voice recording panel (round 69, item 2): the live recorder that
 * replaces the old "recording is not available yet" stub.
 *
 * Tap the mic and recording starts at once (the mic is the record
 * button — like mobile's tap-to-record, not hold-to-record). The
 * panel shows the pulsing red dot, the live timer, Stop (stages the
 * clip in the composer — Enter sends it, the staged chip's × drops
 * it) and Cancel (discards it). It auto-stops at the cap
 * (`maxVoiceDurationMs`) and stages the clip then, too.
 *
 * The mic + encoder live in `VoiceCapture` (`voiceCapture.ts`);
 * the state transitions here go through the pure machine in
 * `voiceRecorder.ts`, so a late async callback (a stop that lands
 * after a cancel, a double Stop tap) can never wedge the panel.
 * Unmounting — switching threads mid-recording — cancels and
 * releases the mic.
 */
import { useEffect, useRef, useState } from "react";
import {
  formatDurationMs,
} from "../lib/audioWaveform";
import {
  VoiceCapture,
  isVoiceCaptureSupported,
} from "../lib/voiceCapture";
import {
  maxVoiceDurationMs,
  nextVoiceRecorderState,
  type VoiceRecorderState,
} from "../lib/voiceRecorder";

interface VoiceRecorderProps {
  /** Stage the finished clip in the composer (then close). */
  onStageVoice: (file: File, durationMs: number) => void;
  /** Close the panel (cancel, error dismiss, or staged). */
  onClose: () => void;
}

export function VoiceRecorder({ onStageVoice, onClose }: VoiceRecorderProps) {
  const [state, setState] = useState<VoiceRecorderState>({ status: "idle" });
  const [elapsedMs, setElapsedMs] = useState(0);
  const captureRef = useRef<VoiceCapture | null>(null);
  const startedAtRef = useRef(0);
  const stoppingRef = useRef(false);
  const onStageVoiceRef = useRef(onStageVoice);
  onStageVoiceRef.current = onStageVoice;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const dispatch = (event: Parameters<typeof nextVoiceRecorderState>[1]) => {
    setState((prev) => nextVoiceRecorderState(prev, event));
  };

  // Start capturing on mount: the mic tap IS the record tap.
  useEffect(() => {
    if (!isVoiceCaptureSupported()) {
      dispatch({
        type: "failed",
        message:
          "Voice recording isn't available on this device — the microphone couldn't be reached.",
      });
      return;
    }
    dispatch({ type: "request" });
    const capture = new VoiceCapture();
    captureRef.current = capture;
    let alive = true;
    capture
      .start()
      .then(() => {
        if (!alive) {
          capture.cancel();
          return;
        }
        startedAtRef.current = Date.now();
        dispatch({ type: "started", startedAtMs: Date.now() });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        dispatch({
          type: "failed",
          message:
            err instanceof Error
              ? err.message
              : "Microphone isn't available — check the microphone permission and try again.",
        });
      });
    return () => {
      alive = false;
      capture.cancel();
    };
    // Mount-only: one recording per panel open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStop = async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    const capture = captureRef.current;
    if (capture === null) return;
    dispatch({ type: "stop" });
    try {
      const clip = await capture.stop();
      onStageVoiceRef.current(clip.file, clip.durationMs);
      onCloseRef.current();
    } catch (err: unknown) {
      stoppingRef.current = false;
      dispatch({
        type: "failed",
        message:
          err instanceof Error
            ? err.message
            : "The recording couldn't be saved — try again.",
      });
    }
  };

  // Live timer while recording; the cap auto-stops (and stages).
  useEffect(() => {
    if (state.status !== "recording") return;
    const timer = window.setInterval(() => {
      const elapsed = Date.now() - startedAtRef.current;
      setElapsedMs(elapsed);
      if (elapsed >= maxVoiceDurationMs()) {
        void handleStop();
      }
    }, 250);
    return () => window.clearInterval(timer);
    // `handleStop` is ref-stable (refs only) — the status drives this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.status]);

  const handleCancel = () => {
    captureRef.current?.cancel();
    onClose();
  };

  if (state.status === "error") {
    return (
      <div className="voice-stub" role="status">
        <span className="voice-stub-text">{state.message}</span>
        <button
          type="button"
          className="voice-recorder-action"
          onClick={onClose}
        >
          Close
        </button>
      </div>
    );
  }

  const timerText = formatDurationMs(
    state.status === "recording" ? elapsedMs : 0,
  );
  return (
    <div className="voice-stub" role="status">
      <span className="voice-stub-dot" aria-hidden="true" />
      <span className="voice-recorder-timer" aria-label="Recording time">
        {timerText}
      </span>
      <span className="voice-stub-text">
        {state.status === "encoding"
          ? "Encoding…"
          : state.status === "requesting"
            ? "Waiting for the microphone…"
            : "Recording… Tap Stop when you're done."}
      </span>
      <button
        type="button"
        className="voice-recorder-stop"
        onClick={() => void handleStop()}
        disabled={state.status !== "recording"}
      >
        Stop
      </button>
      <button
        type="button"
        className="voice-recorder-action"
        onClick={handleCancel}
      >
        Cancel
      </button>
    </div>
  );
}
