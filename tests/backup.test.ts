/**
 * node:test for the pure backup helpers in `src/lib/backup.ts`:
 * payload builders (desktop → mobile schema), strict parsers
 * (mobile-shaped payloads, including the phone's enum fallbacks
 * and caps), UUID derivation, foreign-restore detection, and the
 * restored-note twin rule. No SQLite, no Tauri invoke — the
 * DB-backed import paths are covered by `tests/backupDb.test.ts`.
 * Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/backup.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  BACKUP_APP_TAG,
  BACKUP_VERSION,
  MAX_ATTACHMENT_BASE64_LENGTH,
  MAX_RESTORE_CONVERSATIONS,
  backupUuidFor,
  buildNotesBackupPayload,
  buildSmsBackupPayload,
  canonicalAddressKey,
  compareHubIds,
  detectForeignSmsRestore,
  exportableRoomId,
  fallbackBackupUuid,
  findRestoredNoteTwins,
  isUuidShape,
  parseNotesBackupPayload,
  parseSmsBackupPayload,
  restoredNoteAttachmentPath,
  toMobileConversation,
  toMobileMessage,
  userFacingBackupError,
  type MobileConversation,
  type MobileMessage,
  type NotesBackupPayload,
  type SmsBackupPayload,
} from "../src/lib/backup.ts";
import type {
  Conversation,
  Message,
  Note,
  NoteMessage,
} from "../src/lib/types.ts";

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: "7",
    title: "Marie",
    isGroup: false,
    participants: ["Marie"],
    lastMessage: "hello",
    lastMessageAt: 1795197000000,
    unread: 2,
    threadId: 42,
    addresses: ["+16100000001"],
    displayName: "Marie",
    pinned: true,
    archived: false,
    muted: false,
    customName: "M",
    pinnedMessageId: "9",
    pinnedMessageAt: 1795196900000,
    ...overrides,
  };
}

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: "11",
    conversationId: "7",
    body: "hello",
    isOutgoing: false,
    timestamp: 1795197000000,
    status: "sent",
    address: "+16100000001",
    type: "sms",
    dateSent: 1795196999000,
    read: true,
    starred: false,
    ...overrides,
  };
}

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "3",
    title: "Groceries",
    createdAt: 1000,
    updatedAt: 2000,
    lastMessageAt: 2000,
    lastMessagePreview: "milk",
    pinned: false,
    archived: false,
    messageCount: 1,
    bubbleColorArgb: null,
    ...overrides,
  };
}

function noteMessage(overrides: Partial<NoteMessage> = {}): NoteMessage {
  return {
    id: "5",
    noteId: "3",
    body: "milk",
    timestamp: 2000,
    ...overrides,
  };
}

/** A mobile-shaped `.smsbk` payload, as the phone's kotlinx
 * serializer would write it (encodeDefaults=true — every field
 * present). */
function mobileSmsPayload(
  overrides: Partial<SmsBackupPayload> = {},
): SmsBackupPayload {
  const conv: MobileConversation = {
    id: 7,
    threadId: 42,
    addressesCsv: "+16100000001",
    displayName: "Marie",
    lastMessageAt: 1795197000000,
    lastMessagePreview: "hello",
    unreadCount: 2,
    pinned: true,
    archived: false,
    muted: false,
    inVault: false,
    draft: null,
    notificationChannelId: null,
    bubbleColorArgb: null,
    avatarUri: null,
    customName: "M",
    pinnedMessageId: 9,
    pinnedMessageAt: 1795196900000,
  };
  const msg: MobileMessage = {
    id: 11,
    conversationId: 7,
    telephonyUri: "content://sms/11",
    address: "+16100000001",
    body: "hello",
    type: 0,
    direction: 0,
    date: 1795197000000,
    dateSent: 1795196999000,
    read: true,
    starred: false,
    status: 4,
    errorCode: null,
    subId: 1,
    scheduledAt: null,
    attachmentsCount: 0,
    replyToMessageId: null,
    mmsSystemId: null,
    reactionEmoji: null,
    sendAttempt: 0,
    hidden: false,
  };
  return {
    header: {
      createdAt: 1795197000000,
      app: BACKUP_APP_TAG,
      version: BACKUP_VERSION,
      sourceDeviceId: "deadbeef",
    },
    conversations: [conv],
    messages: [msg],
    ...overrides,
  };
}

function mobileNotesPayload(
  overrides: Partial<NotesBackupPayload> = {},
): NotesBackupPayload {
  return {
    header: {
      createdAt: 1795197000000,
      app: BACKUP_APP_TAG,
      version: BACKUP_VERSION,
    },
    notes: [
      {
        uuid: "11111111-1111-4111-8111-111111111111",
        title: "Groceries",
        createdAt: 1000,
        updatedAt: 2000,
        pinned: false,
        archived: false,
        bubbleColorArgb: null,
      },
    ],
    messages: [
      {
        uuid: "22222222-2222-4222-8222-222222222222",
        noteUuid: "11111111-1111-4111-8111-111111111111",
        body: "milk",
        date: 2000,
      },
    ],
    attachments: [
      {
        uuid: "33333333-3333-4333-8333-333333333333",
        messageUuid: "22222222-2222-4222-8222-222222222222",
        mimeType: "image/png",
        fileName: "list.png",
        sizeBytes: 4,
        width: 10,
        height: 10,
        durationMs: null,
        dataBase64: Buffer.from([1, 2, 3, 4]).toString("base64"),
      },
    ],
    ...overrides,
  };
}

describe("compareHubIds", () => {
  test("orders numerically, not lexically", () => {
    assert.ok(compareHubIds("2", "10") < 0);
    assert.ok(compareHubIds("10", "2") > 0);
    assert.equal(compareHubIds("42", "42"), 0);
  });

  test("orders equal-length ids lexically", () => {
    assert.ok(compareHubIds("abc", "abd") < 0);
    assert.ok(compareHubIds("abd", "abc") > 0);
  });
});

describe("canonicalAddressKey", () => {
  test("sorts so order does not matter", () => {
    assert.equal(
      canonicalAddressKey(["+1", "+2"]),
      canonicalAddressKey(["+2", "+1"]),
    );
  });

  test("empty set is the empty key", () => {
    assert.equal(canonicalAddressKey([]), "");
  });
});

describe("exportableRoomId", () => {
  test("plain decimal ids pass through", () => {
    assert.equal(exportableRoomId("42"), 42);
    assert.equal(exportableRoomId("0"), 0);
  });

  test("restored: ids export under their original number", () => {
    assert.equal(exportableRoomId("restored:42"), 42);
  });

  test("anything else is unexportable", () => {
    assert.equal(exportableRoomId("local-1"), null);
    assert.equal(exportableRoomId("abc"), null);
    assert.equal(exportableRoomId(""), null);
    assert.equal(exportableRoomId("restored:abc"), null);
    assert.equal(exportableRoomId("1.5"), null);
  });
});

describe("isUuidShape / fallbackBackupUuid / backupUuidFor", () => {
  test("isUuidShape matches UUIDs, case-insensitively", () => {
    assert.equal(
      isUuidShape("11111111-1111-4111-8111-111111111111"),
      true,
    );
    assert.equal(
      isUuidShape("11111111-1111-4111-8111-111111111111".toUpperCase()),
      true,
    );
    assert.equal(isUuidShape("42"), false);
    assert.equal(isUuidShape("not-a-uuid"), false);
  });

  test("fallbackBackupUuid is deterministic and slash-free", () => {
    assert.equal(
      fallbackBackupUuid("note", "3"),
      "relay-desktop-note-3",
    );
    assert.equal(
      fallbackBackupUuid("note", "3"),
      fallbackBackupUuid("note", "3"),
    );
    // Room ids and UUIDs carry no slash, so the fallback is safe
    // as an attachment filename.
    assert.ok(!fallbackBackupUuid("note-attachment", "8").includes("/"));
  });

  test("backupUuidFor keeps UUID-shaped ids verbatim", async () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    assert.equal(await backupUuidFor("note", uuid), uuid);
  });

  test("backupUuidFor derives a stable UUIDv8 for Room ids", async () => {
    const a = await backupUuidFor("note", "3");
    const b = await backupUuidFor("note", "3");
    assert.equal(a, b);
    assert.ok(isUuidShape(a));
    // Version 8 + variant 10 (RFC 9562 custom).
    assert.equal(a[14], "8");
    assert.ok(["8", "9", "a", "b"].includes(a[19]));
  });

  test("backupUuidFor differs by kind and by id", async () => {
    const note = await backupUuidFor("note", "3");
    const message = await backupUuidFor("note-message", "3");
    const other = await backupUuidFor("note", "4");
    assert.notEqual(note, message);
    assert.notEqual(note, other);
  });
});

describe("restoredNoteAttachmentPath", () => {
  test("lands under attachments/restored with the mime extension", () => {
    assert.equal(
      restoredNoteAttachmentPath("abc-uuid", "image/png"),
      "attachments/restored/note-abc-uuid.png",
    );
    // Unknown subtypes fall back to the cleaned subtype, truncated
    // to 10 chars (see extensionForMime); a missing subtype is "bin".
    assert.equal(
      restoredNoteAttachmentPath("abc-uuid", "application/octet-stream"),
      "attachments/restored/note-abc-uuid.octetstrea",
    );
    assert.equal(
      restoredNoteAttachmentPath("abc-uuid", "application/"),
      "attachments/restored/note-abc-uuid.bin",
    );
  });
});

describe("detectForeignSmsRestore", () => {
  test("same id + same addresses is not foreign", () => {
    const cached = new Map([["7", conversation()]]);
    const backup = [mobileSmsPayload().conversations[0]];
    assert.equal(detectForeignSmsRestore(backup, cached), false);
  });

  test("same id + different addresses is foreign", () => {
    const cached = new Map([
      ["7", conversation({ addresses: ["+19999999999"] })],
    ]);
    const backup = [mobileSmsPayload().conversations[0]];
    assert.equal(detectForeignSmsRestore(backup, cached), true);
  });

  test("address order does not matter", () => {
    const cached = new Map([
      [
        "7",
        conversation({ addresses: ["+16100000002", "+16100000001"] }),
      ],
    ]);
    const entry = {
      ...mobileSmsPayload().conversations[0],
      addressesCsv: "+16100000001,+16100000002",
    };
    assert.equal(detectForeignSmsRestore([entry], cached), false);
  });

  test("unknown ids are ignored", () => {
    const cached = new Map<string, Conversation>();
    const backup = [mobileSmsPayload().conversations[0]];
    assert.equal(detectForeignSmsRestore(backup, cached), false);
  });
});

describe("findRestoredNoteTwins", () => {
  test("matches on title + createdAt", () => {
    const synced = [note({ id: "3" })];
    const restored = [
      note({ id: "uuid-a", restored: true }),
      note({ id: "uuid-b", title: "Other", restored: true }),
      note({ id: "uuid-c", createdAt: 9999, restored: true }),
    ];
    assert.deepEqual(
      findRestoredNoteTwins(synced, restored).map((n) => n.id),
      ["uuid-a"],
    );
  });

  test("a renamed note does not twin", () => {
    const synced = [note({ id: "3", title: "Groceries (new)" })];
    const restored = [note({ id: "uuid-a", restored: true })];
    assert.deepEqual(findRestoredNoteTwins(synced, restored), []);
  });
});

describe("toMobileConversation / toMobileMessage", () => {
  test("maps every desktop field to the mobile schema", () => {
    assert.deepEqual(toMobileConversation(conversation()), {
      id: 7,
      threadId: 42,
      addressesCsv: "+16100000001",
      displayName: "Marie",
      lastMessageAt: 1795197000000,
      lastMessagePreview: "hello",
      unreadCount: 2,
      pinned: true,
      archived: false,
      muted: false,
      inVault: false,
      draft: null,
      notificationChannelId: null,
      bubbleColorArgb: null,
      avatarUri: null,
      customName: "M",
      pinnedMessageId: 9,
      pinnedMessageAt: 1795196900000,
    });
  });

  test("restored: ids export under their original number", () => {
    const mobile = toMobileConversation(
      conversation({ id: "restored:7" }),
    );
    assert.equal(mobile?.id, 7);
  });

  test("unexportable ids return null", () => {
    assert.equal(
      toMobileConversation(conversation({ id: "local-1" })),
      null,
    );
  });

  test("empty last message exports as a null preview", () => {
    const mobile = toMobileConversation(
      conversation({ lastMessage: "" }),
    );
    assert.equal(mobile?.lastMessagePreview, null);
  });

  test("maps status + type + direction to the phone's enum ints", () => {
    const cases: Array<{
      overrides: Partial<Message>;
      type: number;
      direction: number;
      status: number;
    }> = [
      { overrides: {}, type: 0, direction: 0, status: 1 },
      { overrides: { type: "mms" }, type: 1, direction: 0, status: 1 },
      {
        overrides: { isOutgoing: true, status: "sending" },
        type: 0,
        direction: 1,
        status: 0,
      },
      {
        overrides: { status: "delivered" },
        type: 0,
        direction: 0,
        status: 2,
      },
      { overrides: { status: "failed" }, type: 0, direction: 0, status: 3 },
      { overrides: { status: "read" }, type: 0, direction: 0, status: 4 },
    ];
    for (const c of cases) {
      const mobile = toMobileMessage(message(c.overrides), 7);
      assert.equal(mobile?.type, c.type);
      assert.equal(mobile?.direction, c.direction);
      assert.equal(mobile?.status, c.status);
    }
  });

  test("device-local references export as null", () => {
    const mobile = toMobileMessage(message(), 7);
    assert.equal(mobile?.telephonyUri, null);
    assert.equal(mobile?.mmsSystemId, null);
    assert.equal(mobile?.subId, null);
    assert.equal(mobile?.scheduledAt, null);
    assert.equal(mobile?.hidden, false);
    assert.equal(mobile?.sendAttempt, 0);
  });

  test("reply + reaction carry over; unexportable reply id becomes null", () => {
    const withReply = toMobileMessage(
      message({ replyToMessageId: "5", reaction: "👍" }),
      7,
    );
    assert.equal(withReply?.replyToMessageId, 5);
    assert.equal(withReply?.reactionEmoji, "👍");
    const localReply = toMobileMessage(
      message({ replyToMessageId: "local-9" }),
      7,
    );
    assert.equal(localReply?.replyToMessageId, null);
  });
});

describe("buildSmsBackupPayload", () => {
  test("builds the mobile header + rows", () => {
    const { payload, skippedConversations, skippedMessages } =
      buildSmsBackupPayload([conversation()], {
        "7": [message()],
      });
    assert.equal(payload.header.app, BACKUP_APP_TAG);
    assert.equal(payload.header.version, BACKUP_VERSION);
    assert.equal(payload.header.sourceDeviceId, null);
    assert.equal(payload.conversations.length, 1);
    assert.equal(payload.messages.length, 1);
    assert.equal(payload.messages[0].conversationId, 7);
    assert.equal(skippedConversations, 0);
    assert.equal(skippedMessages, 0);
  });

  test("skips unexportable rows, with their messages", () => {
    const { payload, skippedConversations, skippedMessages } =
      buildSmsBackupPayload(
        [conversation(), conversation({ id: "local-1" })],
        {
          "7": [message(), message({ id: "local-9" })],
          "local-1": [message({ id: "12", conversationId: "local-1" })],
        },
      );
    assert.equal(payload.conversations.length, 1);
    assert.equal(payload.messages.length, 1);
    assert.equal(skippedConversations, 1);
    // The local- message under "7" + the message under "local-1".
    assert.equal(skippedMessages, 2);
  });
});

describe("buildNotesBackupPayload", () => {
  test("derives stable UUIDs and embeds attachment bytes", async () => {
    const attachment = {
      id: "8",
      messageId: "5",
      mimeType: "image/png",
      fileName: "list.png",
      sizeBytes: 4,
      width: 10,
      height: 10,
      durationMs: null,
      localPath: "attachments/hub/note-8.png",
      isNote: true,
    };
    const { payload } = await buildNotesBackupPayload(
      [note()],
      { "3": [noteMessage({ syncAttachments: [attachment] })] },
      async () => new Uint8Array([1, 2, 3, 4]),
    );
    assert.equal(payload.header.app, BACKUP_APP_TAG);
    assert.equal(payload.notes.length, 1);
    assert.equal(payload.notes[0].title, "Groceries");
    assert.ok(isUuidShape(payload.notes[0].uuid));
    assert.equal(payload.messages.length, 1);
    assert.equal(payload.messages[0].noteUuid, payload.notes[0].uuid);
    assert.equal(payload.attachments.length, 1);
    assert.equal(
      payload.attachments[0].dataBase64,
      Buffer.from([1, 2, 3, 4]).toString("base64"),
    );
    assert.equal(payload.attachments[0].sizeBytes, 4);
    assert.equal(payload.attachments[0].fileName, "list.png");
  });

  test("keeps UUID-shaped note ids verbatim", async () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const { payload } = await buildNotesBackupPayload(
      [note({ id: uuid })],
      { [uuid]: [] },
    );
    assert.equal(payload.notes[0].uuid, uuid);
  });
});

describe("parseSmsBackupPayload", () => {
  test("accepts a mobile-shaped payload", () => {
    const parsed = parseSmsBackupPayload(
      JSON.stringify(mobileSmsPayload()),
    );
    assert.equal(parsed.header.sourceDeviceId, "deadbeef");
    assert.equal(parsed.conversations[0].id, 7);
    assert.equal(parsed.messages[0].telephonyUri, "content://sms/11");
  });

  test("fills Kotlin defaults for omitted optional fields", () => {
    const payload = mobileSmsPayload();
    const conv = payload.conversations[0] as unknown as Record<
      string,
      unknown
    >;
    delete conv.unreadCount;
    delete conv.pinned;
    const msg = payload.messages[0] as unknown as Record<string, unknown>;
    delete msg.read;
    delete msg.status;
    delete msg.attachmentsCount;
    const parsed = parseSmsBackupPayload(JSON.stringify(payload));
    assert.equal(parsed.conversations[0].unreadCount, 0);
    assert.equal(parsed.conversations[0].pinned, false);
    assert.equal(parsed.messages[0].read, false);
    assert.equal(parsed.messages[0].status, 0);
    assert.equal(parsed.messages[0].attachmentsCount, 0);
  });

  test("rejects unknown keys (strict, like the phone)", () => {
    const payload = mobileSmsPayload();
    const withExtra = {
      ...payload,
      header: { ...payload.header, extra: 1 },
    };
    assert.throws(
      () => parseSmsBackupPayload(JSON.stringify(withExtra)),
      /unknown key/,
    );
    const convExtra = mobileSmsPayload();
    (
      convExtra.conversations[0] as unknown as Record<string, unknown>
    ).surprise = true;
    assert.throws(
      () => parseSmsBackupPayload(JSON.stringify(convExtra)),
      /unknown key/,
    );
  });

  test("rejects missing required keys", () => {
    const payload = mobileSmsPayload();
    const conv = payload.conversations[0] as unknown as Record<
      string,
      unknown
    >;
    delete conv.addressesCsv;
    assert.throws(
      () => parseSmsBackupPayload(JSON.stringify(payload)),
      /missing key "addressesCsv"/,
    );
  });

  test("rejects bad JSON, non-objects, and wrong versions", () => {
    assert.throws(() => parseSmsBackupPayload("not json"), /invalid JSON/);
    assert.throws(() => parseSmsBackupPayload("[1,2]"), /must be an object/);
    const wrongVersion = mobileSmsPayload();
    wrongVersion.header.version = 2;
    assert.throws(
      () => parseSmsBackupPayload(JSON.stringify(wrongVersion)),
      /unsupported backup version 2/,
    );
  });

  test("unknown enum ints fall back to the phone's defaults", () => {
    const payload = mobileSmsPayload();
    payload.messages[0].type = 9;
    payload.messages[0].direction = 7;
    payload.messages[0].status = 99;
    const parsed = parseSmsBackupPayload(JSON.stringify(payload));
    assert.equal(parsed.messages[0].type, 0);
    assert.equal(parsed.messages[0].direction, 0);
    assert.equal(parsed.messages[0].status, 0);
  });

  test("enforces the conversation cap", () => {
    const one = mobileSmsPayload().conversations[0];
    const payload = mobileSmsPayload({
      conversations: Array.from(
        { length: MAX_RESTORE_CONVERSATIONS + 1 },
        (_, i) => ({ ...one, id: i + 1 }),
      ),
      messages: [],
    });
    assert.throws(
      () => parseSmsBackupPayload(JSON.stringify(payload)),
      /payload too large/,
    );
  });
});

describe("parseNotesBackupPayload", () => {
  test("accepts a mobile-shaped payload", () => {
    const parsed = parseNotesBackupPayload(
      JSON.stringify(mobileNotesPayload()),
    );
    assert.equal(parsed.notes[0].title, "Groceries");
    assert.equal(parsed.messages[0].body, "milk");
    assert.equal(parsed.attachments[0].sizeBytes, 4);
  });

  test("rejects unknown keys and missing required keys", () => {
    const payload = mobileNotesPayload();
    const withExtra = {
      ...payload,
      notes: [{ ...payload.notes[0], extra: 1 }],
    };
    assert.throws(
      () => parseNotesBackupPayload(JSON.stringify(withExtra)),
      /unknown key/,
    );
    const missing = mobileNotesPayload();
    const entry = missing.notes[0] as unknown as Record<string, unknown>;
    delete entry.title;
    assert.throws(
      () => parseNotesBackupPayload(JSON.stringify(missing)),
      /missing key "title"/,
    );
  });

  test("rejects blank note uuids/titles", () => {
    const payload = mobileNotesPayload();
    payload.notes[0].title = "";
    assert.throws(
      () => parseNotesBackupPayload(JSON.stringify(payload)),
      /blank uuid or title/,
    );
  });

  test("rejects an over-long attachment base64", () => {
    const payload = mobileNotesPayload();
    payload.attachments[0].dataBase64 = "A".repeat(
      MAX_ATTACHMENT_BASE64_LENGTH + 1,
    );
    assert.throws(
      () => parseNotesBackupPayload(JSON.stringify(payload)),
      /too large/,
    );
  });

  test("rejects a wrong header version", () => {
    const payload = mobileNotesPayload();
    payload.header.version = 3;
    assert.throws(
      () => parseNotesBackupPayload(JSON.stringify(payload)),
      /unsupported backup version 3/,
    );
  });
});

describe("userFacingBackupError", () => {
  test("maps decrypt failures to the passphrase hint", () => {
    assert.equal(
      userFacingBackupError(new Error("decrypt failed: bad tag")),
      "Wrong passphrase, or the backup file is damaged.",
    );
  });

  test("passes other errors through", () => {
    assert.equal(
      userFacingBackupError(new Error("payload too large")),
      "payload too large",
    );
    assert.equal(userFacingBackupError("plain string"), "plain string");
  });
});
