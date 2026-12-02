import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { noteAttachmentId, readCachedFile } from "../lib/attachments";
import { decryptNoteBytes } from "../lib/notesCrypto";
import { voicePlayback, type ClipLoader } from "../lib/audioPlayback";
import {
  WAVE_BAR_COUNT,
  computePeaks,
  formatDurationMs,
} from "../lib/audioWaveform";
import type { SyncAttachment } from "../lib/types";
import { DownloadIcon, MicIcon, VoicePauseIcon, VoicePlayIcon } from "./icons";

/** Flat placeholder wave until the clip decodes (all bars at the floor). */
const PLACEHOLDER_PEAKS = computePeaks(new Float32Array(0));

interface VoicePlayerProps {
  attachment: SyncAttachment;
  /** The thread row's label ("Voice message · 0:04") — the error fallback. */
  label: string;
  /** Outgoing = white controls on the blue bubble; incoming = dark/white. */
  isOutgoing: boolean;
  /** Open the cached file in the system player (unplayable fallback). */
  onOpenInSystemViewer: () => void;
  /** Save a copy (App's `requestSave`); absent = no download icon. */
  onSave?: (attachment: SyncAttachment) => void;
}

/**
 * Mobile's `AudioMessageBubble` as a desktop mini-player: a circular
 * play disc on the left, the waveform in the middle, the duration at
 * the right — inside the thread's normal bubble, so the bubble itself
 * supplies the blue/grey background and the timestamp below.
 *
 * The waveform IS the progress: bars before the playhead are full
 * opacity, the rest sit at 30%. Tapping (or dragging) anywhere on it
 * seeks to that point and starts playing from there. Only one clip
 * plays at a time — the shared `voicePlayback` controller stops the
 * current clip when another starts.
 *
 * Mounts only once the bytes are downloaded (the parent gates on
 * `localPath`); the decode runs in the background on mount so the
 * wave is drawn before the first tap. A clip that decodes no way
 * falls back to the file row (row tap opens the system player). Unmounting
 * (windowing, conversation switch) stops playback via `release`.
 */
export function VoicePlayer({
  attachment,
  label,
  isOutgoing,
  onOpenInSystemViewer,
  onSave,
}: VoicePlayerProps) {
  // Round 36: a note clip's playback id is namespaced (`note:<id>`)
  // — the MMS and note id spaces collide, and the shared controller
  // keys on the id. Its cached bytes are the envelope, so the load
  // decrypts after the read.
  const attachmentId = attachment.isNote
    ? noteAttachmentId(attachment.id)
    : attachment.id;
  const localPath = attachment.localPath;
  const snapshot = useSyncExternalStore(
    voicePlayback.subscribe,
    () => voicePlayback.getSnapshot(attachmentId),
  );

  const load = useCallback<ClipLoader>(async () => {
    if (localPath === null) {
      throw new Error("voice clip not downloaded yet");
    }
    const bytes = await readCachedFile(localPath);
    return {
      bytes: attachment.isNote
        ? await decryptNoteBytes(bytes)
        : bytes,
      mimeType: attachment.mimeType,
      durationMs: attachment.durationMs ?? undefined,
    };
  }, [
    localPath,
    attachment.mimeType,
    attachment.durationMs,
    attachment.isNote,
  ]);

  // Decode on mount (background); stop playback on unmount.
  useEffect(() => {
    voicePlayback.prepare(attachmentId, load);
    return () => {
      voicePlayback.release(attachmentId);
    };
  }, [attachmentId, load]);

  const draggingRef = useRef(false);

  // The total is the phone's duration when the sync metadata has
  // one — authoritative (the phone plays the same file); the decoded
  // duration is the fallback. The controller pads the decoded audio
  // to the metadata duration, so the progress and the seek stay
  // consistent with this total.
  const totalMs =
    (attachment.durationMs ?? 0) > 0
      ? (attachment.durationMs as number)
      : snapshot.durationMs;
  const progressFraction =
    totalMs > 0 ? snapshot.positionMs / totalMs : 0;
  // Mobile shows the live time only while playing; paused, finished
  // and idle all show the total.
  const displayedMs =
    snapshot.isPlaying && snapshot.positionMs > 0
      ? snapshot.positionMs
      : totalMs;
  const peaks = snapshot.peaks ?? PLACEHOLDER_PEAKS;

  const seekFromClientX = (clientX: number, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || totalMs <= 0) return;
    const fraction = Math.min(
      Math.max((clientX - rect.left) / rect.width, 0),
      1,
    );
    voicePlayback.seekToFraction(attachmentId, load, fraction);
  };

  const seekByMs = (deltaMs: number) => {
    if (totalMs <= 0) return;
    const target = Math.min(
      Math.max(snapshot.positionMs + deltaMs, 0),
      totalMs,
    );
    voicePlayback.seekToFraction(attachmentId, load, target / totalMs);
  };

  // Unplayable bytes (corrupt file, unknown codec): the honest
  // fallback is the file row — the system player may still open
  // it. Same layout as the thread file row: mic icon + label,
  // download icon at the right; the row tap opens, no "Open"
  // pill. No size line — the label already carries the duration
  // ("Voice message · 0:04").
  if (snapshot.status === "error") {
    return (
      <div
        className="sync-attachment sync-file-row"
        role="button"
        tabIndex={0}
        title={`Open ${label}`}
        aria-label={`Open ${label}`}
        onClick={(e) => {
          e.stopPropagation();
          onOpenInSystemViewer();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            onOpenInSystemViewer();
          }
        }}
      >
        <span className="sync-file-main">
          <span className="sync-file-head">
            <MicIcon size={20} />
            <span className="sync-attachment-label">{label}</span>
          </span>
        </span>
        {onSave && (
          <button
            type="button"
            className="sync-file-download"
            aria-label={`Download ${label}`}
            title="Download"
            onClick={(e) => {
              e.stopPropagation();
              onSave(attachment);
            }}
          >
            <DownloadIcon size={20} />
          </button>
        )}
      </div>
    );
  }

  const loading = snapshot.status === "loading";
  return (
    <div
      className={`voice-player${isOutgoing ? " outgoing" : ""}`}
      onClick={(e) => {
        // A tap on the player must not open the bubble menu.
        e.stopPropagation();
      }}
    >
      <button
        type="button"
        className="voice-play-button"
        onClick={() => voicePlayback.toggle(attachmentId, load)}
        aria-label={
          snapshot.isPlaying ? "Pause voice message" : "Play voice message"
        }
        title={snapshot.isPlaying ? "Pause" : "Play"}
      >
        {loading ? (
          <span className="voice-loading-spinner" aria-hidden="true" />
        ) : snapshot.isPlaying ? (
          <VoicePauseIcon size={48} />
        ) : (
          <VoicePlayIcon size={48} />
        )}
      </button>
      <div
        className="voice-waveform"
        role="slider"
        aria-label="Voice message progress — drag to seek"
        aria-valuemin={0}
        aria-valuemax={totalMs}
        aria-valuenow={snapshot.positionMs}
        aria-valuetext={`${formatDurationMs(snapshot.positionMs)} of ${formatDurationMs(totalMs)}`}
        tabIndex={0}
        onPointerDown={(e) => {
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          seekFromClientX(e.clientX, e.currentTarget);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) {
            seekFromClientX(e.clientX, e.currentTarget);
          }
        }}
        onPointerUp={() => {
          draggingRef.current = false;
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") {
            e.preventDefault();
            seekByMs(5000);
          } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            seekByMs(-5000);
          } else if (e.key === "Home") {
            e.preventDefault();
            voicePlayback.seekToFraction(attachmentId, load, 0);
          } else if (e.key === "End") {
            e.preventDefault();
            voicePlayback.seekToFraction(attachmentId, load, 1);
          }
        }}
      >
        {peaks.slice(0, WAVE_BAR_COUNT).map((peak, i) => (
          <span
            key={i}
            className={`voice-bar${(i + 0.5) / WAVE_BAR_COUNT <= progressFraction ? " played" : ""}`}
            style={{ height: `${Math.round(peak * 100)}%` }}
          />
        ))}
      </div>
      {/* Fixed-width duration (mobile's invisible-copy trick): the
          total sizes the box, the live time draws right-aligned on
          top — ticking and seeking never push the waveform around. */}
      <span className="voice-duration">
        <span className="voice-duration-sizer" aria-hidden="true">
          {formatDurationMs(totalMs)}
        </span>
        <span className="voice-duration-value">
          {formatDurationMs(displayedMs)}
        </span>
      </span>
    </div>
  );
}
