/**
 * node:test for the E2E phase 2 wire mapping + rendering rules:
 * `mapWireConversation` / `mapWireMessage` in `src/lib/sync.ts`
 * carry the `encrypted` / `decrypt_failed` fields (a dropped flag
 * loses the lock badge, the "Relay message" placeholder, or the
 * undecryptable placeholder row), and the pure helpers in
 * `src/lib/e2e.ts` encode the badge / placeholder rules the list,
 * thread, and detail pane share. The engine runs against in-memory
 * `./db` / `./link` stubs (see `tests/sync-reconnect-hooks.mjs`,
 * registered below — the shared hook file is untouched). Run with
 * plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/e2eFlags.test.ts
 */
import { register } from "node:module";

register("./sync-reconnect-hooks.mjs", import.meta.url);

import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { mapWireConversation, mapWireMessage } = await import(
  "../src/lib/sync.ts"
);
const { ContactDirectory } = await import("../src/lib/contacts.ts");
const {
  DECRYPT_FAILED_TEXT,
  composerPlaceholderForConversation,
  showComposerLock,
  showEncryptedBadge,
} = await import("../src/lib/e2e.ts");

const directory = new ContactDirectory();

function wireConversation(overrides: Record<string, unknown> = {}) {
  return {
    id: "7",
    thread_id: 4242,
    addresses: ["+33612345678"],
    display_name: "Alice A",
    custom_name: null,
    title: "Alice",
    last_message_at: 1700000000000,
    last_message_preview: "hi",
    unread: 2,
    pinned: false,
    archived: false,
    muted: false,
    blocked: false,
    message_count: 9,
    pinned_message_id: null,
    pinned_message_at: null,
    ...overrides,
  };
}

function wireMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: "50",
    conversation_id: "7",
    address: "+33612345678",
    body: "hello",
    type: "sms",
    direction: "incoming",
    date: 1700000000000,
    date_sent: null,
    read: true,
    starred: false,
    status: "received",
    error_code: null,
    reply_to_message_id: null,
    reaction: null,
    attachments: [],
    ...overrides,
  };
}

describe("mapWireConversation E2E flags", () => {
  test("carries encrypted: true", () => {
    const mapped = mapWireConversation(
      wireConversation({ encrypted: true }),
      directory,
    );
    assert.equal(mapped?.encrypted, true);
  });

  test("defaults encrypted to false when the hub omits it", () => {
    // An older hub sends no `encrypted` key — the flag reads false,
    // never undefined-truthy, and the row renders plain.
    const mapped = mapWireConversation(wireConversation(), directory);
    assert.equal(mapped?.encrypted, false);
  });

  test("ignores a non-boolean encrypted value", () => {
    const mapped = mapWireConversation(
      wireConversation({ encrypted: "yes" }),
      directory,
    );
    assert.equal(mapped?.encrypted, false);
  });

  test("carries encrypted: true for a group (round 60 (s))", () => {
    // The render fix in ConversationAvatar only badges a group
    // when the flag lands: a group wire row with encrypted: true
    // (phone: every member ENCRYPTED, round 49) must keep the
    // flag through the mapping — a dropped flag would leave the
    // badge off even after the render fix.
    const mapped = mapWireConversation(
      wireConversation({
        addresses: ["+33612345678", "+33687654321"],
        encrypted: true,
      }),
      directory,
    );
    assert.equal(mapped?.isGroup, true);
    assert.equal(mapped?.encrypted, true);
  });

  test("a plain group maps encrypted: false (round 60 (s))", () => {
    const mapped = mapWireConversation(
      wireConversation({
        addresses: ["+33612345678", "+33687654321"],
        encrypted: false,
      }),
      directory,
    );
    assert.equal(mapped?.isGroup, true);
    assert.equal(mapped?.encrypted, false);
  });
});

describe("mapWireMessage E2E flags", () => {
  test("carries encrypted and decrypt_failed", () => {
    const mapped = mapWireMessage(
      wireMessage({ encrypted: true, decrypt_failed: true }),
      false,
      directory,
    );
    assert.equal(mapped?.encrypted, true);
    assert.equal(mapped?.decryptFailed, true);
  });

  test("defaults both flags to false when the hub omits them", () => {
    const mapped = mapWireMessage(wireMessage(), false, directory);
    assert.equal(mapped?.encrypted, false);
    assert.equal(mapped?.decryptFailed, false);
  });

  test("ignores non-boolean flag values", () => {
    const mapped = mapWireMessage(
      wireMessage({ encrypted: 1, decrypt_failed: "true" }),
      false,
      directory,
    );
    assert.equal(mapped?.encrypted, false);
    assert.equal(mapped?.decryptFailed, false);
  });
});

describe("showEncryptedBadge", () => {
  const base = {
    id: "7",
    title: "Alice",
    isGroup: false,
    participants: ["+33612345678"],
    lastMessage: "hi",
    lastMessageAt: 1700000000000,
    unread: 0,
  };

  test("badges an encrypted 1:1 conversation", () => {
    assert.equal(showEncryptedBadge({ ...base, encrypted: true }), true);
  });

  test("no badge when the flag is absent or false", () => {
    assert.equal(showEncryptedBadge(base), false);
    assert.equal(showEncryptedBadge({ ...base, encrypted: false }), false);
  });

  test("badges an encrypted group (round 49: every member uses Relay)", () => {
    assert.equal(
      showEncryptedBadge({ ...base, isGroup: true, encrypted: true }),
      true,
    );
  });

  test("no badge on a plain group", () => {
    assert.equal(
      showEncryptedBadge({ ...base, isGroup: true, encrypted: false }),
      false,
    );
    assert.equal(showEncryptedBadge({ ...base, isGroup: true }), false);
  });

  test("no badge on a note, even with a stray flag", () => {
    assert.equal(
      showEncryptedBadge({ ...base, isNote: true, encrypted: true }),
      false,
    );
  });
});

describe("showComposerLock", () => {
  const base = {
    id: "7",
    title: "Alice",
    isGroup: false,
    participants: ["+33612345678"],
    lastMessage: "hi",
    lastMessageAt: 1700000000000,
    unread: 0,
  };

  test("locks an encrypted 1:1 conversation", () => {
    assert.equal(showComposerLock({ ...base, encrypted: true }), true);
  });

  test("no lock when the flag is absent or false", () => {
    assert.equal(showComposerLock(base), false);
    assert.equal(showComposerLock({ ...base, encrypted: false }), false);
  });

  test("locks an encrypted group (round 49)", () => {
    assert.equal(
      showComposerLock({ ...base, isGroup: true, encrypted: true }),
      true,
    );
  });

  test("no lock on a plain group", () => {
    assert.equal(
      showComposerLock({ ...base, isGroup: true, encrypted: false }),
      false,
    );
  });

  test("no lock on a note, even with a stray flag", () => {
    assert.equal(
      showComposerLock({ ...base, isNote: true, encrypted: true }),
      false,
    );
  });
});

describe("composerPlaceholderForConversation", () => {
  const base = {
    id: "7",
    title: "Alice",
    isGroup: false,
    participants: ["+33612345678"],
    lastMessage: "hi",
    lastMessageAt: 1700000000000,
    unread: 0,
  };

  test("Relay message when encrypted", () => {
    assert.equal(
      composerPlaceholderForConversation({ ...base, encrypted: true }),
      "Relay message",
    );
  });

  test("Message when plain", () => {
    assert.equal(composerPlaceholderForConversation(base), "Message");
    assert.equal(
      composerPlaceholderForConversation({ ...base, encrypted: false }),
      "Message",
    );
  });

  test("Relay message for an encrypted group (round 49)", () => {
    assert.equal(
      composerPlaceholderForConversation({
        ...base,
        isGroup: true,
        encrypted: true,
      }),
      "Relay message",
    );
  });
});

describe("DECRYPT_FAILED_TEXT", () => {
  test("is the specified placeholder wording", () => {
    assert.equal(
      DECRYPT_FAILED_TEXT,
      "This message couldn't be decrypted.",
    );
  });
});
