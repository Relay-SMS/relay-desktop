/**
 * node:test for `src/lib/notifications.ts`: the should-notify matrix,
 * the preview-mode mapping, the media-only labels, the
 * notification-avatar resolution (Notification avatars), the
 * OTP "Copy code" button routing, the call-action buttons
 * (Answer/Decline on incoming-call popups, HFP-gated), and the
 * click-routing map (including a full send → click round-trip through
 * the plugin stub, and through the Rust notify-rust path — the
 * `notification-clicked` event — for avatar popups). Run with plain
 * node (no test framework in package.json) — the resolve hooks
 * redirect the Tauri plugin to its stub (see
 * `tests/ts-resolve-hooks.mjs`):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/notifications.test.ts
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  GENERIC_NOTIFICATION_BODY,
  INCOMING_CALL_BODY,
  INCOMING_CALL_NO_HFP_BODY,
  allocateNotificationId,
  avatarIconPath,
  buildCallNotificationContent,
  buildNotificationContent,
  callActionRouteCount,
  callNotificationRouteCount,
  clearNotificationRoutes,
  listenForNotificationCallActions,
  listenForNotificationClicks,
  lookupCallNotificationRoute,
  lookupNotificationRoute,
  mediaOnlyLabel,
  notificationAvatarAddress,
  notificationRouteCount,
  previewShowsText,
  registerCallActionRoute,
  registerCallNotificationRoute,
  registerNotificationRoute,
  resolveNotificationIcon,
  sendCallNotification,
  sendMessageNotification,
  shouldNotify,
  shouldNotifyCall,
  syntheticConversationForMessage,
  takeCallActionRoute,
  takeCallNotificationRoute,
  takeNotificationRoute,
} from "../src/lib/notifications.ts";
import { classifyConversation } from "../src/lib/categories.ts";
import {
  remoteEndCall,
  resetCall,
  startIncomingCall,
} from "../src/lib/calls.ts";
import {
  getInvokeCalls,
  resetInvokeCalls,
  resetInvokeImpl,
  setInvokeImpl,
} from "./stubs/tauri-api-core.mjs";
import {
  emitTauriEvent,
  resetTauriEventListeners,
} from "./stubs/tauri-api-event.mjs";
import {
  resetNotificationStub,
  sentNotifications,
  simulateNotificationAction,
} from "./stubs/tauri-notification.mjs";

/** Let pending promise callbacks (the Rust-invoke fallback) run. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** One cached avatar's absolute path (the Rust command's input). */
const AVATAR_ABSOLUTE =
  "/home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg";

function makeMessage(overrides = {}) {
  return {
    id: "m1",
    conversationId: "c1",
    body: "Hello there",
    isOutgoing: false,
    timestamp: 1_700_000_000_000,
    status: "delivered",
    ...overrides,
  };
}

function makeConversation(overrides = {}) {
  return {
    id: "c1",
    title: "Marie",
    isGroup: false,
    participants: ["Marie"],
    lastMessage: "Hello there",
    lastMessageAt: 1_700_000_000_000,
    unread: 1,
    ...overrides,
  };
}

function makeParty(overrides = {}) {
  return {
    conversationId: null,
    displayName: "Maya Chen",
    phoneNumber: "+15550142343",
    avatar: null,
    ...overrides,
  };
}

function makeSyncAttachment(mimeType) {
  return {
    id: "a1",
    messageId: "m1",
    mimeType,
    fileName: null,
    sizeBytes: 1234,
    width: null,
    height: null,
    durationMs: null,
    localPath: null,
  };
}

/** The base decision input: every gate open, so it notifies. */
function baseDecision(overrides = {}) {
  const input = {
    isIncoming: true,
    notificationsEnabled: true,
    conversationMuted: false,
    category: "personal",
    mutedCategories: [],
    windowFocused: false,
    conversationSelected: false,
    decryptFailed: false,
    ...overrides,
  };
  return input;
}

beforeEach(() => {
  clearNotificationRoutes();
  resetNotificationStub();
  resetInvokeCalls();
  resetInvokeImpl();
  resetTauriEventListeners();
});

describe("shouldNotify", () => {
  test("notifies for an incoming message when every gate is open", () => {
    assert.equal(shouldNotify(baseDecision()), true);
  });

  test("never notifies for an own/sent message", () => {
    assert.equal(shouldNotify(baseDecision({ isIncoming: false })), false);
  });

  test("never notifies for a message that failed to decrypt", () => {
    assert.equal(
      shouldNotify(baseDecision({ decryptFailed: true })),
      false,
    );
  });

  test("notifies when the message decrypted (decryptFailed false)", () => {
    assert.equal(
      shouldNotify(baseDecision({ decryptFailed: false })),
      true,
    );
  });

  test("never notifies when the master switch is off", () => {
    assert.equal(
      shouldNotify(baseDecision({ notificationsEnabled: false })),
      false,
    );
  });

  test("never notifies for a muted conversation", () => {
    assert.equal(
      shouldNotify(baseDecision({ conversationMuted: true })),
      false,
    );
  });

  test("never notifies when the conversation's category is muted", () => {
    assert.equal(
      shouldNotify(
        baseDecision({
          category: "promotional",
          mutedCategories: ["promotional"],
        }),
      ),
      false,
    );
  });

  test("notifies when a different category is muted", () => {
    assert.equal(
      shouldNotify(
        baseDecision({
          category: "personal",
          mutedCategories: ["promotional", "otp"],
        }),
      ),
      true,
    );
  });

  test("never notifies when focused AND this conversation is selected", () => {
    assert.equal(
      shouldNotify(
        baseDecision({ windowFocused: true, conversationSelected: true }),
      ),
      false,
    );
  });

  test("notifies when focused but another conversation is selected", () => {
    assert.equal(
      shouldNotify(
        baseDecision({ windowFocused: true, conversationSelected: false }),
      ),
      true,
    );
  });

  test("notifies when unfocused even if this conversation is selected", () => {
    assert.equal(
      shouldNotify(
        baseDecision({ windowFocused: false, conversationSelected: true }),
      ),
      true,
    );
  });
});

/** The base call decision input: every gate open, so it notifies. */
function baseCallDecision(overrides = {}) {
  const input = {
    notificationsEnabled: true,
    conversationMuted: false,
    category: "personal",
    mutedCategories: [],
    windowFocused: false,
    ...overrides,
  };
  return input;
}

describe("shouldNotifyCall", () => {
  test("notifies for an incoming call when every gate is open", () => {
    assert.equal(shouldNotifyCall(baseCallDecision()), true);
  });

  test("never notifies when the master switch is off", () => {
    assert.equal(
      shouldNotifyCall(baseCallDecision({ notificationsEnabled: false })),
      false,
    );
  });

  test("never notifies when the caller's 1:1 is muted", () => {
    assert.equal(
      shouldNotifyCall(baseCallDecision({ conversationMuted: true })),
      false,
    );
  });

  test("never notifies when the caller's category is muted", () => {
    assert.equal(
      shouldNotifyCall(
        baseCallDecision({
          category: "promotional",
          mutedCategories: ["promotional"],
        }),
      ),
      false,
    );
  });

  test("notifies with no thread (no category) even when categories are muted", () => {
    assert.equal(
      shouldNotifyCall(
        baseCallDecision({
          category: null,
          mutedCategories: ["promotional", "otp", "personal"],
        }),
      ),
      true,
    );
  });

  test("never notifies when the window is focused (the popup is visible)", () => {
    assert.equal(
      shouldNotifyCall(baseCallDecision({ windowFocused: true })),
      false,
    );
  });
});

describe("previewShowsText", () => {
  test("always shows the text, focused or not", () => {
    assert.equal(previewShowsText("always", true), true);
    assert.equal(previewShowsText("always", false), true);
  });

  test("never hides the text, focused or not", () => {
    assert.equal(previewShowsText("never", true), false);
    assert.equal(previewShowsText("never", false), false);
  });

  test("when-unlocked shows the text only while focused", () => {
    assert.equal(previewShowsText("when-unlocked", true), true);
    assert.equal(previewShowsText("when-unlocked", false), false);
  });
});

describe("buildNotificationContent", () => {
  test("1:1: title is the conversation title, body is the text", () => {
    const content = buildNotificationContent(
      makeMessage(),
      makeConversation(),
      "always",
      false,
    );
    assert.deepEqual(content, { title: "Marie", body: "Hello there" });
  });

  test("a Signal pack message shows its label, never the URL", () => {
    const packId = "0123456789abcdef0123456789abcdef";
    const packKey = "ab".repeat(32);
    const content = buildNotificationContent(
      makeMessage({
        body: `Cats\nhttps://signal.art/addstickers/#pack_id=${packId}&pack_key=${packKey}`,
      }),
      makeConversation(),
      "always",
      false,
    );
    assert.deepEqual(content, {
      title: "Marie",
      body: "🏷️ Sticker pack: Cats",
    });
  });

  test("group: title is the group name, body is 'Sender: text'", () => {
    const content = buildNotificationContent(
      makeMessage({ senderName: "Curt" }),
      makeConversation({ isGroup: true, title: "Family" }),
      "always",
      false,
    );
    assert.deepEqual(content, { title: "Family", body: "Curt: Hello there" });
  });

  test("group without a sender name shows the bare text", () => {
    const content = buildNotificationContent(
      makeMessage(),
      makeConversation({ isGroup: true, title: "Family" }),
      "always",
      false,
    );
    assert.deepEqual(content, { title: "Family", body: "Hello there" });
  });

  test("never mode hides the text behind the generic body", () => {
    const content = buildNotificationContent(
      makeMessage(),
      makeConversation(),
      "never",
      true,
    );
    assert.deepEqual(content, {
      title: "Marie",
      body: GENERIC_NOTIFICATION_BODY,
    });
  });

  test("when-unlocked unfocused hides the text (and the sender)", () => {
    const content = buildNotificationContent(
      makeMessage({ senderName: "Curt" }),
      makeConversation({ isGroup: true, title: "Family" }),
      "when-unlocked",
      false,
    );
    assert.deepEqual(content, {
      title: "Family",
      body: GENERIC_NOTIFICATION_BODY,
    });
  });

  test("when-unlocked focused shows the text", () => {
    const content = buildNotificationContent(
      makeMessage(),
      makeConversation(),
      "when-unlocked",
      true,
    );
    assert.deepEqual(content, { title: "Marie", body: "Hello there" });
  });
});

describe("buildCallNotificationContent", () => {
  test("title is the caller's name, body is 'Incoming call' (HFP up)", () => {
    assert.deepEqual(buildCallNotificationContent(makeParty(), true), {
      title: "Maya Chen",
      body: INCOMING_CALL_BODY,
    });
  });

  test("an unknown caller shows the formatted number as the title", () => {
    assert.deepEqual(
      buildCallNotificationContent(
        makeParty({ displayName: "+1 (555) 014-2343" }),
        true,
      ),
      { title: "+1 (555) 014-2343", body: "Incoming call" },
    );
  });

  test("without HFP the body says to answer on the phone", () => {
    assert.deepEqual(buildCallNotificationContent(makeParty(), false), {
      title: "Maya Chen",
      body: INCOMING_CALL_NO_HFP_BODY,
    });
  });
});

describe("mediaOnlyLabel", () => {
  test("photo attachment → Photo", () => {
    assert.equal(
      mediaOnlyLabel(
        makeMessage({
          body: "",
          syncAttachments: [makeSyncAttachment("image/jpeg")],
        }),
      ),
      "Photo",
    );
  });

  test("video attachment → Video", () => {
    assert.equal(
      mediaOnlyLabel(
        makeMessage({
          body: "",
          syncAttachments: [makeSyncAttachment("video/mp4")],
        }),
      ),
      "Video",
    );
  });

  test("AMR voice clip → Voice message", () => {
    assert.equal(
      mediaOnlyLabel(
        makeMessage({
          body: "",
          syncAttachments: [makeSyncAttachment("audio/amr")],
        }),
      ),
      "Voice message",
    );
  });

  test("3GPP voice clip → Voice message", () => {
    assert.equal(
      mediaOnlyLabel(
        makeMessage({
          body: "",
          syncAttachments: [makeSyncAttachment("audio/3gpp")],
        }),
      ),
      "Voice message",
    );
  });

  test("other audio → Audio", () => {
    assert.equal(
      mediaOnlyLabel(
        makeMessage({
          body: "",
          syncAttachments: [makeSyncAttachment("audio/mpeg")],
        }),
      ),
      "Audio",
    );
  });

  test("unknown MIME type → File", () => {
    assert.equal(
      mediaOnlyLabel(
        makeMessage({
          body: "",
          syncAttachments: [makeSyncAttachment("application/pdf")],
        }),
      ),
      "File",
    );
  });

  test("legacy GIF attachment → GIF, sticker → Sticker", () => {
    assert.equal(
      mediaOnlyLabel(
        makeMessage({ body: "", attachment: { kind: "gif", url: "x", width: 1, height: 1 } }),
      ),
      "GIF",
    );
    assert.equal(
      mediaOnlyLabel(
        makeMessage({ body: "", attachment: { kind: "sticker", url: "x", width: 1, height: 1 } }),
      ),
      "Sticker",
    );
  });

  test("no text and no attachments → the generic body", () => {
    assert.equal(
      mediaOnlyLabel(makeMessage({ body: "" })),
      GENERIC_NOTIFICATION_BODY,
    );
  });

  test("a media-only group message prefixes the sender", () => {
    const content = buildNotificationContent(
      makeMessage({
        body: "",
        senderName: "Curt",
        syncAttachments: [makeSyncAttachment("image/png")],
      }),
      makeConversation({ isGroup: true, title: "Family" }),
      "always",
      false,
    );
    assert.deepEqual(content, { title: "Family", body: "Curt: Photo" });
  });
});

describe("click routing", () => {
  test("id → conversation id round-trips through the map", () => {
    const id = allocateNotificationId();
    registerNotificationRoute(id, "c9");
    assert.equal(lookupNotificationRoute(id), "c9");
  });

  test("an unknown id looks up as undefined", () => {
    assert.equal(lookupNotificationRoute(424242), undefined);
  });

  test("take consumes the route: a click routes exactly once", () => {
    const id = allocateNotificationId();
    registerNotificationRoute(id, "c9");
    assert.equal(takeNotificationRoute(id), "c9");
    assert.equal(takeNotificationRoute(id), undefined);
    assert.equal(lookupNotificationRoute(id), undefined);
  });

  test("allocated ids are 32-bit ints", () => {
    const id = allocateNotificationId();
    assert.ok(Number.isInteger(id));
    assert.ok(id >= 1 && id <= 2 ** 31 - 1);
  });

  test("the map caps at 256 routes, evicting the oldest", () => {
    const first = allocateNotificationId();
    registerNotificationRoute(first, "c-first");
    for (let i = 0; i < 256; i++) {
      registerNotificationRoute(allocateNotificationId(), `c-${i}`);
    }
    assert.equal(notificationRouteCount(), 256);
    assert.equal(lookupNotificationRoute(first), undefined);
  });
});

describe("call click routing", () => {
  test("id → conversation id round-trips through the call map", () => {
    const id = allocateNotificationId();
    registerCallNotificationRoute(id, "c9");
    assert.equal(lookupCallNotificationRoute(id), "c9");
  });

  test("a no-thread route looks up as null, not undefined", () => {
    const id = allocateNotificationId();
    registerCallNotificationRoute(id, null);
    assert.equal(lookupCallNotificationRoute(id), null);
  });

  test("an unknown id looks up as undefined", () => {
    assert.equal(lookupCallNotificationRoute(424242), undefined);
  });

  test("take consumes the route: a click routes exactly once", () => {
    const id = allocateNotificationId();
    registerCallNotificationRoute(id, null);
    assert.equal(takeCallNotificationRoute(id), null);
    assert.equal(takeCallNotificationRoute(id), undefined);
    assert.equal(lookupCallNotificationRoute(id), undefined);
  });

  test("the call map caps at 256 routes, evicting the oldest", () => {
    const first = allocateNotificationId();
    registerCallNotificationRoute(first, "c-first");
    for (let i = 0; i < 256; i++) {
      registerCallNotificationRoute(allocateNotificationId(), `c-${i}`);
    }
    assert.equal(callNotificationRouteCount(), 256);
    assert.equal(lookupCallNotificationRoute(first), undefined);
  });

  test("message and call routes do not interfere", () => {
    const messageId = allocateNotificationId();
    const callId = allocateNotificationId();
    registerNotificationRoute(messageId, "c-message");
    registerCallNotificationRoute(callId, "c-call");
    assert.equal(lookupNotificationRoute(callId), undefined);
    assert.equal(lookupCallNotificationRoute(messageId), undefined);
    assert.equal(takeNotificationRoute(messageId), "c-message");
    assert.equal(lookupCallNotificationRoute(callId), "c-call");
  });
});

describe("send + click end to end (plugin stub)", () => {
  test("sending records a silent popup and registers its route", () => {
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
    );
    assert.notEqual(id, null);
    assert.equal(sentNotifications.length, 1);
    assert.deepEqual(sentNotifications[0], {
      id,
      title: "Marie",
      body: "Hello there",
    });
    // Silent: no `sound` field on the popup.
    assert.ok(!("sound" in sentNotifications[0]));
    assert.equal(lookupNotificationRoute(id), "c1");
  });

  test("a failed Rust invoke falls back to the plugin popup with the file:// icon", async () => {
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
      AVATAR_ABSOLUTE,
    );
    assert.notEqual(id, null);
    // The Rust command was attempted first (and rejected — no
    // bridge in node), with the plain absolute path.
    assert.deepEqual(getInvokeCalls(), [
      {
        cmd: "show_notification_with_avatar",
        args: {
          notificationId: id,
          title: "Marie",
          body: "Hello there",
          avatarPath: AVATAR_ABSOLUTE,
        },
      },
    ]);
    await flush();
    // The fallback popup carries the same id and the icon as the
    // plugin's `file://` URI — the message still notifies.
    assert.equal(sentNotifications.length, 1);
    assert.equal(sentNotifications[0].id, id);
    assert.equal(
      sentNotifications[0].icon,
      "file:///home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg",
    );
    assert.equal(lookupNotificationRoute(id), "c1");
  });

  test("a click opens the routed conversation", async () => {
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
    );
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id, title: "Marie", body: "Hello there" },
    });
    assert.deepEqual(opened, ["c1"]);
    // The route is consumed: a second click for the same id is ignored.
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id, title: "Marie", body: "Hello there" },
    });
    assert.deepEqual(opened, ["c1"]);
    unlisten();
  });

  test("a click for an unknown id is ignored", async () => {
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id: 424242, title: "?" },
    });
    assert.deepEqual(opened, []);
    unlisten();
  });

  test("a click with no notification attached is ignored", async () => {
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: null,
    });
    assert.deepEqual(opened, []);
    unlisten();
  });

  test("a non-tap action is ignored", async () => {
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
    );
    simulateNotificationAction({
      actionId: "dismiss",
      inputValue: null,
      notification: { id, title: "Marie" },
    });
    assert.deepEqual(opened, []);
    unlisten();
  });

  test("after unlisten, clicks no longer route", async () => {
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
    );
    unlisten();
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id, title: "Marie" },
    });
    assert.deepEqual(opened, []);
  });
});

describe("sendCallNotification + click end to end (plugin stub)", () => {
  test("sending records a silent popup and registers its route", () => {
    const id = sendCallNotification(makeParty(), "c1");
    assert.notEqual(id, null);
    assert.equal(sentNotifications.length, 1);
    // No HFP by default — no buttons, and the body says to answer
    // on the phone.
    assert.deepEqual(sentNotifications[0], {
      id,
      title: "Maya Chen",
      body: INCOMING_CALL_NO_HFP_BODY,
    });
    // Silent: no `sound` field on the popup.
    assert.ok(!("sound" in sentNotifications[0]));
    assert.equal(lookupCallNotificationRoute(id), "c1");
  });

  test("sending with no thread registers a null route", () => {
    const id = sendCallNotification(makeParty(), null);
    assert.notEqual(id, null);
    assert.equal(sentNotifications.length, 1);
    assert.equal(lookupCallNotificationRoute(id), null);
  });

  test("a failed Rust invoke falls back to the plugin popup with the file:// icon", async () => {
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE);
    assert.notEqual(id, null);
    // The Rust command was attempted first (and rejected — no
    // bridge in node), with the plain absolute path. No HFP by
    // default, so the body is the check-your-phone line and no
    // `callActions` key is sent.
    assert.deepEqual(getInvokeCalls(), [
      {
        cmd: "show_notification_with_avatar",
        args: {
          notificationId: id,
          title: "Maya Chen",
          body: INCOMING_CALL_NO_HFP_BODY,
          avatarPath: AVATAR_ABSOLUTE,
        },
      },
    ]);
    await flush();
    // The fallback popup carries the same id and the icon as the
    // plugin's `file://` URI — the call still notifies.
    assert.equal(sentNotifications.length, 1);
    assert.equal(sentNotifications[0].id, id);
    assert.equal(
      sentNotifications[0].icon,
      "file:///home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg",
    );
    assert.equal(lookupCallNotificationRoute(id), "c1");
  });

  test("a click opens the caller's thread via onOpenCall, not onOpenConversation", async () => {
    const openedConversations = [];
    const openedCalls = [];
    const unlisten = await listenForNotificationClicks(
      (id) => openedConversations.push(id),
      (id) => openedCalls.push(id),
    );
    const id = sendCallNotification(makeParty(), "c1");
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id, title: "Maya Chen", body: "Incoming call" },
    });
    assert.deepEqual(openedCalls, ["c1"]);
    assert.deepEqual(openedConversations, []);
    // The route is consumed: a second click for the same id is ignored.
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id, title: "Maya Chen", body: "Incoming call" },
    });
    assert.deepEqual(openedCalls, ["c1"]);
    unlisten();
  });

  test("a click with no thread calls onOpenCall with null", async () => {
    const openedCalls = [];
    const unlisten = await listenForNotificationClicks(
      () => {},
      (id) => openedCalls.push(id),
    );
    const id = sendCallNotification(makeParty(), null);
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id, title: "Maya Chen", body: "Incoming call" },
    });
    assert.deepEqual(openedCalls, [null]);
    unlisten();
  });

  test("a message click and a call click each reach their own handler", async () => {
    const openedConversations = [];
    const openedCalls = [];
    const unlisten = await listenForNotificationClicks(
      (id) => openedConversations.push(id),
      (id) => openedCalls.push(id),
    );
    const messageId = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
    );
    const callId = sendCallNotification(makeParty(), "c1");
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id: messageId, title: "Marie" },
    });
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id: callId, title: "Maya Chen" },
    });
    assert.deepEqual(openedConversations, ["c1"]);
    assert.deepEqual(openedCalls, ["c1"]);
    unlisten();
  });

  test("a call click with no onOpenCall registered is ignored", async () => {
    const openedConversations = [];
    const unlisten = await listenForNotificationClicks((id) =>
      openedConversations.push(id),
    );
    const id = sendCallNotification(makeParty(), "c1");
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id, title: "Maya Chen", body: "Incoming call" },
    });
    assert.deepEqual(openedConversations, []);
    unlisten();
  });
});

describe("Rust avatar path (notify-rust fallback)", () => {
  test("a resolved Rust invoke shows no plugin popup (message)", async () => {
    setInvokeImpl(() => undefined);
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
      AVATAR_ABSOLUTE,
    );
    assert.notEqual(id, null);
    await flush();
    // The Rust command showed it — the plugin never fires, so the
    // popup is not shown twice.
    assert.equal(sentNotifications.length, 0);
    assert.equal(getInvokeCalls().length, 1);
    assert.equal(getInvokeCalls()[0].cmd, "show_notification_with_avatar");
    assert.equal(lookupNotificationRoute(id), "c1");
  });

  test("a resolved Rust invoke shows no plugin popup (call)", async () => {
    setInvokeImpl(() => undefined);
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    assert.notEqual(id, null);
    await flush();
    assert.equal(sentNotifications.length, 0);
    assert.equal(getInvokeCalls().length, 1);
    assert.deepEqual(getInvokeCalls()[0].args, {
      notificationId: id,
      title: "Maya Chen",
      body: "Incoming call",
      avatarPath: AVATAR_ABSOLUTE,
      callActions: true,
    });
    assert.equal(lookupCallNotificationRoute(id), "c1");
  });

  test("without an avatar, no Rust invoke happens at all", async () => {
    const messageId = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
    );
    const callId = sendCallNotification(makeParty(), "c1");
    assert.notEqual(messageId, null);
    assert.notEqual(callId, null);
    await flush();
    assert.deepEqual(getInvokeCalls(), []);
    assert.equal(sentNotifications.length, 2);
  });
});

describe("Rust click event routing (notification-clicked)", () => {
  test("a Rust click opens the routed conversation", async () => {
    setInvokeImpl(() => undefined);
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
      AVATAR_ABSOLUTE,
    );
    emitTauriEvent("notification-clicked", { notificationId: id });
    assert.deepEqual(opened, ["c1"]);
    // The route is consumed: a second click for the same id is ignored.
    emitTauriEvent("notification-clicked", { notificationId: id });
    assert.deepEqual(opened, ["c1"]);
    unlisten();
  });

  test("a Rust call click reaches onOpenCall, not onOpenConversation", async () => {
    setInvokeImpl(() => undefined);
    const openedConversations = [];
    const openedCalls = [];
    const unlisten = await listenForNotificationClicks(
      (id) => openedConversations.push(id),
      (id) => openedCalls.push(id),
    );
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE);
    emitTauriEvent("notification-clicked", { notificationId: id });
    assert.deepEqual(openedCalls, ["c1"]);
    assert.deepEqual(openedConversations, []);
    unlisten();
  });

  test("a Rust call click with no thread calls onOpenCall with null", async () => {
    setInvokeImpl(() => undefined);
    const openedCalls = [];
    const unlisten = await listenForNotificationClicks(
      () => {},
      (id) => openedCalls.push(id),
    );
    const id = sendCallNotification(makeParty(), null, AVATAR_ABSOLUTE);
    emitTauriEvent("notification-clicked", { notificationId: id });
    assert.deepEqual(openedCalls, [null]);
    unlisten();
  });

  test("a Rust click for an unknown id is ignored", async () => {
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    emitTauriEvent("notification-clicked", { notificationId: 424242 });
    assert.deepEqual(opened, []);
    unlisten();
  });

  test("a malformed Rust click payload is ignored", async () => {
    setInvokeImpl(() => undefined);
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
      AVATAR_ABSOLUTE,
    );
    emitTauriEvent("notification-clicked", {});
    emitTauriEvent("notification-clicked", { notificationId: "not-a-number" });
    assert.deepEqual(opened, []);
    // The route survives the malformed events — a real click still routes.
    emitTauriEvent("notification-clicked", { notificationId: id });
    assert.deepEqual(opened, ["c1"]);
    unlisten();
  });

  test("after unlisten, Rust clicks no longer route", async () => {
    setInvokeImpl(() => undefined);
    const opened = [];
    const unlisten = await listenForNotificationClicks((id) =>
      opened.push(id),
    );
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
      AVATAR_ABSOLUTE,
    );
    unlisten();
    emitTauriEvent("notification-clicked", { notificationId: id });
    assert.deepEqual(opened, []);
  });

  test("a plugin click and a Rust click each reach their handler", async () => {
    setInvokeImpl(() => undefined);
    const openedConversations = [];
    const openedCalls = [];
    const unlisten = await listenForNotificationClicks(
      (id) => openedConversations.push(id),
      (id) => openedCalls.push(id),
    );
    // Icon-less message → plugin path; avatar call → Rust path.
    const messageId = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
    );
    const callId = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE);
    simulateNotificationAction({
      actionId: "tap",
      inputValue: null,
      notification: { id: messageId, title: "Marie" },
    });
    emitTauriEvent("notification-clicked", { notificationId: callId });
    assert.deepEqual(openedConversations, ["c1"]);
    assert.deepEqual(openedCalls, ["c1"]);
    unlisten();
  });
});

describe("notificationAvatarAddress (Notification avatars)", () => {
  test("a 1:1 uses the conversation's phone number", () => {
    assert.equal(
      notificationAvatarAddress(
        makeMessage(),
        makeConversation({ phoneNumber: "+15551234567" }),
      ),
      "+15551234567",
    );
  });

  test("a 1:1 without a phone number has no avatar address", () => {
    assert.equal(
      notificationAvatarAddress(makeMessage(), makeConversation()),
      null,
    );
  });

  test("a group uses the message sender's address, not the group", () => {
    assert.equal(
      notificationAvatarAddress(
        makeMessage({ address: "+15559876543" }),
        makeConversation({ isGroup: true, phoneNumber: "+15551234567" }),
      ),
      "+15559876543",
    );
  });

  test("a group message without a sender address has no avatar address", () => {
    assert.equal(
      notificationAvatarAddress(
        makeMessage(),
        makeConversation({ isGroup: true }),
      ),
      null,
    );
  });
});

describe("avatarIconPath (Notification avatars)", () => {
  test("null, undefined, and empty mean no icon", () => {
    assert.equal(avatarIconPath(null), undefined);
    assert.equal(avatarIconPath(undefined), undefined);
    assert.equal(avatarIconPath(""), undefined);
  });

  test("an absolute path becomes its file:// URI (the spec form for app_icon)", () => {
    assert.equal(
      avatarIconPath(
        "/home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg",
      ),
      "file:///home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg",
    );
  });

  test("spaces in the path are percent-encoded in the URI", () => {
    assert.equal(
      avatarIconPath("/home/first last/app/avatars/hub/abc.jpg"),
      "file:///home/first%20last/app/avatars/hub/abc.jpg",
    );
  });
});

describe("resolveNotificationIcon (Notification avatars)", () => {
  const RELATIVE = "avatars/hub/abc.jpg";
  const ABSOLUTE = "/home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg";

  test("a cached avatar with a resolved path is resolved with the absolute path itself", () => {
    const outcome = resolveNotificationIcon(RELATIVE, ABSOLUTE);
    assert.equal(outcome.reason, "resolved");
    // The Rust command takes the plain absolute path for the
    // `image-path` hint — only the plugin fallback builds the
    // `file://` URI from it (see `avatarIconPath`).
    assert.equal(outcome.icon, ABSOLUTE);
  });

  test("no cached avatar is no-avatar, with no icon", () => {
    const outcome = resolveNotificationIcon(null, null);
    assert.equal(outcome.reason, "no-avatar");
    assert.equal(outcome.icon, undefined);
    // The absolute path is never consulted without a cached avatar.
    assert.equal(resolveNotificationIcon(null, ABSOLUTE).reason, "no-avatar");
  });

  test("a cached avatar whose path never resolves is path-failed, with no icon", () => {
    for (const absolute of [null, undefined, ""]) {
      const outcome = resolveNotificationIcon(RELATIVE, absolute);
      assert.equal(outcome.reason, "path-failed");
      assert.equal(outcome.icon, undefined);
    }
  });

  test("the reason names the step that dropped the icon (TEMP-DIAG)", () => {
    // The three reasons are distinct, so the diagnostics line tells
    // the lookup apart from the path resolution apart from a
    // resolved icon the server won't render.
    assert.equal(resolveNotificationIcon(null, null).reason, "no-avatar");
    assert.equal(
      resolveNotificationIcon(RELATIVE, null).reason,
      "path-failed",
    );
    assert.equal(
      resolveNotificationIcon(RELATIVE, ABSOLUTE).reason,
      "resolved",
    );
  });
});

describe("syntheticConversationForMessage", () => {
  const OTP_MESSAGE = {
    id: "msg-1",
    conversationId: "conv-otp",
    body: "Your verification code is 482913",
    isOutgoing: false,
    timestamp: 1795197000000,
    status: "sent" as const,
    address: "72995",
  };

  test("a 1:1 from a contact uses the contact name as the title", () => {
    const conversation = syntheticConversationForMessage(OTP_MESSAGE, {
      displayName: "Maya Chen",
      isGroup: false,
      isContact: true,
    });
    assert.equal(conversation.id, "conv-otp");
    assert.equal(conversation.title, "Maya Chen");
    assert.equal(conversation.isGroup, false);
    assert.equal(conversation.phoneNumber, "72995");
    assert.equal(conversation.isContact, true);
    assert.equal(conversation.lastMessage, OTP_MESSAGE.body);
    assert.equal(conversation.lastMessageAt, 1795197000000);
    assert.equal(conversation.unread, 1);
  });

  test("an unknown sender falls back to the raw address", () => {
    const conversation = syntheticConversationForMessage(OTP_MESSAGE, {
      displayName: null,
      isGroup: false,
      isContact: false,
    });
    assert.equal(conversation.title, "72995");
    assert.equal(conversation.phoneNumber, "72995");
  });

  test("no address at all falls back to Unknown, with no phone number", () => {
    const conversation = syntheticConversationForMessage(
      { ...OTP_MESSAGE, address: undefined },
      { displayName: null, isGroup: false, isContact: false },
    );
    assert.equal(conversation.title, "Unknown");
    assert.equal(conversation.phoneNumber, undefined);
  });

  test("a group has no phone number and names the sender", () => {
    const conversation = syntheticConversationForMessage(
      {
        ...OTP_MESSAGE,
        conversationId: "conv-group",
        senderName: "Dana Harris",
        address: "+15550142001",
      },
      { displayName: "Dana Harris", isGroup: true, isContact: true },
    );
    assert.equal(conversation.isGroup, true);
    assert.equal(conversation.title, "Dana Harris");
    assert.equal(conversation.phoneNumber, undefined);
  });

  test("an OTP body still classifies as OTP", () => {
    // The point of the fallback: the decision gates run on the same
    // category the real row would carry, so an unmuted OTP thread
    // notifies and a muted one stays silent.
    const conversation = syntheticConversationForMessage(OTP_MESSAGE, {
      displayName: null,
      isGroup: false,
      isContact: false,
    });
    assert.equal(classifyConversation(conversation), "otp");
  });

  test("a plain body from a short code classifies as promotional", () => {
    // No OTP code in the body: the short-code sender rule applies,
    // exactly as it would for the real row.
    const conversation = syntheticConversationForMessage(
      { ...OTP_MESSAGE, body: "Thanks for signing up!" },
      { displayName: null, isGroup: false, isContact: false },
    );
    assert.equal(classifyConversation(conversation), "promotional");
  });
});

describe("OTP copy button", () => {
  const OTP_BODY = "Your verification code is 482913";

  test("an OTP message with an avatar sends the code to the Rust command", async () => {
    setInvokeImpl(() => undefined);
    const id = sendMessageNotification(
      makeMessage({ body: OTP_BODY }),
      makeConversation(),
      "always",
      false,
      AVATAR_ABSOLUTE,
    );
    assert.notEqual(id, null);
    await flush();
    assert.equal(getInvokeCalls().length, 1);
    assert.deepEqual(getInvokeCalls()[0].args, {
      notificationId: id,
      title: "Marie",
      body: OTP_BODY,
      avatarPath: AVATAR_ABSOLUTE,
      otpCode: "482913",
    });
    assert.equal(sentNotifications.length, 0);
  });

  test("a non-OTP message sends no otpCode key", async () => {
    setInvokeImpl(() => undefined);
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
      AVATAR_ABSOLUTE,
    );
    assert.notEqual(id, null);
    await flush();
    assert.equal(getInvokeCalls().length, 1);
    assert.ok(!("otpCode" in getInvokeCalls()[0].args));
  });

  test("an outgoing message with an OTP-looking body sends no otpCode", async () => {
    setInvokeImpl(() => undefined);
    const id = sendMessageNotification(
      makeMessage({ body: OTP_BODY, isOutgoing: true }),
      makeConversation(),
      "always",
      false,
      AVATAR_ABSOLUTE,
    );
    assert.notEqual(id, null);
    await flush();
    assert.equal(getInvokeCalls().length, 1);
    assert.ok(!("otpCode" in getInvokeCalls()[0].args));
  });

  test("a hidden preview hides the code too (no otpCode, generic body)", async () => {
    setInvokeImpl(() => undefined);
    const id = sendMessageNotification(
      makeMessage({ body: OTP_BODY }),
      makeConversation(),
      "never",
      false,
      AVATAR_ABSOLUTE,
    );
    assert.notEqual(id, null);
    await flush();
    assert.equal(getInvokeCalls().length, 1);
    const args = getInvokeCalls()[0].args;
    assert.ok(!("otpCode" in args));
    assert.equal(args.body, GENERIC_NOTIFICATION_BODY);
  });

  test("an OTP message without an avatar takes the plugin path — no invoke, no button", () => {
    const id = sendMessageNotification(
      makeMessage({ body: OTP_BODY }),
      makeConversation(),
      "always",
      false,
    );
    assert.notEqual(id, null);
    assert.equal(getInvokeCalls().length, 0);
    assert.equal(sentNotifications.length, 1);
    assert.equal(sentNotifications[0].body, OTP_BODY);
  });
});

describe("call-action routes", () => {
  test("register + take is one-shot", () => {
    registerCallActionRoute(42, "+15550142343");
    assert.equal(takeCallActionRoute(42), "+15550142343");
    assert.equal(takeCallActionRoute(42), undefined);
  });

  test("the map caps at 256, evicting the oldest", () => {
    for (let i = 0; i < 300; i++) {
      registerCallActionRoute(i, "+15550142343");
    }
    assert.equal(callActionRouteCount(), 256);
    assert.equal(takeCallActionRoute(0), undefined);
    assert.equal(takeCallActionRoute(299), "+15550142343");
  });

  test("a plugin fallback drops the action route (no buttons there)", async () => {
    // Default invoke impl rejects — the Rust path fails.
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    assert.notEqual(id, null);
    // Registered synchronously, before the invoke settles.
    assert.equal(callActionRouteCount(), 1);
    await flush();
    assert.equal(callActionRouteCount(), 0);
    // The fallback popup still shows, with the plain body.
    assert.equal(sentNotifications.length, 1);
    assert.equal(sentNotifications[0].body, "Incoming call");
  });

  test("a body click drops the call-action route with the click route", async () => {
    setInvokeImpl(() => undefined);
    const openedCalls = [];
    const unlisten = await listenForNotificationClicks(
      () => {},
      (id) => openedCalls.push(id),
    );
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    assert.equal(callActionRouteCount(), 1);
    emitTauriEvent("notification-clicked", { notificationId: id });
    assert.deepEqual(openedCalls, ["c1"]);
    assert.equal(callActionRouteCount(), 0);
    unlisten();
  });
});

describe("listenForNotificationCallActions", () => {
  // The call store is module-global — leave it idle after every test.
  afterEach(() => {
    remoteEndCall();
    resetCall();
  });

  test("an answer tap routes when the caller is still ringing", async () => {
    setInvokeImpl(() => undefined);
    const answered = [];
    const declined = [];
    const unlisten = await listenForNotificationCallActions(
      () => answered.push("answer"),
      () => declined.push("decline"),
    );
    startIncomingCall(makeParty());
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    emitTauriEvent("notification-call-action", {
      notificationId: id,
      action: "answer",
    });
    assert.deepEqual(answered, ["answer"]);
    assert.deepEqual(declined, []);
    unlisten();
  });

  test("a decline tap routes to the decline handler", async () => {
    setInvokeImpl(() => undefined);
    const answered = [];
    const declined = [];
    const unlisten = await listenForNotificationCallActions(
      () => answered.push("answer"),
      () => declined.push("decline"),
    );
    startIncomingCall(makeParty());
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    emitTauriEvent("notification-call-action", {
      notificationId: id,
      action: "decline",
    });
    assert.deepEqual(answered, []);
    assert.deepEqual(declined, ["decline"]);
    unlisten();
  });

  test("an unknown notification id is ignored", async () => {
    setInvokeImpl(() => undefined);
    const answered = [];
    const declined = [];
    const unlisten = await listenForNotificationCallActions(
      () => answered.push("answer"),
      () => declined.push("decline"),
    );
    startIncomingCall(makeParty());
    sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    emitTauriEvent("notification-call-action", {
      notificationId: 999999,
      action: "answer",
    });
    assert.deepEqual(answered, []);
    assert.deepEqual(declined, []);
    unlisten();
  });

  test("a tap after the call ended does nothing", async () => {
    setInvokeImpl(() => undefined);
    const answered = [];
    const declined = [];
    const unlisten = await listenForNotificationCallActions(
      () => answered.push("answer"),
      () => declined.push("decline"),
    );
    startIncomingCall(makeParty());
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    remoteEndCall();
    emitTauriEvent("notification-call-action", {
      notificationId: id,
      action: "answer",
    });
    assert.deepEqual(answered, []);
    assert.deepEqual(declined, []);
    unlisten();
  });

  test("a tap for a stale popup while another call rings does nothing", async () => {
    setInvokeImpl(() => undefined);
    const answered = [];
    const declined = [];
    const unlisten = await listenForNotificationCallActions(
      () => answered.push("answer"),
      () => declined.push("decline"),
    );
    // Call A rings; its popup (with buttons) is still in the tray.
    startIncomingCall(makeParty());
    const idA = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    // Call A ends; call B from another number starts ringing.
    remoteEndCall();
    resetCall();
    startIncomingCall(
      makeParty({ phoneNumber: "+15559998888", displayName: "Other" }),
    );
    // Tapping A's old popup must not answer B.
    emitTauriEvent("notification-call-action", {
      notificationId: idA,
      action: "answer",
    });
    assert.deepEqual(answered, []);
    assert.deepEqual(declined, []);
    unlisten();
  });

  test("a tap acts at most once", async () => {
    setInvokeImpl(() => undefined);
    const answered = [];
    const unlisten = await listenForNotificationCallActions(
      () => answered.push("answer"),
      () => {},
    );
    startIncomingCall(makeParty());
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    emitTauriEvent("notification-call-action", {
      notificationId: id,
      action: "answer",
    });
    emitTauriEvent("notification-call-action", {
      notificationId: id,
      action: "answer",
    });
    assert.deepEqual(answered, ["answer"]);
    unlisten();
  });

  test("a malformed payload is ignored and the route survives", async () => {
    setInvokeImpl(() => undefined);
    const answered = [];
    const unlisten = await listenForNotificationCallActions(
      () => answered.push("answer"),
      () => {},
    );
    startIncomingCall(makeParty());
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    emitTauriEvent("notification-call-action", {});
    emitTauriEvent("notification-call-action", {
      notificationId: "not-a-number",
      action: "answer",
    });
    emitTauriEvent("notification-call-action", {
      notificationId: id,
      action: "hangup",
    });
    assert.deepEqual(answered, []);
    // The route survives the malformed events — a real tap still routes.
    emitTauriEvent("notification-call-action", {
      notificationId: id,
      action: "answer",
    });
    assert.deepEqual(answered, ["answer"]);
    unlisten();
  });

  test("after unlisten, taps no longer route", async () => {
    setInvokeImpl(() => undefined);
    const answered = [];
    const unlisten = await listenForNotificationCallActions(
      () => answered.push("answer"),
      () => {},
    );
    startIncomingCall(makeParty());
    const id = sendCallNotification(makeParty(), "c1", AVATAR_ABSOLUTE, {
      canAnswer: true,
    });
    unlisten();
    emitTauriEvent("notification-call-action", {
      notificationId: id,
      action: "answer",
    });
    assert.deepEqual(answered, []);
  });
});
