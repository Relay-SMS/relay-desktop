/**
 * node:test for the round-69 note-media engine path in
 * `src/lib/sync.ts` (`saveNoteMedia`): a note entry saved WITH
 * staged attachments — photos/files/voice through the same
 * prepare → upload → save shape as `sendMedia`, with the wire
 * array on `save_note_message` (the phone stores them as note
 * attachments, encrypted with the note key). The upload handshake
 * (ready → chunks → done) is driven with sync frames, like the
 * phone would answer them. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/syncNoteMedia.test.ts
 */
import { register } from "node:module";

register("./sync-notes-hooks.mjs", import.meta.url);

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

// The downloader uses `window.setTimeout` for its stall timer —
// node has no `window`, so the global stands in (same pattern as
// `tests/attachments.test.ts`).
(globalThis as unknown as { window: unknown }).window = globalThis;

const { SyncEngine } = await import("../src/lib/sync.ts");
const dbStub = await import("./stubs/sync-notes-db.mjs");
const linkStub = await import("./stubs/sync-link.mjs");
const cacheHubStub = await import("./stubs/sync-cache-hub.mjs");
const { MMS_CAP_MESSAGE } = await import("../src/lib/mediaPrep.ts");

const HUB_ID = "hub-1";

/** Every callback, recording the note ones the tests assert on. */
function makeCallbacks(events) {
  const noop = () => {};
  return {
    onSyncUi: noop,
    onConversations: noop,
    onMessages: noop,
    onThreadMessages: noop,
    onConversationUpsert: noop,
    onConversationDeleted: noop,
    onConversationCreated: noop,
    onConversationCreateFailed: noop,
    onNotes: (notes) => events.notes.push(notes.map((n) => n.id)),
    onNoteMessages: (messages) =>
      events.noteMessages.push(
        Object.fromEntries(
          Object.entries(messages).map(([id, rows]) => [
            id,
            rows.map((m) => m.id),
          ]),
        ),
      ),
    onNoteThreadMessages: (noteId, messages) =>
      events.noteThread.push({
        noteId,
        ids: messages.map((m) => m.id),
      }),
    onNoteUpsert: (note) => events.noteUpsert.push(note.id),
    onNoteDeleted: (noteId) => events.noteDeleted.push(noteId),
    onNoteCreated: (noteId) => events.noteCreated.push(noteId),
    onNoteCreateFailed: (info) => events.noteCreateFailed.push(info),
    onNoteMessageNew: (message) => events.noteMessageNew.push(message.id),
    onNoteMessageUpdated: (noteId, message) =>
      events.noteMessageUpdated.push({ noteId, id: message.id }),
    onNoteMessageDeleted: (noteId, messageId) =>
      events.noteMessageDeleted.push({ noteId, messageId }),
    onOptimisticNoteMessage: (message) =>
      events.optimistic.push(message.id),
    onNoteMessageReconciled: (localId, message) =>
      events.reconciled.push({ localId, id: message.id }),
    onNoteMessageFailed: (info) => events.noteMessageFailed.push(info),
    onNoteActionReverted: (info) => events.noteActionReverted.push(info),
    onNoteAttachmentReady: noop,
    onMessageNew: noop,
    onMessageUpdated: noop,
    onConversationRead: noop,
    onOptimisticMessage: noop,
    onSendReconciled: noop,
    onSendFailed: noop,
    onActionReverted: noop,
    onCategoryMutes: noop,
    onScheduleConfirmed: noop,
    onScheduleFailed: noop,
    onScheduleFired: noop,
    onScheduleCancelled: noop,
    onScheduleCancelFailed: noop,
    onAttachmentReady: noop,
    onAttachmentProgress: noop,
    onAttachmentFailed: noop,
    onAttachmentEmpty: noop,
    onContactsChanged: noop,
    onContactPhotoFailed: noop,
    onContactPhotoSaved: noop,
    onIncomingCall: noop,
    onCallDialFailed: noop,
  };
}

function freshEvents() {
  return {
    notes: [],
    noteMessages: [],
    noteThread: [],
    noteUpsert: [],
    noteDeleted: [],
    noteCreated: [],
    noteCreateFailed: [],
    noteMessageNew: [],
    noteMessageUpdated: [],
    noteMessageDeleted: [],
    optimistic: [],
    reconciled: [],
    noteMessageFailed: [],
    noteActionReverted: [],
  };
}

async function makeEngine(events) {
  const engine = new SyncEngine(makeCallbacks(events));
  assert.equal(await engine.init(), true);
  return engine;
}

/** First connect + an empty sync run, leaving the engine `live`. */
async function driveToLive(engine, hubId = HUB_ID) {
  await engine.handleConnection({ state: "connected", hub_id: hubId });
  await linkStub.emitSyncMessage({
    type: "sync_started",
    mode: "full",
    total_messages: 0,
    hub_is_default_sms: true,
  });
  await linkStub.emitSyncMessage({ type: "sync_complete" });
}

/** Poll until `fn` returns a truthy value (or time out). */
async function waitFor(fn, label) {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Answer one upload's handshake like the phone would: `ready` once
 * the start lands, `done` once the chunks stream. The client key
 * comes from the optimistic row id (`local-<key>`).
 */
async function driveUpload(key, index = 0) {
  await waitFor(
    () =>
      linkStub
        .getUploadAttachmentStartCalls()
        .find((c) => c.clientMessageId === key && c.index === index),
    "upload start",
  );
  await linkStub.emitSyncMessage({
    type: "attachment_upload_ready",
    client_message_id: key,
    index,
  });
  await waitFor(
    () =>
      linkStub
        .getUploadAttachmentChunkCalls()
        .find((c) => c.clientMessageId === key && c.index === index),
    "upload chunks",
  );
  await linkStub.emitSyncMessage({
    type: "attachment_upload_done",
    client_message_id: key,
    index,
  });
}

describe("saveNoteMedia", () => {
  beforeEach(() => {
    dbStub.resetSyncNotesDb();
    linkStub.resetSyncLink();
    cacheHubStub.resetCacheHub();
  });

  test("a file staged on a note uploads first, then saves with the wire array", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    const promise = engine.saveNoteMedia("1", "caption", [
      { kind: "file", file },
    ]);
    const localId = await waitFor(
      () => events.optimistic[0],
      "optimistic note row",
    );
    const key = localId.slice("local-".length);
    await driveUpload(key);
    const result = await promise;

    assert.deepEqual(result, { ok: true });
    const starts = linkStub.getUploadAttachmentStartCalls();
    assert.equal(starts.length, 1);
    assert.equal(starts[0].mimeType, "text/plain");
    assert.equal(starts[0].fileName, "note.txt");
    assert.equal(starts[0].sizeBytes, 5);
    assert.match(starts[0].sha256, /^[0-9a-f]{64}$/);
    const chunks = linkStub.getUploadAttachmentChunkCalls();
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].isFinal, true);
    const saves = linkStub.getSaveNoteMessageCalls();
    assert.equal(saves.length, 1);
    assert.equal(saves[0].clientMessageId, key);
    assert.equal(saves[0].noteId, "1");
    assert.equal(saves[0].body, "caption");
    assert.deepEqual(saves[0].attachments, [
      {
        upload_index: 0,
        mime_type: "text/plain",
        file_name: "note.txt",
      },
    ]);
    engine.dispose();
  });

  test("a media save with a reply carries the quoted id (round 71, item 18)", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    const promise = engine.saveNoteMedia(
      "1",
      "caption",
      [{ kind: "file", file }],
      "10",
      { sender: "You", body: "original" },
    );
    const localId = await waitFor(
      () => events.optimistic[0],
      "optimistic note row",
    );
    const key = localId.slice("local-".length);
    await driveUpload(key);
    const result = await promise;

    assert.deepEqual(result, { ok: true });
    const saves = linkStub.getSaveNoteMessageCalls();
    assert.equal(saves.length, 1);
    assert.equal(saves[0].replyToMessageId, "10");
    // The optimistic row carries the snapshot, so the quote renders
    // at once — the stored row after the ack keeps it.
    await linkStub.emitSyncMessage({
      type: "note_message_saved",
      client_message_id: key,
      note_id: "1",
      message_id: "55",
    });
    const reconciled = await dbStub.getNoteMessageById("55");
    assert.deepEqual(reconciled?.replyTo, {
      sender: "You",
      body: "original",
    });
    engine.dispose();
  });

  test("a voice-only note entry uploads as audio/3gpp with duration_ms", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
    const file = new File([bytes as BlobPart], "Voice message", {
      type: "audio/3gpp",
    });
    const promise = engine.saveNoteMedia("1", "", [
      { kind: "voice", file, durationMs: 4000 },
    ]);
    const localId = await waitFor(
      () => events.optimistic[0],
      "optimistic note row",
    );
    const key = localId.slice("local-".length);
    await driveUpload(key);
    const result = await promise;

    assert.deepEqual(result, { ok: true });
    const saves = linkStub.getSaveNoteMessageCalls();
    assert.equal(saves.length, 1);
    assert.equal(saves[0].body, "");
    assert.deepEqual(saves[0].attachments, [
      {
        upload_index: 0,
        mime_type: "audio/3gpp",
        file_name: "Voice message",
        duration_ms: 4000,
      },
    ]);
    engine.dispose();
  });

  test("an oversize file is refused with the phone's words and sends nothing", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const big = new File([new Uint8Array(300 * 1024)], "big.bin", {
      type: "application/octet-stream",
    });
    const result = await engine.saveNoteMedia("1", "caption", [
      { kind: "file", file: big },
    ]);

    assert.deepEqual(result, { ok: false, message: MMS_CAP_MESSAGE });
    assert.deepEqual(events.optimistic, []);
    assert.equal(linkStub.getUploadAttachmentStartCalls().length, 0);
    assert.equal(linkStub.getSaveNoteMessageCalls().length, 0);
    engine.dispose();
  });

  test("nothing staged is a refusal, not an empty entry", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const result = await engine.saveNoteMedia("1", "caption", []);
    assert.deepEqual(result, { ok: false, message: "Nothing to send." });
    assert.deepEqual(events.optimistic, []);
    engine.dispose();
  });

  test("an upload error fails the row and never sends the save", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    const promise = engine.saveNoteMedia("1", "caption", [
      { kind: "file", file },
    ]);
    const localId = await waitFor(
      () => events.optimistic[0],
      "optimistic note row",
    );
    const key = localId.slice("local-".length);
    await waitFor(
      () =>
        linkStub
          .getUploadAttachmentStartCalls()
          .find((c) => c.clientMessageId === key),
      "upload start",
    );
    await linkStub.emitSyncMessage({
      type: "attachment_upload_error",
      client_message_id: key,
      index: 0,
      code: "internal",
      message: "Your phone couldn't receive this file.",
    });
    const result = await promise;

    assert.deepEqual(result, { ok: true });
    assert.equal(events.noteMessageFailed.length, 1);
    assert.equal(events.noteMessageFailed[0].messageId, localId);
    assert.equal(linkStub.getSaveNoteMessageCalls().length, 0);
    engine.dispose();
  });

  test("ack first, then the push: the attachment row still reaches the app", async () => {
    // The note-image display bug, engine half: the ack reconciles
    // the text-only optimistic row to the real id, and the live
    // push that follows is the first frame carrying the image.
    // The engine must deliver that push (onNoteMessageNew — the
    // app merges it over the ack row, see tests/noteMessages.test.ts)
    // and store the attachment, not swallow it as a duplicate.
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    const promise = engine.saveNoteMedia("1", "caption", [
      { kind: "file", file },
    ]);
    const localId = await waitFor(
      () => events.optimistic[0],
      "optimistic note row",
    );
    const key = localId.slice("local-".length);
    await driveUpload(key);
    await promise;

    await linkStub.emitSyncMessage({
      type: "note_message_saved",
      client_message_id: key,
      note_id: "1",
      message_id: "55",
    });
    assert.deepEqual(events.reconciled, [{ localId, id: "55" }]);
    // The ack row is text-only — no attachments yet.
    assert.equal(
      (await dbStub.getNoteMessageById("55"))?.syncAttachments,
      undefined,
    );

    await linkStub.emitSyncMessage({
      type: "note_message_new",
      message: {
        id: "55",
        note_id: "1",
        body: "caption",
        date: 3000,
        client_message_id: key,
        attachments: [
          {
            id: "3",
            mime_type: "image/png",
            file_name: "shot.png",
            size_bytes: 1234,
            width: 800,
            height: 600,
            duration_ms: null,
          },
        ],
      },
    });

    assert.deepEqual(events.noteMessageNew, ["55"]);
    const stored = await dbStub.getNoteMessageById("55");
    assert.deepEqual(
      (stored?.syncAttachments ?? []).map((a) => ({
        id: a.id,
        mimeType: a.mimeType,
        isNote: a.isNote,
      })),
      [{ id: "3", mimeType: "image/png", isNote: true }],
    );
    engine.dispose();
  });

  test("a failed media save retries with the same key AND the wire array", async () => {
    const events = freshEvents();
    const engine = await makeEngine(events);
    await driveToLive(engine);

    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    linkStub.failNextNoteCommand();
    const promise = engine.saveNoteMedia("1", "caption", [
      { kind: "file", file },
    ]);
    const localId = await waitFor(
      () => events.optimistic[0],
      "optimistic note row",
    );
    const key = localId.slice("local-".length);
    await driveUpload(key);
    await promise;
    // The save frame never left (the invoke threw) — the row failed
    // but the entry stays for retry.
    assert.equal(events.noteMessageFailed.length, 1);
    assert.equal(linkStub.getSaveNoteMessageCalls().length, 1);

    await engine.retryNoteSave(localId);
    const saves = linkStub.getSaveNoteMessageCalls();
    assert.equal(saves.length, 2);
    assert.equal(saves[1].clientMessageId, key);
    assert.deepEqual(saves[1].attachments, [
      {
        upload_index: 0,
        mime_type: "text/plain",
        file_name: "note.txt",
      },
    ]);
    engine.dispose();
  });
});
