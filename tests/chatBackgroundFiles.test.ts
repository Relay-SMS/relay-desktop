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
});
