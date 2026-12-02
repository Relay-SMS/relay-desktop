/**
 * node:test for the paste splitter in `src/lib/composerPaste.ts`
 * (round 53). Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/composerPaste.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  dragCarriesFiles,
  insertPastedText,
  splitPastedFiles,
} from "../src/lib/composerPaste.ts";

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

describe("insertPastedText", () => {
  test("inserts at the caret and lands the caret after the text", () => {
    assert.deepEqual(insertPastedText("helo", 3, 3, "l"), {
      value: "hello",
      caret: 4,
    });
  });

  test("replaces the selection, either direction", () => {
    assert.deepEqual(insertPastedText("hello world", 6, 11, "there"), {
      value: "hello there",
      caret: 11,
    });
    assert.deepEqual(insertPastedText("hello world", 11, 6, "there"), {
      value: "hello there",
      caret: 11,
    });
  });

  test("strips line breaks like the single-line input does natively", () => {
    assert.deepEqual(insertPastedText("", 0, 0, "one\r\ntwo\nthree"), {
      value: "onetwothree",
      caret: 11,
    });
  });

  test("a missing selection appends; out-of-range clamps", () => {
    assert.deepEqual(insertPastedText("hi", null, null, "!"), {
      value: "hi!",
      caret: 3,
    });
    assert.deepEqual(insertPastedText("hi", 99, 99, "!"), {
      value: "hi!",
      caret: 3,
    });
  });
});
