/**
 * Call state machine + store (calls UI round, wired to the live
 * triggers in the live-audio round).
 *
 * The triggers are real now: `incoming_call` / `call_state` /
 * `dial_result` / `end_call_result` frames arrive over the Wi-Fi
 * sync link (handled in `sync.ts`), and the Bluetooth HFP session
 * reports its own call state (`hfp.ts`). Both drive this store, and both can say the same
 * thing twice — the reducer no-ops every action that doesn't apply
 * to the current state, so duplicate accepts / connects / ends are
 * harmless and no call site needs to guard first.
 *
 * The states:
 *
 *   idle → incoming → active → ended → idle
 *   idle → outgoing → active → ended → idle
 *
 * `ended` is transient: the store auto-resets to `idle` after
 * `CALL_ENDED_MS`, so a hung-up call clears on its own. The timer
 * is cancelled whenever the state leaves `ended` (a reset, or a
 * new call starting), so a stale timer can never clobber a new
 * call — or cut short a later call's `ended`.
 *
 * No call waiting: starting a call while one is already
 * incoming/outgoing/active is a no-op — the second call is dropped
 * until the first ends. Mutes reset on every new call and on reset.
 *
 * The reducer is pure (unit-tested in `tests/calls.test.ts`); the
 * module-level store wraps it with a subscribe/notify pair for
 * `useSyncExternalStore`. Dispatchers import the action helpers
 * directly (the sync engine, the HFP bridge, the popups); App
 * subscribes once and mounts the popups from the snapshot.
 *
 * The ringtone: entering `incoming` / `outgoing` starts the
 * synthesized ring (Rust, `src-tauri/src/ringtone.rs` — no audio
 * file), and every exit — accept / connect (→ active), decline /
 * hangup / remote-end (→ ended) — stops it. The trigger lives in
 * `dispatch`, so the reducer's no-op rule gives exactly-once start
 * for free (a repeat incoming frame never reaches the trigger) and
 * no exit path can leave the ring playing. Fire-and-forget: a
 * failed invoke must never break the call UI.
 *
 * Dismiss: hangup works without Bluetooth now (the sync link ends
 * the call on the phone — see `requestEndCallViaSync` below), so
 * the large popup's close button shows only after a failed hangup
 * — the way out of a popup whose hangup has nothing to end (a call
 * that never connected, or a phone that refused the end). The
 * button hides the popup only — the call continues on the phone —
 * by setting `dismissed` on the snapshot; the popups render only
 * while `!dismissed`. Dismissing also stops the ringtone.
 * `dismissed` survives accept / connect (the whole call stays
 * hidden) and clears on a new call, on reset, and on `undismiss`
 * — the thread header's phone icon brings a dismissed call's popup
 * back (so a dismissed call can still be hung up from the popup on
 * retry). Undismiss restores the popup only, never the ringtone: a
 * dismissed call stays silent. Only the large popup has a close
 * button — the incoming popup goes away on its own once the caller
 * stops or the call is answered, and a close button there would
 * look wrong.
 */
import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { endCallRequest } from "./link";
import { formatPhoneNumberForDisplay } from "./phoneFormat";
import type { AvatarSource } from "./types";

/** The call lifecycle. `ended` is transient (see the header note). */
export type CallState =
  | "idle"
  | "incoming"
  | "outgoing"
  | "active"
  | "ended";

/** The other party. `conversationId` is null when there is no 1:1
 * thread yet (a contact picked with no conversation) — the message
 * button creates one then. `avatar` is the cached contact photo,
 * null when there is none. */
export interface CallParty {
  conversationId: string | null;
  displayName: string;
  phoneNumber: string;
  avatar: AvatarSource | null;
}

/** The whole call UI state, as one snapshot. */
export interface CallSnapshot {
  state: CallState;
  /** Null in `idle` (and after a reset). */
  party: CallParty | null;
  /** Which way the call went — set on `incoming`/`outgoing`, null in
   * `idle`. The sync engine needs it: the phone reports no number
   * for outgoing calls, so an empty-number `call_state` frame
   * belongs to the on-screen call only when we dialed it (see
   * `SyncEngine.callIsFor`). */
  direction: "incoming" | "outgoing" | null;
  /** Mic mute — the store flips at once; `hfp.ts` routes it to the
   * HFP session (see `toggleCallMicRemote`). */
  micMuted: boolean;
  /** Speaker mute — same, via `toggleCallSpeakerRemote`. */
  speakerMuted: boolean;
  /** The popup was hidden with the close button — the call is still
   * live on the phone, only the popup is gone. Set by `dismiss`
   * from any live state, preserved by accept / connected, cleared
   * by a new call, by reset, and by `undismiss` (the phone icon
   * bringing the popup back). The popups render only while this
   * is false (see `dismissCall`). */
  dismissed: boolean;
}

export const INITIAL_CALL_SNAPSHOT: CallSnapshot = {
  state: "idle",
  party: null,
  direction: null,
  micMuted: false,
  speakerMuted: false,
  dismissed: false,
};

export type CallAction =
  | { type: "incoming"; party: CallParty }
  | { type: "outgoing"; party: CallParty }
  | { type: "accept" }
  | { type: "connected" }
  | { type: "decline" }
  | { type: "hangup" }
  | { type: "remote-end" }
  | { type: "toggle-mic" }
  | { type: "toggle-speaker" }
  | { type: "dismiss" }
  | { type: "undismiss" }
  | { type: "reset" };

/**
 * Pure transitions. An action that doesn't apply to the current
 * state returns the state unchanged (same reference) — callers can
 * dispatch freely without checking first.
 */
export function callReducer(
  state: CallSnapshot,
  action: CallAction,
): CallSnapshot {
  switch (action.type) {
    case "incoming":
    case "outgoing":
      // A new call only starts from idle — or from `ended`, when the
      // previous call's auto-reset hasn't fired yet. While a call is
      // live the new one is dropped (no call waiting this round).
      if (state.state !== "idle" && state.state !== "ended") return state;
      return {
        state: action.type,
        party: action.party,
        direction: action.type,
        micMuted: false,
        speakerMuted: false,
        // A new call shows its popup again, even when the previous
        // call was dismissed.
        dismissed: false,
      };
    case "accept":
      if (state.state !== "incoming") return state;
      return { ...state, state: "active" };
    case "connected":
      // A call connected — from either side: an accepted incoming
      // call, or an outgoing call the other person picked up. The
      // Wi-Fi `call_state` and the HFP `hfp-call-state` events can
      // both report it (and each can repeat): every repeat no-ops
      // here, so neither source needs to dedupe.
      if (state.state !== "incoming" && state.state !== "outgoing")
        return state;
      return { ...state, state: "active" };
    case "decline":
      if (state.state !== "incoming") return state;
      return { ...state, state: "ended" };
    case "hangup":
      if (state.state !== "outgoing" && state.state !== "active")
        return state;
      return { ...state, state: "ended" };
    case "remote-end":
      // The call ended from the other side (or the phone ended it):
      // the Wi-Fi `call_state: ended` frame, the HFP `ended` event,
      // or a hub change. Applies from every live state — a caller
      // hanging up while the popup still shows `incoming` ends it
      // too. Repeats no-op, like `connected` above.
      if (
        state.state !== "incoming" &&
        state.state !== "outgoing" &&
        state.state !== "active"
      )
        return state;
      return { ...state, state: "ended" };
    case "toggle-mic":
      if (state.state !== "outgoing" && state.state !== "active")
        return state;
      return { ...state, micMuted: !state.micMuted };
    case "toggle-speaker":
      if (state.state !== "outgoing" && state.state !== "active")
        return state;
      return { ...state, speakerMuted: !state.speakerMuted };
    case "dismiss":
      // Hide the popup only — the call itself is untouched (it
      // continues on the phone). From any live state; a repeat
      // dismiss no-ops, like every inapplicable action. Accept /
      // connected spread the snapshot, so a dismissed call stays
      // dismissed when it connects.
      if (
        state.dismissed ||
        (state.state !== "incoming" &&
          state.state !== "outgoing" &&
          state.state !== "active")
      )
        return state;
      return { ...state, dismissed: true };
    case "undismiss":
      // Bring a dismissed call's popup back (the thread header's
      // phone icon) — from any dismissed live state; a repeat
      // undismiss no-ops, like every inapplicable action. Changes
      // no call state, so the ringtone stays as it is: a dismissed
      // call was silenced on dismiss and stays silent.
      if (
        !state.dismissed ||
        (state.state !== "incoming" &&
          state.state !== "outgoing" &&
          state.state !== "active")
      )
        return state;
      return { ...state, dismissed: false };
    case "reset":
      if (state.state !== "ended") return state;
      return INITIAL_CALL_SNAPSHOT;
  }
}

/**
 * The popup's status line. Outgoing shows "Calling (555)
 * 014-2343"; once the person answers the word becomes "Connected"
 * and the number stays. The number is formatted the way the phone
 * formats it (NANP only — other numbers show as typed).
 */
export function callStatusText(snapshot: CallSnapshot): string {
  switch (snapshot.state) {
    case "idle":
      return "";
    case "incoming":
      return "Incoming call";
    case "outgoing":
      return `Calling ${formatPhoneNumberForDisplay(snapshot.party?.phoneNumber ?? "")}`;
    case "active":
      return `Connected ${formatPhoneNumberForDisplay(snapshot.party?.phoneNumber ?? "")}`;
    case "ended":
      return "Call ended";
  }
}

/**
 * Whether the call party's 1:1 thread is the conversation already
 * open in the thread pane — the large popup's message button
 * disables then (navigating to the thread you're already in is a
 * visible no-op). False when there is no thread yet for the party
 * (`conversationId` null) — the button opens a fresh 1:1 then,
 * which is real work — and false when no conversation is open.
 */
export function isPartyThreadOpen(
  party: CallParty | null,
  openConversationId: string | null,
): boolean {
  return (
    party !== null &&
    party.conversationId !== null &&
    party.conversationId === openConversationId
  );
}

/** How long `ended` lingers before the store resets to `idle`. */
export const CALL_ENDED_MS = 900;

/**
 * How long a call popup's slide takes (enter and exit — the CSS
 * `call-slide-in` / `call-slide-out` keyframes match this). The
 * exit fits inside the `ended` window above with room to spare,
 * so a hung-up popup finishes sliding out before the store
 * resets. The closing-popup hook (`useClosingCallPopup`) and the
 * pickers' exit timers all use this one value.
 */
export const CALL_SLIDE_MS = 300;

/**
 * Which popup (if any) plays its exit slide when the call state
 * moves from `prev` to `next`. The leaving popup stays mounted
 * for `CALL_SLIDE_MS` with the `closing` class (see
 * `useClosingCallPopup`) instead of vanishing: incoming slides
 * out on accept (→ active) as well as on decline (→ ended), and
 * the large popup slides out when its call ends. No-op
 * transitions (mute toggles, same-state repeats) close nothing.
 */
export function closingPopupKind(
  prev: CallState,
  next: CallState,
): "incoming" | "active" | null {
  if (prev === "incoming" && next !== "incoming") return "incoming";
  if (
    (prev === "outgoing" || prev === "active") &&
    next !== "outgoing" &&
    next !== "active"
  )
    return "active";
  return null;
}

/**
 * Which popup (if any) plays its exit slide when a dismiss lands.
 * Dismiss changes no state — only the `dismissed` flag flips — so
 * `closingPopupKind` sees nothing; this is the dismiss half of the
 * same decision, checked alongside it in `useClosingCallPopup`.
 * Only a false → true flip in a live state closes a popup; a
 * repeat dismiss (already dismissed) closes nothing, and a flip
 * outside a live state is not a popup at all.
 */
export function dismissedPopupKind(
  prev: CallSnapshot,
  next: CallSnapshot,
): "incoming" | "active" | null {
  if (prev.dismissed || !next.dismissed) return null;
  if (prev.state === "incoming") return "incoming";
  if (prev.state === "outgoing" || prev.state === "active")
    return "active";
  return null;
}

/**
 * Whether the large popup shows its close button: while the large
 * popup is live (outgoing / active) and not dismissed, and only
 * after a failed hangup — the way out of a popup whose hangup has
 * nothing to end (a call that never connected, or a phone that
 * refused the end). Hangup works without Bluetooth now (the sync
 * link ends the call on the phone), so the no-Bluetooth case no
 * longer shows it. The button hides the popup only; the phone
 * icon brings it back (see `undismiss`), so a dismissed call can
 * still be hung up from the popup on retry. The incoming popup
 * never has one (it goes away on its own once the caller stops or
 * the call is answered). The gear stays right-aligned in its
 * current spot when the close button is absent (see
 * `CallPopup.css`).
 */
export function callCloseButtonVisible(
  snapshot: CallSnapshot,
  hangupFailed = false,
): boolean {
  return (
    hangupFailed &&
    !snapshot.dismissed &&
    (snapshot.state === "outgoing" || snapshot.state === "active")
  );
}

let snapshot: CallSnapshot = INITIAL_CALL_SNAPSHOT;
const listeners = new Set<() => void>();
/**
 * The pending `ended` → `idle` auto-reset, if any. Cancelled
 * whenever the state leaves `ended` (a reset, or a new call
 * starting from `ended`) — otherwise a stale timer from an old call
 * could fire during a LATER call's `ended` and reset it early.
 */
let resetTimer: ReturnType<typeof setTimeout> | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

/**
 * The call ringtone (synthesized in Rust — see
 * `src-tauri/src/ringtone.rs`, no audio file). Fire-and-forget:
 * the invoke runs on a state transition, and a failure (no audio
 * device, no bridge in tests) must never break the call UI, so
 * the rejection is swallowed. Incoming calls only: an outgoing
 * dial plays NO desktop ringback — the phone's own dialing tone
 * comes through over Bluetooth, and the desktop's didn't match
 * it (the switch from ours to the phone's sounded wrong).
 */
function startRingtone(): void {
  void invoke("start_ringtone").catch(() => {});
}

function stopRingtone(): void {
  void invoke("stop_ringtone").catch(() => {});
}

/**
 * Sync the ringtone with a state change: start on entering
 * `incoming`, stop on leaving it. Outgoing dials ring nothing
 * (see above). Mute toggles change no state, so they neither
 * start nor stop the ring; the `ended` → `idle` reset needs no
 * stop (the ring already stopped on entering `ended`). Called
 * only from `dispatch`, after the reducer's no-op check — a
 * repeat incoming frame for the same call never reaches here,
 * so the ring starts exactly once.
 */
function syncRingtone(prev: CallState, next: CallState): void {
  if (prev === next) return;
  if (prev === "incoming") stopRingtone();
  if (next === "incoming") startRingtone();
}

function dispatch(action: CallAction): void {
  const prev = snapshot;
  const next = callReducer(snapshot, action);
  if (next === snapshot) return;
  snapshot = next;
  syncRingtone(prev.state, next.state);
  // Dismiss changes no state, so `syncRingtone` above sees no
  // transition — stop the ring explicitly: a dismissed call must
  // not keep ringing on the desktop. Outgoing dials ring nothing,
  // so only an incoming dismiss stops anything.
  if (action.type === "dismiss" && prev.state === "incoming")
    stopRingtone();
  emit();
  if (next.state === "ended") {
    // A new `ended` replaces any pending reset (there can only be
    // one live timer — the else branch below cancels it on every
    // exit from `ended` — but clear defensively anyway).
    if (resetTimer !== null) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      resetTimer = null;
      dispatch({ type: "reset" });
    }, CALL_ENDED_MS);
  } else if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
}

/** The external store behind `useCallState`. */
export const callStore = {
  getSnapshot: (): CallSnapshot => snapshot,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** Subscribe to the call snapshot (re-renders on every transition). */
export function useCallState(): CallSnapshot {
  return useSyncExternalStore(callStore.subscribe, callStore.getSnapshot);
}

/** An incoming call arrived over the sync link (see `sync.ts`).
 * No-op while another call is live. */
export function startIncomingCall(party: CallParty): void {
  dispatch({ type: "incoming", party });
}

/** Start calling someone (the engine's `dialCall` — the dial itself
 * goes over the sync link / HFP from there). No-op while another
 * call is live. */
export function startOutgoingCall(party: CallParty): void {
  dispatch({ type: "outgoing", party });
}

/** Accept the incoming call → active ("Connected"). The HFP answer
 * itself happens in `hfp.ts` (`answerIncomingCall`); this is the
 * store half, also used when the Wi-Fi / HFP active confirmations
 * arrive for an already-accepted call (via `connectCall`). */
export function acceptCall(): void {
  dispatch({ type: "accept" });
}

/** A live call connected (incoming or outgoing) → active. Called
 * for the Wi-Fi `call_state: active` frame and the HFP `active`
 * event alike; repeats are no-ops. */
export function connectCall(): void {
  dispatch({ type: "connected" });
}

/** Decline the incoming call → ended → idle. The HFP hangup itself
 * happens in `hfp.ts` (`declineIncomingCall`). */
export function declineCall(): void {
  dispatch({ type: "decline" });
}

/** End an outgoing or active call → ended → idle. The end itself
 * happens in `hfp.ts` (`hangupActiveCall` — HFP when connected,
 * the sync link otherwise). */
export function hangupCall(): void {
  dispatch({ type: "hangup" });
}

/** The call ended from the other side (or the phone ended it) →
 * ended → idle. Called for the Wi-Fi `call_state: ended` frame,
 * the HFP `ended` event, and a hub change; repeats are no-ops. */
export function remoteEndCall(): void {
  dispatch({ type: "remote-end" });
}

/** Flip the mic mute (the store half — `hfp.ts` routes it). */
export function toggleCallMic(): void {
  dispatch({ type: "toggle-mic" });
}

/** Flip the speaker mute (the store half — `hfp.ts` routes it). */
export function toggleCallSpeaker(): void {
  dispatch({ type: "toggle-speaker" });
}

/**
 * Hide the popup for the live call — the call itself is untouched
 * and continues on the phone. The large popup's close button
 * (after a failed hangup only — see `callCloseButtonVisible`).
 * Stops the ringtone; the popup stays hidden if the call connects
 * afterwards, and a new call shows its popup again.
 */
export function dismissCall(): void {
  dispatch({ type: "dismiss" });
}

/**
 * Bring a dismissed call's popup back (the thread header's phone
 * icon, or the contact picker's call button, while a call is live
 * and hidden). Restores the popup only — never the ringtone, and
 * never a dial: the call is already live on the phone.
 */
export function showCall(): void {
  dispatch({ type: "undismiss" });
}

/**
 * Reset an ended call to idle now, instead of waiting for the
 * store's timer (the timer does this on its own in the app). Only
 * fires from `ended` — a no-op anywhere else.
 */
export function resetCall(): void {
  dispatch({ type: "reset" });
}

// ---------------------------------------------------------------------------
// Sync hangup: ending the call over the Wi-Fi link when Bluetooth
// HFP isn't connected. The phone ends it itself
// (`TelecomManager.endCall`) and answers with `end_call_result`
// (see `onEndCallResult` in `sync.ts`). This module owns the
// pending-request seam — it is the shared seam between the HFP
// bridge (which must not import `sync.ts`: `sync.ts` imports it)
// and the sync engine (which already imports this module).
// ---------------------------------------------------------------------------

/** How long to wait for the phone's `end_call_result` before the
 * hangup counts as failed. The phone answers every frame it
 * receives — a missing answer means the reply was lost, not that
 * the phone is slow (same reasoning as the dial comment in
 * `sync.ts`). */
export const END_CALL_TIMEOUT_MS = 10_000;

/**
 * The outcome of a sync hangup: `ended` (the phone ended the
 * call), `no_call` (nothing was live to end — the desired
 * end-state already), `permission_denied` (the phone refused:
 * Relay may not answer phone calls there), `failed` (anything
 * else — the send failed, the answer was lost, or the phone
 * refused for another reason).
 */
export type EndCallOutcome =
  | "ended"
  | "failed"
  | "permission_denied"
  | "no_call";

/**
 * The in-flight sync hangup, if any — single-flight: one call at
 * a time means one pending end, and a second request while one is
 * pending returns the same promise instead of sending a second
 * frame.
 */
let pendingEndCall: {
  promise: Promise<EndCallOutcome>;
  resolve: (outcome: EndCallOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

/**
 * End the current call over the sync link and await the phone's
 * answer — UNLIKE dial (fire-and-forget + toast), hangup must
 * await, because the popup stays up for a retry on refusal. A
 * second call while one is pending returns the same promise
 * (single-flight). A send failure (not connected) resolves
 * `failed` at once — no answer is coming — and a missing answer
 * resolves `failed` after `END_CALL_TIMEOUT_MS`. `timeoutMs`
 * exists for the tests (a short override keeps the suite fast);
 * the app always waits the full timeout.
 */
export function requestEndCallViaSync(
  timeoutMs = END_CALL_TIMEOUT_MS,
): Promise<EndCallOutcome> {
  if (pendingEndCall !== null) return pendingEndCall.promise;
  let resolve!: (outcome: EndCallOutcome) => void;
  const promise = new Promise<EndCallOutcome>((r) => {
    resolve = r;
  });
  const timer = setTimeout(() => {
    pendingEndCall = null;
    resolve("failed");
  }, timeoutMs);
  // Node only: never hold the test process open on the 10s timer
  // (a no-op in the browser, where a timer id has no `unref`).
  (timer as unknown as { unref?: () => void }).unref?.();
  pendingEndCall = { promise, resolve, timer };
  void endCallRequest().catch(() => {
    // The send itself failed (not connected) — no answer is
    // coming, so fail at once instead of waiting for the timeout.
    if (pendingEndCall?.promise !== promise) return;
    clearTimeout(timer);
    pendingEndCall = null;
    resolve("failed");
  });
  return promise;
}

/**
 * Resolve the pending sync hangup with the phone's
 * `end_call_result` (called from `onEndCallResult` in `sync.ts`).
 * `ok` ends the call; a refusal maps by its error code
 * (`permission_denied` / `no_call`, anything else `failed`).
 * Returns false — and resolves nothing — when no hangup is
 * pending (a late answer for a hangup that already timed out or
 * failed to send).
 */
export function resolveEndCallResult(ok: boolean, error?: string): boolean {
  if (pendingEndCall === null) return false;
  const { resolve, timer } = pendingEndCall;
  pendingEndCall = null;
  clearTimeout(timer);
  if (ok) resolve("ended");
  else if (error === "permission_denied") resolve("permission_denied");
  else if (error === "no_call") resolve("no_call");
  else resolve("failed");
  return true;
}
