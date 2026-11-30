/**
 * The SMALL incoming-call popup (incoming_call.png): avatar, name,
 * "Incoming call", red decline + green accept. Sits at the top of
 * the thread pane; accept → active ("Connected", the large popup
 * takes over), decline → ended → idle.
 *
 * Answering goes over Bluetooth HFP (`hfp.ts`) — without the HFP
 * session there is no audio path, so the green button disables and
 * the note says so honestly. Declining does NOT need Bluetooth:
 * without HFP it goes over the sync link instead (the phone ends
 * the call itself — `declineIncomingCall` in `hfp.ts`, the same
 * round-51 fallback as the large popup's hangup), so the red
 * button stays enabled and the popup dismisses when the call ends
 * either way.
 *
 * Frosted glass (rgba(255,255,255,0.10) + blur 30, radius 20) in
 * both themes, like the large popup — and draggable too, for
 * consistency (the coordinator's call: either popup can cover the
 * thread, so either can be moved out of the way). Portaled to
 * #overlay-root, never document.body (see CallPopup.tsx).
 */
import { createPortal } from "react-dom";
import type { CallSnapshot } from "../lib/calls";
import {
  answerIncomingCall,
  declineIncomingCall,
} from "../lib/hfp";
import { Avatar } from "./Avatar";
import { useDraggablePopup } from "./CallPopup";
import {
  BluetoothUnavailableIcon,
  PhoneHangupIcon,
  PhoneSolidIcon,
} from "./icons";
import "./CallPopup.css";

export function IncomingCallPopup({
  snapshot,
  hfpConnected,
  closing = false,
}: {
  /** The call snapshot — rendered only for `incoming`. */
  snapshot: CallSnapshot;
  /** Whether the Bluetooth HFP session is up — only Accept
   * disables without it (answering needs the audio path); Decline
   * falls back to the sync link (see the header note). */
  hfpConnected: boolean;
  /** The exit slide: the call state left (accepted or declined),
   * and this render is the popup sliding up before App unmounts
   * it (see `useClosingCallPopup`). Takes no clicks while
   * closing. */
  closing?: boolean;
}) {
  // All hooks before the early return below (React #310).
  const drag = useDraggablePopup();

  const party = snapshot.party;
  if (party === null) return null;

  return createPortal(
    <div
      ref={drag.ref}
      className={`incoming-call-popup${hfpConnected ? "" : " no-hfp"}${closing ? " closing" : ""}`}
      style={drag.style}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      role="dialog"
      aria-label={`Incoming call from ${party.displayName}`}
    >
      <Avatar
        title={party.displayName}
        size={56}
        photoSrc={party.avatar?.src ?? null}
        photoPath={party.avatar?.path ?? null}
        photoVersion={party.avatar?.version ?? null}
      />
      <div className="incoming-call-text">
        <span className="incoming-call-name">{party.displayName}</span>
        <span className="incoming-call-label">Incoming call</span>
      </div>
      {/* With no Bluetooth the note gets its own section — the
          unavailable icon + the two-line note — between the name
          and the buttons (the mockup), instead of sitting under
          the name in the text column. Only answering needs
          Bluetooth: declining works here over the sync link. */}
      {!hfpConnected && (
        <div className="incoming-call-bluetooth">
          <BluetoothUnavailableIcon size={24} />
          <span className="incoming-call-note">
            Bluetooth isn&apos;t connected –
            <br />
            you can decline here, or answer on your phone
          </span>
        </div>
      )}
      <div className="incoming-call-actions">
        <button
          type="button"
          className="call-btn call-btn-small call-btn-decline"
          onClick={() => void declineIncomingCall()}
          aria-label="Decline call"
          title="Decline"
        >
          <PhoneHangupIcon size={31} />
        </button>
        <button
          type="button"
          className="call-btn call-btn-small call-btn-accept"
          onClick={() => void answerIncomingCall()}
          disabled={!hfpConnected}
          aria-label="Accept call"
          title={hfpConnected ? "Accept" : "Bluetooth isn't connected"}
        >
          <PhoneSolidIcon size={20} />
        </button>
      </div>
    </div>,
    // #overlay-root, not document.body — see CallPopup.tsx.
    document.getElementById("overlay-root") ?? document.body,
  );
}
