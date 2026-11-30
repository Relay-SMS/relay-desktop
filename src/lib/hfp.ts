/**
 * The Bluetooth HFP bridge: the typed JS side of the Rust HFP session
 * (see `link.ts` for the command wrappers — this module owns the
 * session state, the event subscriptions, and the call actions that
 * combine a store transition with an HFP command).
 *
 * Everything here is fail-soft: outside the desktop app there is no
 * bridge, and a missing or broken HFP backend just reads as
 * disconnected — messaging keeps working, and the call popups say
 * honestly that Bluetooth is needed (see `IncomingCallPopup`). A
 * failed HFP call is a surfaced state, never a crash.
 *
 * State:
 * - `useHfpStatus()` / `getHfpStatus()` — `{ available, connected,
 *   aec }`. Starts disconnected until proven otherwise: the UI must
 *   never pretend HFP works before the first `hfp_status` answer.
 *   `aec` is true only while echo cancellation is engaged for the
 *   current call (see `aec.rs` on the Rust side).
 * - `initHfp()` (App, once at startup): queries `hfp_status`,
 *   subscribes to `hfp-status-changed` + `hfp-call-state`, and wires
 *   two store subscriptions — the call store (re-query status when
 *   a call UI opens; route audio devices when a call becomes
 *   active) and the device-selection store (route on every pick).
 *
 * Answer only acts when HFP is connected (answering needs the
 * audio path); decline and hangup fall back to the sync link when
 * HFP isn't (the phone ends the call itself — see
 * `declineIncomingCall` / `hangupActiveCall`). A failed command
 * leaves the call UI where it was — the popup stays so the user
 * can retry, instead of pretending the call ended. (The Wi-Fi
 * `call_state: ended` frame still clears it when the call really
 * ends.) Mutes invoke first and flip the store only on success,
 * serialized per control so a rapid double-tap can't desync the
 * store from the session.
 */
import { useSyncExternalStore } from "react";
import { callDeviceStore } from "./callDevices";
import {
  acceptCall,
  callStore,
  connectCall,
  declineCall,
  hangupCall,
  remoteEndCall,
  requestEndCallViaSync,
  toggleCallMic,
  toggleCallSpeaker,
  type CallState,
} from "./calls";
import { diag, formatErrorForLog } from "./diag";
import {
  hfpAnswer as invokeHfpAnswer,
  hfpDial as invokeHfpDial,
  hfpHangup as invokeHfpHangup,
  hfpSetAudioDevices as invokeHfpSetAudioDevices,
  hfpSetMuted as invokeHfpSetMuted,
  hfpSetSpeakerMuted as invokeHfpSetSpeakerMuted,
  hfpStatus as queryHfpStatus,
  isTauri,
  onHfpCallState,
  onHfpStatusChanged,
  type HfpStatus,
} from "./link";

export type { HfpStatus };

/** Disconnected until proven otherwise (see the header note). */
export const HFP_DISCONNECTED: HfpStatus = {
  available: false,
  connected: false,
  aec: false,
};

let status: HfpStatus = HFP_DISCONNECTED;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setStatus(next: HfpStatus): void {
  if (
    status.available === next.available &&
    status.connected === next.connected &&
    status.aec === next.aec
  )
    return;
  status = next;
  emit();
}

/** The external store behind `useHfpStatus`. */
export const hfpStore = {
  getSnapshot: (): HfpStatus => status,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** Subscribe to the HFP session state. */
export function useHfpStatus(): HfpStatus {
  return useSyncExternalStore(hfpStore.subscribe, hfpStore.getSnapshot);
}

/** Read the HFP session state without subscribing. */
export function getHfpStatus(): HfpStatus {
  return status;
}

/** The raw `hfp_status` result, validated — a malformed answer
 * reads as disconnected, never as a half-true state. `aec` defaults
 * to false when absent (an older answer shape): unknown means no
 * cancellation, so the headset note shows rather than staying
 * silent about a call that may echo. */
function normalizeStatus(value: unknown): HfpStatus {
  if (typeof value !== "object" || value === null) return HFP_DISCONNECTED;
  const { available, connected, aec } = value as Record<string, unknown>;
  return {
    available: available === true,
    connected: connected === true,
    aec: aec === true,
  };
}

/**
 * Whether the active-call popup should show the headset note: the
 * call is live over Bluetooth, but echo cancellation is not
 * engaged for it — the far end hears themselves on speakers, so a
 * headset will sound best. False whenever there is no live call
 * or AEC is up (the normal case).
 */
export function shouldShowHeadsetNote(
  state: CallState,
  hfpConnected: boolean,
  echoCancelled: boolean,
): boolean {
  return state === "active" && hfpConnected && !echoCancelled;
}

/**
 * Re-query `hfp_status` (startup, and whenever a call UI opens).
 * A failed query — no HFP backend, or a broken one — reads as
 * disconnected. Never throws. Every query is logged to the
 * diagnostics log: it is the only record of what the screen
 * actually got (the backend logs its own side separately, in
 * `hfp.rs`), so a stuck-disconnected screen leaves a readable
 * trail instead of silence.
 */
export async function refreshHfpStatus(): Promise<void> {
  if (!isTauri()) return;
  try {
    const next = normalizeStatus(await queryHfpStatus());
    setStatus(next);
    diag(
      "info",
      `hfp status: available=${next.available} connected=${next.connected} aec=${next.aec}`,
    );
  } catch (error) {
    setStatus(HFP_DISCONNECTED);
    diag("error", `hfp status query failed: ${formatErrorForLog(error)}`);
  }
}

/**
 * Route call audio to the selected devices (the call-device
 * selection: "" = the system default, sent as null). No-op while
 * HFP is disconnected — there is no session to route to, and the
 * next call-active transition (or the connect event below) retries.
 * Never throws.
 */
export async function applyCallAudioDevices(): Promise<void> {
  if (!isTauri() || !getHfpStatus().connected) return;
  const selection = callDeviceStore.getSnapshot();
  try {
    await invokeHfpSetAudioDevices(
      selection.micId === "" ? null : selection.micId,
      selection.speakerId === "" ? null : selection.speakerId,
    );
  } catch {
    // The session dropped mid-call, or the backend refused — the
    // next selection change / call-active transition retries.
  }
}

let teardown: (() => void) | null = null;

/**
 * Subscribe to the HFP events and wire the store subscriptions (see
 * the header note). Returns the teardown; calling it twice is safe,
 * and a second `initHfp` while one is live returns the same
 * teardown instead of double-subscribing. Never throws — a failed
 * subscription just means that event never arrives.
 */
export async function initHfp(): Promise<() => void> {
  if (!isTauri()) return () => {};
  if (teardown !== null) return teardown;

  const unlistens: (() => void)[] = [];
  const teardownFn = () => {
    for (const unlisten of unlistens) unlisten();
    unlistens.length = 0;
    teardown = null;
  };
  teardown = teardownFn;

  await refreshHfpStatus();

  try {
    unlistens.push(
      await onHfpStatusChanged((next) => {
        const wasConnected = getHfpStatus().connected;
        const normalized = normalizeStatus(next);
        setStatus(normalized);
        // The session came up: route the stored devices NOW, whether
        // or not a call is active. The Rust side only learns the
        // pick from this invoke — it holds nothing across restarts
        // — and the call's AEC setup reads the stored pick the
        // moment the call goes active. Routing only on the
        // call-active transition raced that setup (the engage won
        // and the call used the default source), so the pick has
        // to be in Rust before any call, not during one.
        if (!wasConnected && normalized.connected) {
          void applyCallAudioDevices();
        }
      }),
    );
  } catch {
    // No live status updates — the query above is the last word.
  }

  try {
    unlistens.push(
      await onHfpCallState((event) => {
        // `ringing` carries no number — the Wi-Fi `incoming_call`
        // frame is what shows the popup, so HFP ringing alone does
        // nothing. `dialing` likewise does nothing — the popup
        // already says "Calling" from its own dial action, and the
        // HFP `active` event is what flips it to "Connected" once
        // the person answers. Active / ended drive the same
        // transitions as the Wi-Fi `call_state` frames, and the
        // reducer no-ops the duplicates when both sources report
        // the same change. A malformed event is ignored, never a
        // crash.
        if (event?.state === "active") connectCall();
        else if (event?.state === "ended") remoteEndCall();
      }),
    );
  } catch {
    // No live HFP call state — the Wi-Fi frames still drive the UI.
  }

  // The call store: a call UI opening re-queries the status (the
  // session may have come up since startup), and a call becoming
  // active routes the audio devices.
  let previousState = callStore.getSnapshot().state;
  unlistens.push(
    callStore.subscribe(() => {
      const state = callStore.getSnapshot().state;
      const opened =
        (previousState === "idle" || previousState === "ended") &&
        state !== "idle" &&
        state !== "ended";
      previousState = state;
      if (opened) void refreshHfpStatus();
      if (state === "active") void applyCallAudioDevices();
    }),
  );

  // The device selection: every pick routes at once (both the call
  // popup's picker and the Settings audio section write this store).
  unlistens.push(
    callDeviceStore.subscribe(() => {
      void applyCallAudioDevices();
    }),
  );

  // The session may already be connected (the phone linked before
  // this app opened): route the stored selection at once, so the
  // Rust side holds the pick before any call. A disconnected
  // session is a no-op here — the connect handler above routes it
  // when the session comes up.
  void applyCallAudioDevices();

  return teardownFn;
}

/**
 * Answer the incoming call over HFP. Returns false — and leaves the
 * popup up — when HFP isn't connected or the answer fails, so the
 * user can retry or answer on the phone. On success the UI goes
 * active at once; the Wi-Fi / HFP active confirmations that follow
 * are no-ops.
 */
export async function answerIncomingCall(): Promise<boolean> {
  if (!isTauri() || !getHfpStatus().connected) return false;
  try {
    await invokeHfpAnswer();
  } catch {
    return false;
  }
  acceptCall();
  return true;
}

/**
 * Decline the incoming call: over HFP when connected (AT+CHUP,
 * unchanged), over the sync link otherwise — the phone ends it
 * itself and answers with `end_call_result`, exactly like
 * `hangupActiveCall`'s fallback (the round-51 mechanism). The
 * outcome is the hangup outcome: `ended` (the call ended — or
 * there was no call left to end), `failed` (try again or end it
 * on the phone), `permission_denied` (Relay may not answer phone
 * calls on the phone). A failure leaves the popup up for a retry
 * (the store only flips on success), and the Wi-Fi `call_state:
 * ended` frame clears the popup when the call really ends — the
 * decline path calls the same `declineCall()` as the HFP path, so
 * the exit slide (`useClosingCallPopup`) and the ringtone stop
 * behave identically either way.
 */
export async function declineIncomingCall(): Promise<HangupOutcome> {
  if (isTauri() && getHfpStatus().connected) {
    try {
      await invokeHfpHangup();
    } catch {
      return "failed";
    }
    declineCall();
    return "ended";
  }
  // No Bluetooth: decline over the sync link instead, and await
  // the phone's answer — the popup stays up for a retry when the
  // phone refuses. Outside the desktop app there is no link at
  // all (and no popup to decline from).
  if (!isTauri()) return "failed";
  const outcome = await requestEndCallViaSync();
  if (outcome === "ended" || outcome === "no_call") {
    // `no_call` is the desired end-state already — nothing left
    // to end — so the popup ends as if the decline went through;
    // the `call_state: ended` frame clears it anyway.
    declineCall();
    return "ended";
  }
  return outcome;
}

/**
 * The hangup outcome, as the popup needs it: `ended` (the call
 * ended — or there was no call left to end), `failed` (try again
 * or end it on the phone), `permission_denied` (Relay may not
 * answer phone calls on the phone — the popup says so, with the
 * fix).
 */
export type HangupOutcome = "ended" | "failed" | "permission_denied";

/**
 * End the outgoing / active call: over HFP when connected
 * (unchanged — AT+CHUP), over the sync link otherwise (the phone
 * ends it itself and answers with `end_call_result`). Either way
 * the UI ends at once on success, and a failure — or a refusal —
 * leaves the popup up for a retry, so the popup can say so
 * instead of failing silently (the call is still live on the
 * phone). The Wi-Fi `ended` frame clears the popup when the call
 * really ends.
 */
export async function hangupActiveCall(): Promise<HangupOutcome> {
  if (isTauri() && getHfpStatus().connected) {
    try {
      await invokeHfpHangup();
    } catch {
      return "failed";
    }
    hangupCall();
    return "ended";
  }
  // No Bluetooth: end the call over the sync link instead, and
  // await the phone's answer — the popup stays up for a retry
  // when the phone refuses. Outside the desktop app there is no
  // link at all (and no popup to hang up from).
  if (!isTauri()) return "failed";
  const outcome = await requestEndCallViaSync();
  if (outcome === "ended" || outcome === "no_call") {
    // `no_call` is the desired end-state already — nothing left
    // to end — so the popup ends as if the hangup went through;
    // the `call_state: ended` frame clears it anyway.
    hangupCall();
    return "ended";
  }
  return outcome;
}

// One chain per mute control: taps serialize, so a rapid double-tap
// reads the store after the first tap's flip instead of racing it.
let micChain: Promise<void> = Promise.resolve();
let speakerChain: Promise<void> = Promise.resolve();

/**
 * Flip the mic mute: the HFP command goes first, and the store flips
 * only when it went through — the icon never claims muted while the
 * mic is live. A no-op without HFP (the popup disables the button
 * then; this is the race guard).
 */
export function toggleCallMicRemote(): Promise<void> {
  micChain = micChain.then(async () => {
    if (!isTauri() || !getHfpStatus().connected) return;
    const next = !callStore.getSnapshot().micMuted;
    try {
      await invokeHfpSetMuted(next);
    } catch {
      return;
    }
    toggleCallMic();
  });
  return micChain;
}

/** Flip the speaker mute — same shape as `toggleCallMicRemote`. */
export function toggleCallSpeakerRemote(): Promise<void> {
  speakerChain = speakerChain.then(async () => {
    if (!isTauri() || !getHfpStatus().connected) return;
    const next = !callStore.getSnapshot().speakerMuted;
    try {
      await invokeHfpSetSpeakerMuted(next);
    } catch {
      return;
    }
    toggleCallSpeaker();
  });
  return speakerChain;
}

/**
 * Dial a number over HFP (ATD) — the FALLBACK dial path, used only
 * when the Wi-Fi `dial_request` failed. Returns false when HFP
 * isn't connected or the dial fails.
 */
export async function dialViaHfp(number: string): Promise<boolean> {
  if (!isTauri() || !getHfpStatus().connected) return false;
  try {
    await invokeHfpDial(number);
    return true;
  } catch {
    return false;
  }
}

/**
 * Test-only: force the HFP status, so the dial fallback and the
 * no-HFP paths are testable without a real Bluetooth session.
 */
export function setHfpStatusForTests(next: HfpStatus): void {
  setStatus(next);
}
