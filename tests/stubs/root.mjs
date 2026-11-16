/**
 * Shared temp-dir root for the Tauri stubs: the fs stub and the path
 * stub both resolve against it, so the code under test and the test
 * itself see the same app-data dir. Each test sets a fresh root.
 */
let root = "";

export function setFsRoot(dir) {
  root = dir;
}

export function fsRoot() {
  if (root === "") throw new Error("fs root not set — call setFsRoot first");
  return root;
}
