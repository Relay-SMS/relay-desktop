/**
 * Resolve hook for node tests that import Tauri-backed modules
 * (`src/lib/attachments.ts` and friends): node type-stripping can't
 * resolve extensionless relative imports, and the Tauri plugins can't
 * run outside the webview — so this hook redirects the Tauri packages
 * (and the `./db` / `./diag` siblings the downloader imports) to the
 * stubs in `tests/stubs/`, and retries any other failed relative
 * import with a `.ts` extension.
 *
 * Registered via `tests/register-hooks.mjs`:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/attachments.test.ts
 */
import { pathToFileURL } from "node:url";
import path from "node:path";

const STUBS = {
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
  const stub = STUBS[specifier];
  if (stub !== undefined) {
    return { url: stubUrl(stub), shortCircuit: true };
  }
  // The downloader's sibling imports are stubbed too — SQLite and the
  // diagnostics sink don't exist in node. Scoped to attachments.ts
  // (`./db`) and attachments.ts + runtimePlayer.ts (`./diag`) so a
  // future test importing the real `./db` from elsewhere is unaffected.
  if (
    typeof context.parentURL === "string" &&
    (context.parentURL.endsWith("/src/lib/attachments.ts") ||
      context.parentURL.endsWith("/src/lib/runtimePlayer.ts"))
  ) {
    if (
      specifier === "./db" &&
      context.parentURL.endsWith("/src/lib/attachments.ts")
    ) {
      return { url: stubUrl("./stubs/db.mjs"), shortCircuit: true };
    }
    if (specifier === "./diag") {
      return { url: stubUrl("./stubs/diag.mjs"), shortCircuit: true };
    }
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
