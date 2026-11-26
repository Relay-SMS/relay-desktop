/**
 * node:test for the `src/lib/externalOpen.ts` command wrappers
 * (round 57): the invoke command names and argument keys are the
 * shared contract with the Rust side, and Tauri v2 wants camelCase
 * keys for snake_case Rust parameters — a wrong key fails instantly
 * with "missing required key" and the command never runs. The
 * stubbed `invoke` rejects (no bridge in node), but it records
 * every call first, so the tests assert on the recorded command +
 * args. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/externalOpen.test.ts
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const { openExternalUrl, openExternalPath } = await import(
  "../src/lib/externalOpen.ts"
);
const coreStub = await import("./stubs/tauri-api-core.mjs");

describe("externalOpen wrappers", () => {
  beforeEach(() => {
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
  });
  afterEach(() => {
    coreStub.resetInvokeCalls();
    coreStub.resetInvokeImpl();
  });

  test("openExternalUrl invokes open_external_url with the url", async () => {
    await assert.rejects(openExternalUrl("mailto:support@getrelaysms.com"));
    const calls = coreStub.getInvokeCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "open_external_url");
    assert.deepEqual(calls[0].args, { url: "mailto:support@getrelaysms.com" });
  });

  test("openExternalPath invokes open_external_path with the path", async () => {
    await assert.rejects(
      openExternalPath("/home/kristin/.local/share/relay/attachments/x.ics"),
    );
    const calls = coreStub.getInvokeCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "open_external_path");
    assert.deepEqual(calls[0].args, {
      path: "/home/kristin/.local/share/relay/attachments/x.ics",
    });
  });

  test("a rejection propagates to the caller", async () => {
    await assert.rejects(
      openExternalUrl("mailto:a@b.c"),
      /invoke\(\) is not available/,
    );
  });

  test("a resolved invoke resolves", async () => {
    coreStub.setInvokeImpl(() => undefined);
    await openExternalUrl("mailto:a@b.c");
    await openExternalPath("/tmp/x.ics");
    assert.equal(coreStub.getInvokeCalls().length, 2);
  });
});
