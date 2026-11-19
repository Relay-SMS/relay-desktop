/**
 * Call state machine + store (calls UI round, wired to the live
 * triggers in the live-audio round).
 *
 * The triggers are real now: `incoming_call` / `call_state` /
 * `dial_result` frames arrive over the Wi-Fi sync link (handled in
 * `sync.ts`), and the Bluetooth HFP session reports its own call
 * state (`hfp.ts`). Both drive this store, and both can say the same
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
 */
import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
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
}

export const INITIAL_CALL_SNAPSHOT: CallSnapshot = {
  state: "idle",
  party: null,
  direction: null,
  micMuted: false,
  speakerMuted: false,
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
    case "reset":
      if (state.state !== "ended") return state;
      return INITIAL_CALL_SNAPSHOT;
  }
}

/**
 * The popup's status line. Outgoing shows "Calling • (555)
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
      return `Calling • ${formatPhoneNumberForDisplay(snapshot.party?.phoneNumber ?? "")}`;
    case "active":
      return `Connected • ${formatPhoneNumberForDisplay(snapshot.party?.phoneNumber ?? "")}`;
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
 * the rejection is swallowed.
 */
type RingtoneKind = "incoming" | "outgoing";

function startRingtone(kind: RingtoneKind): void {
  void invoke("start_ringtone", { kind }).catch(() => {});
}

function stopRingtone(): void {
  void invoke("stop_ringtone").catch(() => {});
}

/**
 * Sync the ringtone with a state change: start on entering a
 * ringing state, stop on leaving one. Mute toggles change no
 * state, so they neither start nor stop the ring; the `ended` →
 * `idle` reset needs no stop (the ring already stopped on
 * entering `ended`). Called only from `dispatch`, after the
 * reducer's no-op check — a repeat incoming frame for the same
 * call never reaches here, so the ring starts exactly once.
 */
function syncRingtone(prev: CallState, next: CallState): void {
  if (prev === next) return;
  if (prev === "incoming" || prev === "outgoing") stopRingtone();
  if (next === "incoming" || next === "outgoing") startRingtone(next);
}

function dispatch(action: CallAction): void {
  const prev = snapshot;
  const next = callReducer(snapshot, action);
  if (next === snapshot) return;
  snapshot = next;
  syncRingtone(prev.state, next.state);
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

/** End an outgoing or active call → ended → idle. The HFP hangup
 * itself happens in `hfp.ts` (`hangupActiveCall`). */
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
 * Reset an ended call to idle now, instead of waiting for the
 * store's timer (the timer does this on its own in the app). Only
 * fires from `ended` — a no-op anywhere else.
 */
export function resetCall(): void {
  dispatch({ type: "reset" });
}
