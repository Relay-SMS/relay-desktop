/**
 * node:test for `src/lib/notifications.ts`: the should-notify matrix,
 * the preview-mode mapping, the media-only labels, the
 * notification-avatar resolution (Notification avatars), and the
 * click-routing map (including a full send → click round-trip through
 * the plugin stub). Run with plain node (no test framework in
 * package.json) — the resolve hooks redirect the Tauri plugin to its
 * stub (see `tests/ts-resolve-hooks.mjs`):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/notifications.test.ts
 */
import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  GENERIC_NOTIFICATION_BODY,
  allocateNotificationId,
  avatarFileUri,
  buildNotificationContent,
  clearNotificationRoutes,
  listenForNotificationClicks,
  lookupNotificationRoute,
  mediaOnlyLabel,
  notificationAvatarAddress,
  notificationRouteCount,
  previewShowsText,
  registerNotificationRoute,
  sendMessageNotification,
  shouldNotify,
  takeNotificationRoute,
} from "../src/lib/notifications.ts";
import {
  resetNotificationStub,
  sentNotifications,
  simulateNotificationAction,
} from "./stubs/tauri-notification.mjs";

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
    ...overrides,
  };
  return input;
}

beforeEach(() => {
  clearNotificationRoutes();
  resetNotificationStub();
});

describe("shouldNotify", () => {
  test("notifies for an incoming message when every gate is open", () => {
    assert.equal(shouldNotify(baseDecision()), true);
  });

  test("never notifies for an own/sent message", () => {
    assert.equal(shouldNotify(baseDecision({ isIncoming: false })), false);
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

  test("an icon is passed through to the popup when provided", () => {
    const id = sendMessageNotification(
      makeMessage(),
      makeConversation(),
      "always",
      false,
      "file:///home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg",
    );
    assert.notEqual(id, null);
    assert.equal(sentNotifications.length, 1);
    assert.equal(
      sentNotifications[0].icon,
      "file:///home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg",
    );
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

describe("avatarFileUri (Notification avatars)", () => {
  test("null, undefined, and empty mean no icon", () => {
    assert.equal(avatarFileUri(null), undefined);
    assert.equal(avatarFileUri(undefined), undefined);
    assert.equal(avatarFileUri(""), undefined);
  });

  test("an absolute path becomes a file:// URI", () => {
    assert.equal(
      avatarFileUri(
        "/home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg",
      ),
      "file:///home/kristin/.local/share/com.relay.desktop/avatars/hub/abc.jpg",
    );
  });

  test("spaces in the path are percent-encoded", () => {
    assert.equal(
      avatarFileUri("/home/first last/app/avatars/hub/abc.jpg"),
      "file:///home/first%20last/app/avatars/hub/abc.jpg",
    );
  });
});
