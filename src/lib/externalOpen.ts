/**
 * Opening a URL or file in the user's default app, from inside the
 * AppImage (round 57) — the thin frontend half of the
 * `open_external_url` / `open_external_path` Rust commands (see
 * `src-tauri/src/external_open.rs`).
 *
 * The opener plugin's `openUrl` / `openPath` stay the path for
 * https: links (proven working) and for opening files the app
 * itself manages — but `mailto:` links and the `.ics` file failed
 * on Linux while a terminal `xdg-open` worked: the plugin's
 * `xdg-open` call inherits the AppImage environment, whose bundled
 * library path breaks the handler apps (Thunderbird, the calendar).
 * These commands re-run the launcher with that environment
 * stripped, so the handler launches exactly as from a terminal.
 *
 * The command names + argument keys are the shared contract with
 * the Rust side (Tauri v2 wants camelCase keys for snake_case Rust
 * parameters) — covered by `tests/externalOpen.test.ts`.
 */

import { invoke } from "@tauri-apps/api/core";

/** Open a URL (`mailto:`, `https:`, …) in the user's default app. */
export async function openExternalUrl(url: string): Promise<void> {
  await invoke("open_external_url", { url });
}

/** Open a file path in the user's default app for it. */
export async function openExternalPath(path: string): Promise<void> {
  await invoke("open_external_path", { path });
}
