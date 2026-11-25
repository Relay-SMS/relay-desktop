/**
 * The LARGE call popup (Call_answered.png): big avatar, name,
 * "Calling (555) 014-2343" — "Connected" once the person answers
 * — and the button row: mic, hangup (red), message (green),
 * speaker, plus the gear (top-right) for audio devices. Used for
 * both `outgoing` and `active`; only the status word changes.
 *
 * Frosted glass (rgba(255,255,255,0.10) + blur 30, radius 20) in
 * both themes, and draggable anywhere by click + drag so the user
 * can still message during a call. Portaled to #overlay-root (a
 * direct child of .app) — NEVER document.body: the theme colors
 * are custom properties scoped to .app[data-theme], so a body-level
 * portal would lose its colors entirely.
 *
 * Motion: every call popup slides DOWN from the top when it
 * appears and back UP when it goes away (300ms, `CALL_SLIDE_MS`
 * — the app's slide timing). The exit needs the popup to stay
 * mounted while it slides out, so App keeps the leaving popup
 * alive via `useClosingCallPopup` below (the `closing` prop
 * switches the CSS animation to the exit slide) instead of
 * unmounting it the moment the call state leaves. The drag hook
 * positions with left/top + the `translate` property, never
 * `transform`, so the slide keyframes (which animate `transform`)
 * compose with a dragged position instead of fighting it.
 *
 * The buttons route through the HFP bridge (`hfp.ts`): mute flips
 * the store only once the HFP command went through, and hangup
 * ends the UI only once the hangup went through — a failed command
 * leaves the popup up for a retry instead of pretending the call
 * ended, and shows a note saying so. Hangup works without
 * Bluetooth too (the sync link ends the call on the phone), so the
 * red button is always enabled; only the mute buttons disable
 * without HFP (there is no desktop audio to mute). After a failed
 * hangup the popup shows a close button next to the gear
 * (Kristin's filled close-circle icon) — it hides the popup only,
 * the call continues on the phone; otherwise no close button
 * renders and the gear stays in its current spot.
 * The message button navigates to the thread (App-owned) — it
 * disables when that thread is already open.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import {
  CALL_SLIDE_MS,
  callCloseButtonVisible,
  callStatusText,
  closingPopupKind,
  dismissedPopupKind,
  type CallParty,
  type CallSnapshot,
} from "../lib/calls";
import { prefersReducedMotion, useDialogExit } from "../lib/dialogExit";
import {
  hangupActiveCall,
  shouldShowHeadsetNote,
  toggleCallMicRemote,
  toggleCallSpeakerRemote,
} from "../lib/hfp";
import { Avatar } from "./Avatar";
import { CallDevicePicker } from "./CallDevicePicker";
import {
  ChatbubbleSolidIcon,
  CloseCircleFilledIcon,
  MicFilledIcon,
  MicOffIcon,
  PhoneHangupIcon,
  SettingsGearIcon,
  VolumeMuteIcon,
  VolumeOnIcon,
} from "./icons";
import "./CallPopup.css";

/**
 * Click + drag for a popup: pointer-down anywhere except on an
 * interactive element starts a drag; the popup is clamped inside
 * the viewport (at least 80px of it always stays visible, so it
 * can never be lost off-screen). The first drag pins the popup at
 * its current spot before moving it, so switching from the CSS
 * default position to explicit left/top doesn't jump it.
 * Shared with the incoming popup.
 */
export function useDraggablePopup() {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(
    null,
  );
  // Offset of the grab point from the popup's top-left corner.
  const grab = useRef<{ dx: number; dy: number } | null>(null);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Left button only; buttons, selects and friends keep their own
    // clicks — a drag must never start from them.
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (
      target.closest("button, a, input, select, textarea, [data-no-drag]")
    )
      return;
    const el = ref.current;
    if (el === null) return;
    const rect = el.getBoundingClientRect();
    grab.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    setPosition({ x: rect.left, y: rect.top });
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // Capture is best-effort — the drag still works without it.
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const held = grab.current;
    const el = ref.current;
    if (held === null || el === null) return;
    const width = el.offsetWidth;
    const minX = 80 - width;
    const maxX = window.innerWidth - 80;
    const maxY = window.innerHeight - 80;
    setPosition({
      x: Math.min(Math.max(e.clientX - held.dx, minX), maxX),
      y: Math.min(Math.max(e.clientY - held.dy, 0), maxY),
    });
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    grab.current = null;
    try {
      ref.current?.releasePointerCapture(e.pointerId);
    } catch {
      // Already released — nothing to do.
    }
  };

  // Null until the first drag: the CSS default position applies.
  // After that the popup sits at explicit coordinates (and the
  // centering `translate` is cleared).
  const style: CSSProperties | undefined =
    position === null
      ? undefined
      : { left: position.x, top: position.y, translate: "none" };

  return {
    ref,
    style,
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
  };
}

/**
 * The popup sliding out after its call state left — App renders it
 * (with `closing`) for one slide after the live popup unmounts, so
 * a call never snaps away: decline / accept slides the incoming
 * popup up, hangup / remote end slides the large popup up. The
 * snapshot is the one from BEFORE the transition, so the closing
 * popup still says "Connected" / shows the party while it leaves.
 *
 * One slot: a second transition inside the 300ms replaces the
 * first (its exit is cut short — rare, and the new popup matters
 * more). Under reduced motion there is no closing popup at all —
 * the live one just unmounts, matching the disabled CSS.
 *
 * The transition runs in a layout effect, not a plain effect: the
 * closing popup must mount in the same commit as the live popup's
 * unmount, or one painted frame shows neither and the popup
 * flickers.
 */
export function useClosingCallPopup(call: CallSnapshot): {
  kind: "incoming" | "active";
  snapshot: CallSnapshot;
} | null {
  const [closing, setClosing] = useState<{
    kind: "incoming" | "active";
    snapshot: CallSnapshot;
  } | null>(null);
  const prevRef = useRef(call);

  useLayoutEffect(() => {
    const prev = prevRef.current;
    prevRef.current = call;
    // A dismissed popup was already hidden — nothing on screen to
    // slide out, so no closing popup for any later transition
    // (including the call ending: a hidden popup must not pop back
    // in to slide away).
    if (prev.dismissed) return;
    const kind =
      closingPopupKind(prev.state, call.state) ??
      dismissedPopupKind(prev, call);
    if (kind === null || prefersReducedMotion()) return;
    setClosing({ kind, snapshot: prev });
  }, [call]);

  useEffect(() => {
    if (closing === null) return;
    const timer = window.setTimeout(
      () => setClosing(null),
      CALL_SLIDE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [closing]);

  return closing;
}

export function CallPopup({
  snapshot,
  hfpConnected,
  echoCancelled,
  closing = false,
  messageDisabled = false,
  onMessage,
  onDismiss,
}: {
  /** The call snapshot — rendered only for `outgoing` / `active`. */
  snapshot: CallSnapshot;
  /** Whether the Bluetooth HFP session is up — the mute buttons
   * disable without it (no desktop audio to mute). */
  hfpConnected: boolean;
  /** Whether echo cancellation is engaged for this call — the
   * headset note shows on a live call without it. */
  echoCancelled: boolean;
  /** The exit slide: the call state left, and this render is the
   * popup sliding up before App unmounts it (see
   * `useClosingCallPopup`). The popup takes no clicks while
   * closing, and an open device picker slides out with it. */
  closing?: boolean;
  /** Whether the party's thread is already open — the message
   * button disables then (App-owned, via `isPartyThreadOpen` in
   * `calls.ts`). */
  messageDisabled?: boolean;
  /** Open the party's thread (existing, or a fresh 1:1). App-owned. */
  onMessage: (party: CallParty) => void;
  /** Hide the popup only — the call continues on the phone
   * (App-owned, `dismissCall`). The close button that calls it
   * renders only after a failed hangup (see
   * `callCloseButtonVisible`); a closing popup takes no clicks, so
   * it never fires from the exit slide. */
  onDismiss: () => void;
}) {
  // All hooks before the early return below (React #310: a render
  // that returns early must still run every hook).
  const drag = useDraggablePopup();
  const [pickerOpen, setPickerOpen] = useState(false);
  // The picker's close plays its exit slide first (the standard
  // dialog exit pattern, at the call slide timing). The hook lives
  // here — not in the picker — so it outlives the picker's unmount:
  // the gear cancels any pending exit before reopening, or a close
  // requested a moment ago fires under the reopened picker.
  const {
    closing: pickerClosing,
    requestClose: closePicker,
    reset: resetPickerExit,
  } = useDialogExit(() => setPickerOpen(false), CALL_SLIDE_MS);
  // A failed hangup shows a note (the popup stays for a retry —
  // the call is still live on the phone) and reveals the close
  // button. The reason matters: a permission refusal names the
  // fix, anything else gets the generic retry note. One attempt's
  // note: a new call phase or a changed HFP session clears it, so
  // the retry starts fresh instead of showing a stale failure.
  const [hangupFailed, setHangupFailed] = useState<
    false | "generic" | "permission"
  >(false);
  useEffect(() => {
    setHangupFailed(false);
  }, [snapshot.state, hfpConnected]);

  const onHangup = async () => {
    const outcome = await hangupActiveCall();
    if (outcome === "ended") setHangupFailed(false);
    else if (outcome === "permission_denied")
      setHangupFailed("permission");
    else setHangupFailed("generic");
  };

  const party = snapshot.party;
  if (party === null) return null;

  return createPortal(
    <div
      ref={drag.ref}
      className={closing ? "call-popup closing" : "call-popup"}
      style={drag.style}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      role="dialog"
      aria-label={`Call with ${party.displayName}`}
    >
      <div className="call-popup-top-actions">
        <button
          type="button"
          className="call-popup-gear"
          onClick={() => {
            resetPickerExit();
            setPickerOpen(true);
          }}
          aria-label="Audio devices"
          title="Audio devices"
        >
          <SettingsGearIcon size={24} />
        </button>
        {/* The close button, next to the gear (Kristin's mockup):
            after a failed hangup only, as the way out of a popup
            whose hangup has nothing to end — hangup works without
            Bluetooth now, so the no-Bluetooth case no longer shows
            it. Hides the popup only; the call continues on the
            phone (the tooltip says so honestly), and the thread
            header's phone icon brings it back. The dismiss slides
            out through the same closing path as every other exit
            (`useClosingCallPopup` + `dismissedPopupKind`), never a
            snap. The incoming popup has no close button at all. */}
        {callCloseButtonVisible(snapshot, hangupFailed !== false) && (
          <button
            type="button"
            className="call-popup-close"
            onClick={onDismiss}
            aria-label="Hide this popup"
            title="Hide this popup — the call continues on your phone"
          >
            {/* Size 27, not 24: the close circle's glyph spans
                23.16 of its 29-unit viewBox (80%) while the gear
                spans 22.46 of 25 (90%), so at the same size prop
                the X renders visibly smaller than the gear. 27
                renders both glyphs at ~21.6px. */}
            <CloseCircleFilledIcon size={27} />
          </button>
        )}
      </div>
      <Avatar
        title={party.displayName}
        size={140}
        photoSrc={party.avatar?.src ?? null}
        photoPath={party.avatar?.path ?? null}
        photoVersion={party.avatar?.version ?? null}
      />
      <div className="call-popup-name">{party.displayName}</div>
      <div className="call-popup-status">{callStatusText(snapshot)}</div>
      {shouldShowHeadsetNote(
        snapshot.state,
        hfpConnected,
        echoCancelled,
      ) && (
        <div className="call-popup-note">
          Echo cancellation isn&apos;t available — a headset will sound
          best.
        </div>
      )}
      {hangupFailed !== false && (
        <div className="call-popup-note">
          {hangupFailed === "permission"
            ? "Allow Relay to answer phone calls on your phone"
            : "Couldn't end the call — try again or end it on your phone."}
        </div>
      )}
      <div className="call-popup-actions">
        <button
          type="button"
          className="call-btn"
          onClick={() => void toggleCallMicRemote()}
          disabled={!hfpConnected}
          aria-pressed={snapshot.micMuted}
          aria-label={
            snapshot.micMuted ? "Unmute microphone" : "Mute microphone"
          }
          title={
            hfpConnected
              ? snapshot.micMuted
                ? "Unmute microphone"
                : "Mute microphone"
              : "Bluetooth isn't connected"
          }
        >
          {snapshot.micMuted ? (
            <MicOffIcon size={24} />
          ) : (
            <MicFilledIcon size={24} />
          )}
        </button>
        <button
          type="button"
          className="call-btn call-btn-hangup"
          onClick={() => void onHangup()}
          aria-label="End call"
          title="End call"
        >
          <PhoneHangupIcon size={31} />
        </button>
        <button
          type="button"
          className="call-btn call-btn-message"
          onClick={() => onMessage(party)}
          disabled={messageDisabled}
          aria-label={`Message ${party.displayName}`}
          title={
            messageDisabled ? "Already in this conversation" : "Message"
          }
        >
          <ChatbubbleSolidIcon size={21} />
        </button>
        <button
          type="button"
          className="call-btn"
          onClick={() => void toggleCallSpeakerRemote()}
          disabled={!hfpConnected}
          aria-pressed={snapshot.speakerMuted}
          aria-label={snapshot.speakerMuted ? "Unmute speaker" : "Mute speaker"}
          title={
            hfpConnected
              ? snapshot.speakerMuted
                ? "Unmute speaker"
                : "Mute speaker"
              : "Bluetooth isn't connected"
          }
        >
          {snapshot.speakerMuted ? (
            <VolumeMuteIcon size={24} />
          ) : (
            <VolumeOnIcon size={24} />
          )}
        </button>
      </div>
      {pickerOpen && (
        <CallDevicePicker
          // The picker's own close, or the popup sliding out
          // underneath it (an open picker leaves with its call).
          closing={closing || pickerClosing}
          onClose={closePicker}
        />
      )}
    </div>,
    // Portal target is #overlay-root (a direct child of .app), NOT
    // document.body: every theme color is a custom property scoped
    // to .app[data-theme], so a body-level portal loses its
    // background, border and text colors entirely. Inside .app the
    // theme holds, and the popup is still outside the thread pane's
    // layer tree, so the scrolling message list can't paint over
    // it. The body fallback only guards a render without App (never
    // in the real app); createPortal would throw on a null
    // container.
    document.getElementById("overlay-root") ?? document.body,
  );
}
