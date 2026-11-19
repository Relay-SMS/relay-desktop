/**
 * Test-local resolve hook for `tests/syncContactsLocalAvatar.test.ts`:
 * redirects `@tauri-apps/plugin-sql` (as imported by `src/lib/db.ts`)
 * to the `node:sqlite`-backed stub in `tests/stubs/`, so the test
 * exercises the real `db.ts` SQL against a real SQLite database in
 * node. Mirrors the shared `ts-resolve-hooks.mjs` (Tauri package
 * stubs + the `.ts` retry) so the test file also runs standalone,
 * without `--import ./tests/register-hooks.mjs`.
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
  // The real db module, against real SQLite (see the stub's header).
  if (
    specifier === "@tauri-apps/plugin-sql" &&
    parent.endsWith("/src/lib/db.ts")
  ) {
    return { url: stubUrl("./stubs/plugin-sql-sqlite.mjs"), shortCircuit: true };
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
