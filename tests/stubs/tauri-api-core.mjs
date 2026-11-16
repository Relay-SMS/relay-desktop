/**
 * Stub for `@tauri-apps/api/core`: only the surface `attachments.ts`
 * uses. `convertFileSrc` is never called by the downloader paths under
 * test; it returns a plain `asset://` URL if anything reaches it.
 */
export function convertFileSrc(path) {
  return `asset://localhost/${path}`;
}

export function invoke() {
  return Promise.reject(new Error("invoke() is not available in node tests"));
}
