/**
 * Stub for `@tauri-apps/api/core`: only the surface `attachments.ts`
 * and `runtimePlayer.ts` use. `convertFileSrc` is never called by
 * the downloader paths under test; it returns a plain `asset://` URL
 * if anything reaches it. `Channel` is import-linkage only — the
 * runtime-player tests inject their own fake channel.
 */
export function convertFileSrc(path) {
  return `asset://localhost/${path}`;
}

export function invoke() {
  return Promise.reject(new Error("invoke() is not available in node tests"));
}

export class Channel {
  constructor(onmessage) {
    this.onmessage = onmessage ?? null;
  }
}
