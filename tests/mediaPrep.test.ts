/**
 * node:test for the pure budget math in `src/lib/mediaPrep.ts` — the
 * port of the phone's `MmsAttachmentBudget`. Run with plain node
 * (no test framework in package.json):
 *
 *   node --test tests/mediaPrep.test.ts
 *
 * The canvas ladder and the GIF walk need a browser / the Tauri
 * webview and are device-verified, not covered here.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  MIN_IMAGE_BYTES,
  MMS_PAYLOAD_CAP_BYTES,
  partParImage,
  utf8ByteLength,
} from "../src/lib/mediaPrep.ts";

describe("partParImage (the phone's budget split)", () => {
  test("one photo gets the cap minus the text", () => {
    // "Hello" is 5 bytes; the share is 280 KB − 5 B.
    assert.equal(
      partParImage(5, 0, 1),
      MMS_PAYLOAD_CAP_BYTES - 5,
    );
  });

  test("the share splits evenly across images", () => {
    const share = partParImage(0, 0, 2);
    assert.equal(share, Math.floor(MMS_PAYLOAD_CAP_BYTES / 2));
  });

  test("non-compressible attachments are served first", () => {
    // A 100 KB video leaves 180 KB for two photos: 90 KB each.
    const share = partParImage(0, 100 * 1024, 2);
    assert.equal(share, 90 * 1024);
  });

  test("three photos fit, eight do not (48 KB minimum share)", () => {
    // 280 / 3 ≈ 93 KB — comfortably above the 48 KB floor.
    assert.ok(partParImage(0, 0, 3) >= MIN_IMAGE_BYTES);
    // 280 / 8 = 35 KB — below the floor, a refusal.
    assert.ok(partParImage(0, 0, 8) < MIN_IMAGE_BYTES);
    // 280 / 5 = 56 KB — five fit.
    assert.ok(partParImage(0, 0, 5) >= MIN_IMAGE_BYTES);
    // 280 / 6 ≈ 46.6 KB — six do not.
    assert.ok(partParImage(0, 0, 6) < MIN_IMAGE_BYTES);
  });

  test("text + files over the cap leave a negative share", () => {
    assert.ok(partParImage(0, MMS_PAYLOAD_CAP_BYTES + 1, 1) < 0);
  });

  test("zero images share nothing", () => {
    assert.equal(partParImage(0, 0, 0), 0);
  });

  test("the minimum share is 48 KB", () => {
    assert.equal(MIN_IMAGE_BYTES, 48 * 1024);
    assert.equal(MMS_PAYLOAD_CAP_BYTES, 280 * 1024);
  });
});

describe("utf8ByteLength", () => {
  test("ASCII is one byte per character", () => {
    assert.equal(utf8ByteLength("Hello"), 5);
  });

  test("emoji cost four bytes each", () => {
    assert.equal(utf8ByteLength("😂"), 4);
    assert.equal(utf8ByteLength("Hi 😂"), 7);
  });

  test("empty text costs nothing", () => {
    assert.equal(utf8ByteLength(""), 0);
  });
});
