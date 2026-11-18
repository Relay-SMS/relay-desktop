/**
 * Stub for `@tauri-apps/api/core`: only the surface `attachments.ts`
 * and `runtimePlayer.ts` use. `convertFileSrc` is never called by
 * the downloader paths under test; it returns a plain `asset://` URL
 * if anything reaches it. `Channel` is import-linkage only — the
 * runtime-player tests inject their own fake channel. `invoke` still
 * rejects by default (no bridge in node), but it records every call
 * first, so `link.test.ts` can assert on the command name +
 * argument keys the wrappers send (the camelCase-key rule).
 * `setInvokeImpl` lets a test answer invokes instead (the HFP tests
 * resolve `hfp_status` / `hfp_answer` / ...); the default reject
 * returns when the impl is reset.
 */
export function convertFileSrc(path) {
  return `asset://localhost/${path}`;
}

const invokeCalls = [];

/** A test-installed invoke implementation (`null` = the default reject). */
let invokeImpl = null;

export function getInvokeCalls() {
  return invokeCalls.map((call) => ({
    cmd: call.cmd,
    args: call.args === undefined ? undefined : { ...call.args },
  }));
}

export function resetInvokeCalls() {
  invokeCalls.length = 0;
}

/** Answer invokes with `impl(cmd, args)` instead of rejecting. */
export function setInvokeImpl(impl) {
  invokeImpl = impl;
}

export function resetInvokeImpl() {
  invokeImpl = null;
}

export function invoke(cmd, args) {
  invokeCalls.push({ cmd, args: args === undefined ? undefined : { ...args } });
  if (invokeImpl !== null) return Promise.resolve(invokeImpl(cmd, args));
  return Promise.reject(new Error("invoke() is not available in node tests"));
}

export class Channel {
  constructor(onmessage) {
    this.onmessage = onmessage ?? null;
  }
}
