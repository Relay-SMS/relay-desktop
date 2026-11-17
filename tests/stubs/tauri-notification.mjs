/**
 * Stub for `@tauri-apps/plugin-notification`: records every popup the
 * code under test shows and captures the `onAction` click handler so
 * tests can drive a click with `simulateNotificationAction`. Only the
 * surface `notifications.ts` uses is implemented.
 */
export const sentNotifications = [];

let actionCallback = null;

export function sendNotification(options) {
  sentNotifications.push(
    typeof options === "string" ? { title: options } : { ...options },
  );
}

export async function onAction(cb) {
  actionCallback = cb;
  return {
    unregister() {
      if (actionCallback === cb) actionCallback = null;
    },
  };
}

/** Drive a click (or other action) into the registered handler. */
export function simulateNotificationAction(event) {
  actionCallback?.(event);
}

export function resetNotificationStub() {
  sentNotifications.length = 0;
  actionCallback = null;
}
