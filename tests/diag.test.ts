/**
 * node:test for the error-log formatting in `src/lib/diag.ts` (pure
 * logic — the Tauri file sink and the Settings UI live elsewhere and
 * are device-verified). Run with plain node (no test framework in
 * package.json):
 *
 *   node --test --import ./tests/register-hooks.mjs tests/diag.test.ts
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  diag,
  formatErrorForLog,
  initDiagnostics,
  isDiagnosticsEnabled,
  sanitizeAttachmentId,
  setDiagnosticsEnabled,
} from "../src/lib/diag.ts";
const coreStub = await import("./stubs/tauri-api-core.mjs");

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

describe("diagnostics toggle", () => {
  /** In-memory localStorage + the Tauri bridge marker, on a fake window. */
  before(() => {
    const store = new Map();
    globalThis.window = {
      __TAURI_INTERNALS__: {},
      // initDiagnostics installs listeners + the heartbeat: no-op
      // fakes (a real 30 s interval would keep the test process
      // alive forever).
      addEventListener: () => {},
      setInterval: () => 0,
      localStorage: {
        getItem: (key) => store.get(key) ?? null,
        setItem: (key, value) => {
          store.set(key, String(value));
        },
        removeItem: (key) => {
          store.delete(key);
        },
        clear: () => {
          store.clear();
        },
      },
    };
  });

  after(() => {
    coreStub.resetInvokeCalls();
    delete globalThis.window;
  });

  function loggedDiagCalls() {
    return coreStub
      .getInvokeCalls()
      .filter((call) => call.cmd === "log_diag");
  }

  test("diagnostics are off by default with no stored preference", () => {
    // The module loaded before the fake window existed, so no stored
    // preference was found — the default is what this asserts.
    assert.equal(isDiagnosticsEnabled(), false);
  });

  test("enabling diagnostics lets diag lines through", () => {
    setDiagnosticsEnabled(true);
    assert.equal(isDiagnosticsEnabled(), true);
    coreStub.resetInvokeCalls(); // drop the "diagnostics enabled" line
    diag("info", "hello from the test");
    const logged = loggedDiagCalls();
    assert.equal(logged.length, 1);
    assert.equal(logged[0].args.message, "hello from the test");
  });

  test("disabling diagnostics silences diag lines", () => {
    setDiagnosticsEnabled(true);
    setDiagnosticsEnabled(false);
    assert.equal(isDiagnosticsEnabled(), false);
    coreStub.resetInvokeCalls(); // drop the "diagnostics disabled" line
    diag("error", "this must not be logged");
    assert.equal(loggedDiagCalls().length, 0);
  });

  test("enabling diagnostics pushes the new state to the Rust side", () => {
    setDiagnosticsEnabled(false);
    coreStub.resetInvokeCalls();
    setDiagnosticsEnabled(true);
    const calls = coreStub.getInvokeCalls();
    const push = calls.find((call) => call.cmd === "set_diagnostics_enabled");
    assert.ok(push, "expected a set_diagnostics_enabled invoke");
    assert.deepEqual(push.args, { enabled: true });
    // The push lands before the "diagnostics enabled" line, so the
    // line itself is written (the Rust gate is open by then).
    const enabledLine = calls.find(
      (call) =>
        call.cmd === "log_diag" && call.args.message === "diagnostics enabled",
    );
    assert.ok(enabledLine, "expected a diagnostics enabled line");
    assert.ok(
      calls.indexOf(push) < calls.indexOf(enabledLine),
      "the push must come before the enabled line",
    );
  });

  test("disabling diagnostics pushes the new state to the Rust side", () => {
    setDiagnosticsEnabled(true);
    coreStub.resetInvokeCalls();
    setDiagnosticsEnabled(false);
    const calls = coreStub.getInvokeCalls();
    const push = calls.find((call) => call.cmd === "set_diagnostics_enabled");
    assert.ok(push, "expected a set_diagnostics_enabled invoke");
    assert.deepEqual(push.args, { enabled: false });
    // The "diagnostics disabled" line goes out before the push, so
    // it lands while the Rust gate is still open.
    const disabledLine = calls.find(
      (call) =>
        call.cmd === "log_diag" && call.args.message === "diagnostics disabled",
    );
    assert.ok(disabledLine, "expected a diagnostics disabled line");
    assert.ok(
      calls.indexOf(disabledLine) < calls.indexOf(push),
      "the disabled line must come before the push",
    );
  });

  test("initDiagnostics pushes the stored toggle value at startup", () => {
    // One-shot: initDiagnostics only runs once per module load, so
    // this test owns it — set the state first, then init.
    setDiagnosticsEnabled(true);
    coreStub.resetInvokeCalls();
    initDiagnostics();
    const push = coreStub
      .getInvokeCalls()
      .find((call) => call.cmd === "set_diagnostics_enabled");
    assert.ok(push, "expected a set_diagnostics_enabled invoke on init");
    assert.deepEqual(push.args, { enabled: true });
  });
});
