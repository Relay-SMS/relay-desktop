// Opening a URL or file in the user's default app from inside the
// AppImage (round 57) — the "Send email" pill, the Settings support
// row, and "Add to calendar" all failed on Linux while plain https:
// links opened fine.
//
// What the code reads showed: the opener plugin's `open_url` scope
// DOES allow `mailto:*` (`opener:default` carries
// `allow-default-urls`), and both paths funnel into the same
// `open::that_detached` → `xdg-open` call the working https: links
// use — so the scope and the launcher are not the difference. What
// differs is the *handler*: the browser's own launcher wrapper
// sanitizes its environment, while Thunderbird / GNOME Calendar run
// with the AppImage's environment inherited — and the AppImage
// runtime injects its bundled library path (`LD_LIBRARY_PATH`,
// `LD_PRELOAD`) plus its own `usr/bin` / `usr/share` at the front
// of `PATH` / `XDG_DATA_DIRS`. A handler binary that links a system
// library the AppImage also bundles (libstdc++, GTK, …) then loads
// the wrong one and dies before its window appears — the launcher
// reports the failure (or the open just silently does nothing),
// while a terminal `xdg-open` — clean environment — works. The
// `open` crate itself documents that it deliberately does NOT
// rewrite the AppImage environment ("callers … can configure
// commands() for a host-only environment themselves"), so that
// rewrite is this module's job.
//
// So on Linux these commands run `xdg-open` (falling back to
// `gio open`) with the AppImage-injected variables stripped, and
// observe the launcher briefly (250 ms, the same window the `open`
// crate uses): a launcher that exits at once with a failure is a
// real error — no handler, or the handler failed to exec — while
// one still running at the deadline has handed off. The child is
// never killed: a handed-off launcher keeps running after the
// command returns. On macOS / Windows there is no AppImage
// environment to strip, so the commands are the same
// `open::that_detached` call the plugin makes — behavior there is
// unchanged.
//
// Std + `open` only: no new dependency beyond the crate the opener
// plugin already pulls in, no network, no telemetry. The frontend
// calls these through `src/lib/externalOpen.ts`; the `.ics` open in
// `calendarEvent.ts` and the `mailto:` opens in `BubbleText.tsx`
// and `SettingsView.tsx` are the callers. https: links stay on the
// plugin opener — that path is proven working and is untouched.
//
// Rust verification is CI-only (no GTK dev libs on this VM —
// `cargo check` cannot run here).

#[cfg(target_os = "linux")]
use std::process::{Command, Stdio};
#[cfg(target_os = "linux")]
use std::time::{Duration, Instant};

/// How long a launcher is observed for an immediate failure before
/// the open counts as handed off (the `open` crate's window).
#[cfg(target_os = "linux")]
const LAUNCHER_FAILURE_CHECK: Duration = Duration::from_millis(250);
/// Poll interval while observing the launcher.
#[cfg(target_os = "linux")]
const LAUNCHER_POLL: Duration = Duration::from_millis(10);

/// Open a URL (`mailto:`, `https:`, …) in the user's default app.
#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    launch_linux(&url).await
}

/// Open a URL (`mailto:`, `https:`, …) in the user's default app.
#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    open::that_detached(&url).map_err(|e| e.to_string())
}

/// Open a file path in the user's default app for it.
#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn open_external_path(path: String) -> Result<(), String> {
    launch_linux(&path).await
}

/// Open a file path in the user's default app for it.
#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub async fn open_external_path(path: String) -> Result<(), String> {
    std::path::Path::new(&path)
        .metadata()
        .map_err(|e| e.to_string())?;
    open::that_detached(&path).map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
async fn launch_linux(target: &str) -> Result<(), String> {
    match try_launcher_linux("xdg-open", &[], target).await {
        Ok(()) => Ok(()),
        Err(first) => match try_launcher_linux("gio", &["open"], target).await {
            Ok(()) => Ok(()),
            Err(second) => Err(format!("xdg-open failed: {first}; gio open failed: {second}")),
        },
    }
}

/// Run one launcher with a host-only environment and observe it
/// briefly: `Ok` when it exits 0 or is still running at the
/// deadline (handed off), `Err` when it exits non-zero at once or
/// fails to spawn.
#[cfg(target_os = "linux")]
async fn try_launcher_linux(
    program: &str,
    args: &[&str],
    target: &str,
) -> Result<(), String> {
    let mut cmd = Command::new(program);
    cmd.args(args).arg(target);
    sanitize_appimage_env(&mut cmd);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {program}: {e}"))?;
    let deadline = Instant::now() + LAUNCHER_FAILURE_CHECK;
    loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => {
                return if status.success() {
                    Ok(())
                } else {
                    Err(format!("{program} exited with {status}"))
                };
            }
            None => {
                if Instant::now() >= deadline {
                    // Still running: the launcher has handed off.
                    // Dropping the `Child` does not kill it.
                    return Ok(());
                }
                tokio::time::sleep(LAUNCHER_POLL).await;
            }
        }
    }
}

/// Strip what the AppImage runtime injects into the environment, so
/// the handler app launches exactly as it would from a terminal:
/// the bundled library path (the usual killer — a handler linking
/// a system library the AppImage also bundles loads the wrong one),
/// the preload, and the runtime's own markers. The runtime also
/// prepends `$APPDIR/usr/bin` to `PATH` and `$APPDIR/usr/share` to
/// `XDG_DATA_DIRS`; entries under the mount point are dropped so
/// the handler never picks up the AppImage's own binaries or data.
/// Anything else — the user's own `PATH`, desktop session variables
/// — passes through untouched.
#[cfg(target_os = "linux")]
fn sanitize_appimage_env(cmd: &mut Command) {
    // Read APPDIR before removing it — it names the mount point
    // whose entries are filtered out of PATH / XDG_DATA_DIRS below.
    let appdir = std::env::var("APPDIR").ok();
    for var in ["LD_LIBRARY_PATH", "LD_PRELOAD", "APPIMAGE", "APPDIR", "OWD"] {
        cmd.env_remove(var);
    }
    if let Some(appdir) = appdir {
        // Guard against a degenerate APPDIR ("/" would match every
        // entry and empty the variables); a real mount point is a
        // directory below the root.
        if !appdir.is_empty() && appdir != "/" {
            for key in ["PATH", "XDG_DATA_DIRS"] {
                if let Ok(value) = std::env::var(key) {
                    let kept: Vec<&str> = value
                        .split(':')
                        .filter(|entry| !entry.starts_with(&appdir))
                        .collect();
                    cmd.env(key, kept.join(":"));
                }
            }
        }
    }
}
