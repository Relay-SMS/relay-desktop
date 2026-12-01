/**
 * node:test for the chat-background image files in
 * `src/lib/chatBackgroundFiles.ts` (the fs-plugin writes under the
 * test temp dir via the stubs). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/chatBackgroundFiles.test.ts
 */
import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFsRoot } from "./stubs/root.mjs";
import {
  chatBackgroundFileExists,
  chatBackgroundImageUrl,
  deleteChatBackgroundFile,
  saveChatBackgroundImage,
} from "../src/lib/chatBackgroundFiles.ts";
import { chatBackgroundRelativePath } from "../src/lib/chatBackground.ts";

/** A fresh app-data root for one test (removed afterwards). */
async function freshRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "relay-chat-background-"));
  setFsRoot(root);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

describe("chatBackgroundFiles", () => {
  test("saving writes the bytes under chat_backgrounds/<id>.jpg", async (t) => {
    const root = await freshRoot(t);
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const relativePath = await saveChatBackgroundImage("123", bytes);
    assert.equal(relativePath, "chat_backgrounds/123.jpg");
    assert.equal(relativePath, chatBackgroundRelativePath("123"));
    const onDisk = await readFile(join(root, relativePath));
    assert.deepEqual(new Uint8Array(onDisk), bytes);
  });

  test("saving twice overwrites (one file per conversation)", async (t) => {
    const root = await freshRoot(t);
    await saveChatBackgroundImage("123", new Uint8Array([1, 1, 1]));
    await saveChatBackgroundImage("123", new Uint8Array([2, 2, 2, 2]));
    const onDisk = await readFile(join(root, "chat_backgrounds/123.jpg"));
    assert.deepEqual(new Uint8Array(onDisk), new Uint8Array([2, 2, 2, 2]));
  });

  test("deleting removes the file (and is a no-op when absent)", async (t) => {
    const root = await freshRoot(t);
    const relativePath = await saveChatBackgroundImage(
      "123",
      new Uint8Array([9, 9]),
    );
    assert.notEqual(relativePath, null);
    await deleteChatBackgroundFile(relativePath!);
    await assert.rejects(stat(join(root, relativePath!)));
    // Deleting again (or a never-written file) does not throw.
    await deleteChatBackgroundFile(relativePath!);
    await deleteChatBackgroundFile("chat_backgrounds/999.jpg");
  });

  test("the image URL resolves to an asset URL for the file", async (t) => {
    await freshRoot(t);
    const relativePath = await saveChatBackgroundImage(
      "123",
      new Uint8Array([7, 7, 7]),
    );
    const url = await chatBackgroundImageUrl(relativePath!);
    assert.ok(url !== null);
    assert.ok(url!.startsWith("asset://"));
    assert.ok(url!.includes("chat_backgrounds"));
  });

  test("a failed asset URL falls back to a blob URL (round 72)", async (t) => {
    // The asset protocol doesn't serve the file on the device (the
    // probe fails) — the background must still show via the blob
    // fallback, the same fallback every media element carries.
    await freshRoot(t);
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
    const relativePath = await saveChatBackgroundImage("124", bytes);
    const url = await chatBackgroundImageUrl(
      relativePath!,
      async () => false,
    );
    assert.ok(url !== null);
    assert.ok(url!.startsWith("blob:"));
    // The blob URL carries the file's bytes.
    const res = await fetch(url!);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
  });

  test("a loading asset URL is used as-is (round 72)", async (t) => {
    await freshRoot(t);
    const relativePath = await saveChatBackgroundImage(
      "125",
      new Uint8Array([8, 8, 8]),
    );
    const url = await chatBackgroundImageUrl(
      relativePath!,
      async () => true,
    );
    assert.ok(url !== null);
    assert.ok(url!.startsWith("asset://"));
  });

  test("a blob fallback is reused on the next resolve (round 72)", async (t) => {
    // Once a path has fallen back to a blob URL, a remount goes
    // straight to the blob instead of failing the asset URL again.
    await freshRoot(t);
    const relativePath = await saveChatBackgroundImage(
      "126",
      new Uint8Array([5, 5, 5]),
    );
    const first = await chatBackgroundImageUrl(
      relativePath!,
      async () => false,
    );
    assert.ok(first !== null && first.startsWith("blob:"));
    const second = await chatBackgroundImageUrl(
      relativePath!,
      async () => {
        throw new Error("probe must not run for a cached blob URL");
      },
    );
    assert.equal(second, first);
  });

  test("chatBackgroundFileExists: true for a saved file, false when absent", async (t) => {
    // The self-heal check (the popup clears a dangling store entry
    // only when the file is confirmed absent): a just-saved file
    // reads back as present, a never-written path as absent.
    await freshRoot(t);
    const relativePath = await saveChatBackgroundImage(
      "127",
      new Uint8Array([6, 6, 6]),
    );
    assert.equal(await chatBackgroundFileExists(relativePath!), true);
    assert.equal(
      await chatBackgroundFileExists("chat_backgrounds/999.jpg"),
      false,
    );
    await deleteChatBackgroundFile(relativePath!);
    assert.equal(await chatBackgroundFileExists(relativePath!), false);
  });
});
