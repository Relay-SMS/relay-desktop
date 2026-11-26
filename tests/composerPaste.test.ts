/**
 * node:test for the paste splitter in `src/lib/composerPaste.ts`
 * (round 53). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/composerPaste.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { dragCarriesFiles, splitPastedFiles } from "../src/lib/composerPaste.ts";

function file(name: string, type: string): File {
  return new File(["x"], name, { type });
}

describe("splitPastedFiles", () => {
  test("splits images from the rest", () => {
    const { images, others } = splitPastedFiles([
      file("photo.png", "image/png"),
      file("doc.pdf", "application/pdf"),
      file("shot.jpg", "image/jpeg"),
    ]);
    assert.deepEqual(
      images.map((f) => f.name),
      ["photo.png", "shot.jpg"],
    );
    assert.deepEqual(
      others.map((f) => f.name),
      ["doc.pdf"],
    );
  });

  test("names unnamed files, numbered past the first", () => {
    const { images, others } = splitPastedFiles([
      file("", "image/png"),
      file("", "image/png"),
      file("", "application/octet-stream"),
    ]);
    assert.deepEqual(
      images.map((f) => f.name),
      ["pasted-image.png", "pasted-image-2.png"],
    );
    assert.deepEqual(
      others.map((f) => f.name),
      ["pasted-file"],
    );
  });

  test("an empty clipboard splits empty", () => {
    assert.deepEqual(splitPastedFiles([]), { images: [], others: [] });
  });
});

describe("dragCarriesFiles", () => {
  test("a file drag carries files", () => {
    assert.equal(dragCarriesFiles(["Files"]), true);
    assert.equal(dragCarriesFiles(["text/uri-list", "Files"]), true);
  });

  test("a text drag carries no files", () => {
    assert.equal(dragCarriesFiles(["text/plain"]), false);
    assert.equal(dragCarriesFiles([]), false);
  });
});
