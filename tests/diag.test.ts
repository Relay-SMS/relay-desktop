/**
 * node:test for the error-log formatting in `src/lib/diag.ts` (pure
 * logic — the Tauri file sink and the Settings UI live elsewhere and
 * are device-verified). Run with plain node (no test framework in
 * package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/diag.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  formatErrorForLog,
  sanitizeAttachmentId,
} from "../src/lib/diag.ts";

describe("formatErrorForLog", () => {
  test("a plain string logs as-is", () => {
    assert.equal(formatErrorForLog("something broke"), "something broke");
  });

  test("a non-Error logs as its string form", () => {
    assert.equal(formatErrorForLog(42), "42");
    assert.equal(formatErrorForLog(null), "null");
    assert.equal(formatErrorForLog(undefined), "undefined");
  });

  test("an Error without a stack logs just the message", () => {
    const error = new Error("boom");
    error.stack = undefined;
    assert.equal(formatErrorForLog(error), "boom");
  });

  test("an Error with a stack logs the message plus the top frames", () => {
    const error = new Error("boom");
    error.stack = [
      "Error: boom",
      "    at doThing (app.js:10:15)",
      "    at onClick (app.js:20:5)",
      "    at HTMLButtonElement.<anonymous> (app.js:30:1)",
      "    at fourthFrame (app.js:40:1)",
    ].join("\n");
    assert.equal(
      formatErrorForLog(error),
      "boom | at doThing (app.js:10:15) | at onClick (app.js:20:5) | " +
        "at HTMLButtonElement.<anonymous> (app.js:30:1)",
    );
  });

  test("only the first three frames are kept", () => {
    const error = new Error("boom");
    error.stack = [
      "Error: boom",
      "    at first (a.js:1:1)",
      "    at second (a.js:2:1)",
      "    at third (a.js:3:1)",
      "    at fourth (a.js:4:1)",
      "    at fifth (a.js:5:1)",
    ].join("\n");
    const text = formatErrorForLog(error);
    assert.ok(text.includes("first"));
    assert.ok(text.includes("third"));
    assert.ok(!text.includes("fourth"));
    assert.ok(!text.includes("fifth"));
  });

  test("a real thrown Error keeps its top frames", () => {
    let caught: unknown;
    try {
      throw new Error("real throw");
    } catch (error) {
      caught = error;
    }
    const text = formatErrorForLog(caught);
    assert.ok(text.startsWith("real throw | at "));
    assert.ok(!text.includes("Error: real throw"));
  });

  test("newlines in the message collapse to spaces", () => {
    assert.equal(
      formatErrorForLog("line one\nline two\r\nline three"),
      "line one line two line three",
    );
  });

  test("a long message is capped with an ellipsis", () => {
    const text = formatErrorForLog("x".repeat(300));
    assert.equal(text.length, 201);
    assert.ok(text.endsWith("…"));
  });

  test("the whole formatted error is capped", () => {
    const error = new Error("y".repeat(300));
    error.stack = ["Error: y", `    at f (${"z".repeat(300)})`].join("\n");
    const text = formatErrorForLog(error);
    assert.ok(text.length <= 501);
    assert.ok(text.endsWith("…"));
  });

  test("blank stack lines are skipped", () => {
    const error = new Error("boom");
    error.stack = ["Error: boom", "", "    ", "    at only (a.js:1:1)", ""].join(
      "\n",
    );
    assert.equal(formatErrorForLog(error), "boom | at only (a.js:1:1)");
  });
});

describe("sanitizeAttachmentId", () => {
  test("an avatar id logs as just avatar, never the number", () => {
    assert.equal(sanitizeAttachmentId("avatar:+15551234567"), "avatar");
    assert.equal(sanitizeAttachmentId("avatar:5145550123"), "avatar");
  });

  test("an opaque attachment id passes through", () => {
    assert.equal(sanitizeAttachmentId("12345"), "12345");
  });
});
