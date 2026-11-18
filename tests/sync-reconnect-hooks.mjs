/**
 * Test-local resolve hook for `tests/syncReconnect.test.ts`: stubs
 * the Tauri-backed siblings `sync.ts` imports (`./db`, `./link`,
 * `./diag`) so the engine runs in node, and mirrors the shared
 * `ts-resolve-hooks.mjs` (Tauri package stubs, the downloader's
 * sibling stubs, + the `.ts` retry) so the test file also runs
 * standalone, without `--import ./tests/register-hooks.mjs`.
 *
 * Registered by the test file itself (`module.register`) — the shared
 * hook file is untouched, so the other workers' tests are unaffected.
 */
import { pathToFileURL } from "node:url";
import path from "node:path";

const TAURI_STUBS = {
  "@tauri-apps/plugin-fs": "./stubs/tauri-fs.mjs",
  "@tauri-apps/plugin-notification": "./stubs/tauri-notification.mjs",
  "@tauri-apps/api/core": "./stubs/tauri-api-core.mjs",
  "@tauri-apps/api/event": "./stubs/tauri-api-event.mjs",
  "@tauri-apps/api/path": "./stubs/tauri-api-path.mjs",
};

function stubUrl(relative) {
  return pathToFileURL(path.join(import.meta.dirname, relative)).href;
}

export async function resolve(specifier, context, nextResolve) {
  const parent = typeof context.parentURL === "string" ? context.parentURL : "";
  // The engine's Tauri-backed siblings, stubbed for node.
  if (parent.endsWith("/src/lib/sync.ts")) {
    if (specifier === "./db") {
      return { url: stubUrl("./stubs/sync-db.mjs"), shortCircuit: true };
    }
    if (specifier === "./link") {
      return { url: stubUrl("./stubs/sync-link.mjs"), shortCircuit: true };
    }
    if (specifier === "./diag") {
      return { url: stubUrl("./stubs/diag.mjs"), shortCircuit: true };
    }
    if (specifier === "./cacheHub") {
      return { url: stubUrl("./stubs/sync-cache-hub.mjs"), shortCircuit: true };
    }
  }
  // The downloader's sibling imports (mirrors ts-resolve-hooks.mjs).
  if (
    parent.endsWith("/src/lib/attachments.ts") ||
    parent.endsWith("/src/lib/runtimePlayer.ts")
  ) {
    if (
      specifier === "./db" &&
      parent.endsWith("/src/lib/attachments.ts")
    ) {
      return { url: stubUrl("./stubs/db.mjs"), shortCircuit: true };
    }
    if (specifier === "./diag") {
      return { url: stubUrl("./stubs/diag.mjs"), shortCircuit: true };
    }
  }
  const tauriStub = TAURI_STUBS[specifier];
  if (tauriStub !== undefined) {
    return { url: stubUrl(tauriStub), shortCircuit: true };
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    try {
      return await nextResolve(specifier, context);
    } catch {
      // Extensionless relative import of a TS source file.
      return nextResolve(`${specifier}.ts`, context);
    }
  }
  return nextResolve(specifier, context);
}
