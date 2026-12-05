/**
 * node:test for E2E edit/delete eligibility + preview recomputation
 * (`src/lib/messageEditDelete.ts`). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/messageEditDelete.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { canEditOrDeleteForEveryone, previewAfterMessageChange } =
  await import("../src/lib/messageEditDelete.ts");

function message(overrides = {}) {
  return {
    id: "10",
    conversationId: "123",
    body: "hello",
    isOutgoing: true,
    timestamp: 1000,
    status: "delivered",
    encrypted: true,
    e2eMessageId: "e2e-10",
    ...overrides,
  };
}

describe("canEditOrDeleteForEveryone", () => {
  test("own encrypted text with an e2e id is eligible", () => {
    assert.equal(canEditOrDeleteForEveryone(message()), true);
  });

  test("incoming, plain, id-less, attachment and local rows are not", () => {
    assert.equal(
      canEditOrDeleteForEveryone(message({ isOutgoing: false })),
      false,
    );
    assert.equal(
      canEditOrDeleteForEveryone(message({ encrypted: false })),
      false,
    );
    assert.equal(
      canEditOrDeleteForEveryone(message({ e2eMessageId: undefined })),
      false,
    );
    assert.equal(
      canEditOrDeleteForEveryone(message({ e2eMessageId: "" })),
      false,
    );
    assert.equal(
      canEditOrDeleteForEveryone(
        message({
          syncAttachments: [
            {
              id: "a1",
              messageId: "10",
              mimeType: "image/png",
              fileName: null,
              sizeBytes: 1,
              width: null,
              height: null,
              durationMs: null,
              localPath: null,
            },
          ],
        }),
      ),
      false,
    );
    assert.equal(
      canEditOrDeleteForEveryone(message({ id: "local-abc" })),
      false,
    );
    assert.equal(
      canEditOrDeleteForEveryone(message({ decryptFailed: true })),
      false,
    );
    assert.equal(canEditOrDeleteForEveryone(message({ body: "  " })), false);
  });
});

describe("previewAfterMessageChange", () => {
  const older = message({ id: "9", body: "older", timestamp: 900 });
  const latest = message({ id: "10", body: "edited", timestamp: 1000 });

  test("editing the latest message updates the preview text", () => {
    assert.deepEqual(
      previewAfterMessageChange(
        [older, latest],
        { timestamp: 1000, previousBody: "hello" },
        "hello",
        1000,
      ),
      { lastMessage: "edited", lastMessageAt: 1000 },
    );
  });

  test("deleting the latest message falls back to the previous one", () => {
    assert.deepEqual(
      previewAfterMessageChange(
        [older],
        { timestamp: 1000, previousBody: "hello" },
        "hello",
        1000,
      ),
      { lastMessage: "older", lastMessageAt: 900 },
    );
  });

  test("deleting the only message clears the text, keeps the time", () => {
    assert.deepEqual(
      previewAfterMessageChange(
        [],
        { timestamp: 1000, previousBody: "hello" },
        "hello",
        1000,
      ),
      { lastMessage: "", lastMessageAt: 1000 },
    );
  });

  test("changing an older message leaves the preview alone", () => {
    assert.equal(
      previewAfterMessageChange(
        [older, latest],
        { timestamp: 900, previousBody: "older" },
        "edited",
        1000,
      ),
      null,
    );
  });
});
