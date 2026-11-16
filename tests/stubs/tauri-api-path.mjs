/**
 * Stub for `@tauri-apps/api/path`: `appDataDir()` is the test's temp
 * root (see root.mjs); `join` is the node path join.
 */
import { join as nodeJoin } from "node:path";
import { fsRoot } from "./root.mjs";

export const BaseDirectory = {
  AppData: "AppData",
};

export async function appDataDir() {
  return fsRoot();
}

export function join(...parts) {
  return nodeJoin(...parts);
}
