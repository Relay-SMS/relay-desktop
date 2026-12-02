/**
 * node:test for the Rust clipboard read in
 * `src/lib/clipboardPaste.ts` (the Linux/Wayland paste path —
 * WebKitGTK's DOM paste event carries no files for a clipboard
 * image, so the composer asks Rust instead). The `invoke` is
 * answered by the `tauri-api-core` stub; the real Rust command
 * is CI-only. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/clipboardPaste.test.ts
 */
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { readClipboardPaste } = await import("../src/lib/clipboardPaste.ts");
const coreStub = await import("./stubs/tauri-api-core.mjs");

/** base64url of the given bytes (the Rust command's return shape). */
function base64url(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("readClipboardPaste", () => {
  beforeEach(() => {
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
  });

  test("an image clipboard becomes a PNG file, text dropped", async () => {
    coreStub.setInvokeImpl((cmd, args) => {
      assert.equal(cmd, "read_clipboard_paste");
      assert.equal(args, undefined);
      return {
        imagePngBase64url: base64url([0x89, 0x50, 0x4e, 0x47]),
        text: null,
      };
    });
    const paste = await readClipboardPaste();
    assert.equal(paste.text, null);
    assert.equal(paste.image?.name, "pasted-image.png");
    assert.equal(paste.image?.type, "image/png");
    assert.equal(paste.image?.size, 4);
  });

  test("a text clipboard returns the text, no image", async () => {
    coreStub.setInvokeImpl(() => ({
      imagePngBase64url: null,
      text: "hello",
    }));
    assert.deepEqual(await readClipboardPaste(), {
      image: null,
      text: "hello",
    });
  });

  test("an empty clipboard returns both null", async () => {
    coreStub.setInvokeImpl(() => ({ imagePngBase64url: null, text: null }));
    assert.deepEqual(await readClipboardPaste(), { image: null, text: null });
  });

  test("an unservable image rejects with the words to show", async () => {
    coreStub.setInvokeImpl(() => {
      throw new Error("that image is too big to send");
    });
    await assert.rejects(readClipboardPaste(), /too big to send/);
  });
});
