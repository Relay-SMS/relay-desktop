/**
 * node:test for the round-62 item-15 dropped-file helpers in
 * `src/lib/fileDrop.ts` (the Tauri drag-drop path — see the module
 * header for why the DOM drop never fires in the app):
 *
 * - `mimeTypeForDroppedPath`: extension → MIME, case-insensitive,
 *   unknown / extensionless / hidden files read as generic binary.
 * - `fileNameForDroppedPath`: basename on either separator, with a
 *   fallback for a nameless path.
 * - `droppedPathsToFiles`: reads each path through the
 *   `read_dropped_file` invoke into a `File` (name + MIME from the
 *   path), counts unreadable paths instead of failing the drop,
 *   and keeps drop order.
 *
 * The `invoke` is answered by the `tauri-api-core` stub
 * (`setInvokeImpl`); the real Rust command is CI-only (no cargo on
 * this VM). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/fileDrop.test.ts
 */
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const {
  droppedPathsToFiles,
  fileNameForDroppedPath,
  mimeTypeForDroppedPath,
  readDroppedFile,
} = await import("../src/lib/fileDrop.ts");
const coreStub = await import("./stubs/tauri-api-core.mjs");

/** base64url of the given bytes (the Rust command's return shape). */
function base64url(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("round 62 item 15 — dropped-file helpers", () => {
  beforeEach(() => {
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
  });

  test("mimeTypeForDroppedPath maps image extensions", () => {
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/Pictures/photo.JPG"),
      "image/jpeg",
    );
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/Pictures/shot.png"),
      "image/png",
    );
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/Pictures/anim.gif"),
      "image/gif",
    );
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/Pictures/pic.webp"),
      "image/webp",
    );
  });

  test("mimeTypeForDroppedPath maps video, audio and documents", () => {
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/Videos/clip.mp4"),
      "video/mp4",
    );
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/Music/song.mp3"),
      "audio/mpeg",
    );
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/Docs/file.pdf"),
      "application/pdf",
    );
  });

  test("mimeTypeForDroppedPath falls back to octet-stream", () => {
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/file.unknownext"),
      "application/octet-stream",
    );
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/noextension"),
      "application/octet-stream",
    );
    assert.equal(
      mimeTypeForDroppedPath("/home/kristin/.gitignore"),
      "application/octet-stream",
    );
  });

  test("fileNameForDroppedPath takes the basename on either separator", () => {
    assert.equal(
      fileNameForDroppedPath("/home/kristin/Pictures/photo.jpg"),
      "photo.jpg",
    );
    assert.equal(
      fileNameForDroppedPath("C:\\Users\\kristin\\Pictures\\photo.jpg"),
      "photo.jpg",
    );
    assert.equal(fileNameForDroppedPath("photo.jpg"), "photo.jpg");
  });

  test("fileNameForDroppedPath falls back for a nameless path", () => {
    assert.equal(fileNameForDroppedPath("/"), "dropped-file");
    assert.equal(
      fileNameForDroppedPath("/home/kristin/Pictures/"),
      "Pictures",
    );
  });

  test("readDroppedFile builds a File with the path's name and MIME", async () => {
    coreStub.setInvokeImpl((cmd, args) => {
      assert.equal(cmd, "read_dropped_file");
      assert.deepEqual(args, { path: "/home/kristin/Pictures/photo.jpg" });
      return base64url([0x89, 0x50, 0x4e, 0x47]);
    });
    const file = await readDroppedFile("/home/kristin/Pictures/photo.jpg");
    assert.equal(file.name, "photo.jpg");
    assert.equal(file.type, "image/jpeg");
    assert.equal(file.size, 4);
  });

  test("droppedPathsToFiles keeps order and counts failures", async () => {
    coreStub.setInvokeImpl((cmd, args) => {
      if (args.path.endsWith("gone.png")) {
        throw new Error("could not read the file");
      }
      return base64url([1, 2, 3]);
    });
    const { files, failed } = await droppedPathsToFiles([
      "/home/kristin/a.png",
      "/home/kristin/gone.png",
      "/home/kristin/b.jpg",
    ]);
    assert.equal(failed, 1);
    assert.deepEqual(
      files.map((f) => f.name),
      ["a.png", "b.jpg"],
    );
    assert.deepEqual(
      files.map((f) => f.type),
      ["image/png", "image/jpeg"],
    );
  });

  test("droppedPathsToFiles with no paths reads nothing", async () => {
    const { files, failed } = await droppedPathsToFiles([]);
    assert.deepEqual(files, []);
    assert.equal(failed, 0);
    assert.deepEqual(coreStub.getInvokeCalls(), []);
  });
});
