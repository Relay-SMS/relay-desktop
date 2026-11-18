/**
 * Stub for `@tauri-apps/api/event`: only `link.ts` imports it, for
 * the `sync-message` / `connection-state` / HFP subscriptions. The
 * node tests never subscribed — until the HFP tests, which drive the
 * `hfp-call-state` / `hfp-status-changed` handlers with
 * `emitTauriEvent`. `listen` registers the handler and returns a
 * dummy unlisten that unregisters it.
 */
const listeners = new Map();

export function listen(event, handler) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(handler);
  return Promise.resolve(() => {
    listeners.get(event)?.delete(handler);
  });
}

/** Deliver `payload` to every handler registered for `event`. */
export function emitTauriEvent(event, payload) {
  for (const handler of [...(listeners.get(event) ?? [])]) {
    handler({ payload });
  }
}

export function resetTauriEventListeners() {
  listeners.clear();
}
