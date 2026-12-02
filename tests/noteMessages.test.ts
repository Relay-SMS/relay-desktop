/**
 * node:test for the note-entry merge in `src/lib/noteMessages.ts`:
 * a live `note_message_new` push appends a new entry, and updates
 * in place an entry already shown — the desktop-saved media entry
 * whose ack reconciled the text-only row before the push carrying
 * its attachments arrived. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/noteMessages.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeNoteMessageNew,
  mergeNoteThreadMessages,
  reconcileNoteMessage,
} from "../src/lib/noteMessages.ts";
import type { NoteMessage, SyncAttachment } from "../src/lib/types.ts";

function attachment(overrides: Partial<SyncAttachment> = {}): SyncAttachment {
  return {
    id: "3",
    messageId: "55",
    mimeType: "image/png",
    fileName: "shot.png",
    sizeBytes: 1234,
    width: 800,
    height: 600,
    durationMs: null,
    localPath: null,
    isNote: true,
    ...overrides,
  };
}

function entry(overrides: Partial<NoteMessage> = {}): NoteMessage {
  return {
    id: "55",
    noteId: "1",
    body: "caption",
    timestamp: 3000,
    ...overrides,
  };
}

describe("mergeNoteMessageNew", () => {
  test("appends an entry whose id is new (saved on the phone)", () => {
    const shown = [entry({ id: "54", body: "before" })];
    const pushed = entry({ syncAttachments: [attachment()] });
    const next = mergeNoteMessageNew(shown, pushed);
    assert.deepEqual(
      next.map((m) => m.id),
      ["54", "55"],
    );
    assert.equal(next[1].syncAttachments?.[0].mimeType, "image/png");
  });

  test("the push after the ack merges its attachments over the text-only row", () => {
    // The reported bug: drag an image into a note on desktop, send
    // — the ack reconciled the optimistic row to id 55 with no
    // attachments, then the push carrying the image was deduped
    // away and the image never showed on desktop.
    const ackRow = entry({ clientMessageId: "key-1" });
    const pushed = entry({
      clientMessageId: "key-1",
      syncAttachments: [attachment()],
    });
    const next = mergeNoteMessageNew([ackRow], pushed);
    assert.equal(next.length, 1);
    assert.equal(next[0].syncAttachments?.length, 1);
    assert.equal(next[0].syncAttachments?.[0].id, "3");
    assert.equal(next[0].syncAttachments?.[0].isNote, true);
  });

  test("a downloaded attachment keeps its cached path over a metadata push", () => {
    const shown = entry({
      syncAttachments: [attachment({ localPath: "attachments/hub/note-3.png" })],
    });
    const pushed = entry({ syncAttachments: [attachment()] });
    const next = mergeNoteMessageNew([shown], pushed);
    assert.equal(
      next[0].syncAttachments?.[0].localPath,
      "attachments/hub/note-3.png",
    );
  });

  test("an attachment-less push does not strip shown attachments", () => {
    const shown = entry({ syncAttachments: [attachment()] });
    const next = mergeNoteMessageNew([shown], entry({ body: "edited" }));
    assert.equal(next[0].body, "edited");
    assert.equal(next[0].syncAttachments?.length, 1);
  });

  test("fields the push omits keep the shown values; a stale save error clears", () => {
    const shown = entry({
      replyToMessageId: "54",
      replyTo: { sender: "You", body: "original" },
      saveError: "Couldn't reach your phone.",
    });
    const next = mergeNoteMessageNew([shown], entry());
    assert.equal(next[0].replyToMessageId, "54");
    assert.deepEqual(next[0].replyTo, { sender: "You", body: "original" });
    assert.equal(next[0].saveError, undefined);
  });
});

describe("reconcileNoteMessage (paste post-send)", () => {
  const preview = {
    kind: "photo" as const,
    url: "blob:preview",
    width: 800,
    height: 600,
    title: "shot.png",
  };

  test("the text-only ack keeps the staged preview", () => {
    const optimistic = entry({
      id: "local-key-1",
      clientMessageId: "key-1",
      attachment: preview,
    });
    const ack = entry({ clientMessageId: "key-1" });
    const next = reconcileNoteMessage(optimistic, ack);
    assert.equal(next.id, "55");
    assert.deepEqual(next.attachment, preview);
    assert.equal(next.syncAttachments, undefined);
  });

  test("synced attachments replace the preview (no double image)", () => {
    const optimistic = entry({
      id: "local-key-1",
      clientMessageId: "key-1",
      attachment: preview,
    });
    const pushed = entry({
      clientMessageId: "key-1",
      syncAttachments: [attachment()],
    });
    const next = reconcileNoteMessage(optimistic, pushed);
    assert.equal(next.attachment, undefined);
    assert.equal(next.syncAttachments?.length, 1);
  });

  test("the push after the ack drops the preview it kept", () => {
    const ackRow = entry({ clientMessageId: "key-1", attachment: preview });
    const pushed = entry({
      clientMessageId: "key-1",
      syncAttachments: [attachment()],
    });
    const next = mergeNoteMessageNew([ackRow], pushed);
    assert.equal(next[0].attachment, undefined);
    assert.equal(next[0].syncAttachments?.length, 1);
  });
});

describe("mergeNoteThreadMessages (attachment refresh re-pull)", () => {
  const preview = {
    kind: "photo" as const,
    url: "blob:preview",
    width: 800,
    height: 600,
    title: "shot.png",
  };

  test("a re-pull that still predates the attachments keeps the preview and optimistic rows", () => {
    const shown = [
      entry({ attachment: preview }),
      entry({ id: "local-key-2", body: "saving" }),
    ];
    const next = mergeNoteThreadMessages(shown, [entry()]);
    assert.deepEqual(
      next.map((m) => m.id),
      ["55", "local-key-2"],
    );
    assert.deepEqual(next[0].attachment, preview);
  });

  test("a re-pull carrying the attachments replaces the preview with the synced rows", () => {
    const shown = [entry({ attachment: preview })];
    const incoming = [
      entry({
        body: "",
        syncAttachments: [
          attachment({
            mimeType: "text/x-vcard",
            fileName: "ada.vcf",
            width: null,
            height: null,
          }),
        ],
      }),
    ];
    const next = mergeNoteThreadMessages(shown, incoming);
    assert.equal(next[0].attachment, undefined);
    assert.equal(next[0].syncAttachments?.[0].fileName, "ada.vcf");
    assert.equal(next[0].syncAttachments?.[0].isNote, true);
  });

  test("a downloaded attachment keeps its cached path over a metadata re-pull", () => {
    const shown = [
      entry({
        syncAttachments: [
          attachment({ localPath: "attachments/hub/note-3.png" }),
        ],
      }),
    ];
    const next = mergeNoteThreadMessages(shown, [
      entry({ syncAttachments: [attachment()] }),
    ]);
    assert.equal(
      next[0].syncAttachments?.[0].localPath,
      "attachments/hub/note-3.png",
    );
  });
});
