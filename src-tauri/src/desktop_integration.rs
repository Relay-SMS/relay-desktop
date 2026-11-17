// AppImage desktop integration (Linux only).
//
// A loose AppImage is not installed: nothing puts a `.desktop` entry or
// icons where the desktop looks for them, so on Wayland the compositor
// cannot match the window's app id (`com.relay.desktop`, via
// `enableGtkAppId` in tauri.conf.json) to anything and the running app
// gets a generic gear in the dock/taskbar. On first launch from an
// AppImage, this module writes the entry and icons into the user's own
// data dir (`~/.local/share`), the way a user-level install would —
// idempotently, best-effort, and never failing the launch.
//
// The entry is kept, not removed on close: removing it would hide Relay
// from the app menu whenever it is not running (and break a pinned dock
// entry), and cleanup cannot run on a crash or force-quit anyway. A
// moved AppImage self-heals: the next launch rewrites Exec to the new
// location.
//
// Tauri emits a second desktop id on Linux — `Relay Desktop.desktop`
// (from productName) — so a hidden alias entry under that name is
// installed alongside the real one (same Exec/Icon, NoDisplay=true):
// anything resolving the app by Tauri's id (the taskbar badge
// included) finds an entry. Best-effort and unverified on a real
// desktop; see TAURI_DESKTOP_ID.
//
// Everything here is std-only and failure-proof by construction: the
// public entry point returns `()` and every step swallows its errors.
// Never add an unwrap/expect/panic path to this file.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The desktop id: the `.desktop` file name, the icon name, and the GTK
/// app id (see `enableGtkAppId` in tauri.conf.json) are all this.
const DESKTOP_ID: &str = "com.relay.desktop";

/// The desktop id Tauri itself emits on Linux: `productName`
/// ("Relay Desktop", see tauri.conf.json) with `.desktop` appended.
/// The app installs `com.relay.desktop.desktop` instead, so anything
/// looking the entry up by Tauri's id finds nothing — including the
/// taskbar badge, which would not attach even on Ubuntu Dock/Plasma.
/// The alias entry (`install_desktop_file`) closes that gap.
///
/// BEST-EFFORT, UNVERIFIED: whether the badge actually attaches via
/// this alias is untested on a real desktop. If it does not, a manual
/// LauncherEntry fallback is a later round — not built here.
const TAURI_DESKTOP_ID: &str = "Relay Desktop";

/// Opt-out: `RELAY_NO_DESKTOP_INTEGRATION=1` (or true/yes) skips everything.
const OPT_OUT_VAR: &str = "RELAY_NO_DESKTOP_INTEGRATION";

/// Characters that must not appear in the AppImage path: `Exec=` is a
/// shell-like line and any of these would change how it parses.
const UNSAFE_PATH_CHARS: &[char] = &['"', '`', '$', '\\', '%', '\n', '\r'];

/// Best-effort desktop integration for an AppImage launch. Safe to call
/// unconditionally on Linux: it no-ops unless `$APPIMAGE` points at a
/// real file. Never panics, never fails the launch.
pub(crate) fn install() {
    if opt_out() {
        return;
    }
    let Some(appimage) = appimage_path() else {
        return;
    };
    let Some(data_home) = data_home() else {
        return;
    };
    let appdir = std::env::var_os("APPDIR").map(PathBuf::from);
    let desktop_changed = install_desktop_file(&appimage, appdir.as_deref(), &data_home);
    if let Some(dir) = &appdir {
        install_icons(dir, &data_home);
    }
    if desktop_changed {
        update_desktop_database(&data_home.join("applications"));
    }
}

fn opt_out() -> bool {
    match std::env::var(OPT_OUT_VAR) {
        Ok(value) => {
            let value = value.trim().to_ascii_lowercase();
            value == "1" || value == "true" || value == "yes"
        }
        Err(_) => false,
    }
}

/// The running AppImage, canonicalized — or `None` when this is not an
/// AppImage launch (`.deb`/`.rpm` install, dev run) or the path cannot
/// be used safely in an `Exec=` line.
fn appimage_path() -> Option<String> {
    let raw = std::env::var_os("APPIMAGE")?;
    let path = PathBuf::from(raw);
    if !path.is_file() {
        return None;
    }
    let canonical = fs::canonicalize(&path).ok()?;
    let text = canonical.to_str()?.to_string();
    if text.chars().any(|c| UNSAFE_PATH_CHARS.contains(&c)) {
        return None;
    }
    Some(text)
}

/// `$XDG_DATA_HOME`, or `$HOME/.local/share`. `None` when neither
/// resolves (no home at all — nothing sensible to write to).
fn data_home() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("XDG_DATA_HOME") {
        let dir = PathBuf::from(dir);
        if !dir.as_os_str().is_empty() && dir.is_absolute() {
            return Some(dir);
        }
    }
    let home = std::env::var_os("HOME")?;
    if home.is_empty() {
        return None;
    }
    Some(PathBuf::from(home).join(".local").join("share"))
}

/// Install (or refresh) the `.desktop` entry, plus the
/// `Relay Desktop.desktop` alias (see `TAURI_DESKTOP_ID`). Returns
/// whether either entry changed (the cache refresh only runs on a
/// change).
///
/// The user's own edits are never clobbered: a hidden baseline file
/// holds exactly what we last wrote, and an entry that matches neither
/// the baseline nor the new content is left alone.
fn install_desktop_file(appimage: &str, appdir: Option<&Path>, data_home: &Path) -> bool {
    let apps_dir = data_home.join("applications");
    if fs::create_dir_all(&apps_dir).is_err() {
        return false;
    }
    let main_changed = install_entry(
        &apps_dir,
        &format!("{DESKTOP_ID}.desktop"),
        &format!(".{DESKTOP_ID}.generated"),
        &desktop_content(appimage, appdir),
    );
    let alias_changed = install_entry(
        &apps_dir,
        &format!("{TAURI_DESKTOP_ID}.desktop"),
        &format!(".{TAURI_DESKTOP_ID}.generated"),
        &alias_desktop_content(appimage),
    );
    main_changed || alias_changed
}

/// Install (or refresh) one entry file, guarded by its hidden
/// baseline. Returns whether the entry changed.
fn install_entry(
    apps_dir: &Path,
    file_name: &str,
    baseline_name: &str,
    new_content: &str,
) -> bool {
    let target = apps_dir.join(file_name);
    let baseline = apps_dir.join(baseline_name);

    // Never follow a symlink at either path: a link could point
    // anywhere, and writing through it would clobber that file.
    if is_symlink(&target) || is_symlink(&baseline) {
        return false;
    }

    let existing = fs::read_to_string(&target).ok();
    let baseline_content = fs::read_to_string(&baseline).ok();

    match existing {
        Some(current) if current == new_content => {
            // Already current; make sure the baseline agrees so a
            // later edit is still detectable.
            if baseline_content.as_deref() != Some(new_content) {
                let _ = write_atomically(&baseline, new_content.as_bytes());
            }
            false
        }
        Some(current) => match baseline_content {
            // Ours, but stale (moved AppImage, new version): refresh it.
            Some(baseline_text) if baseline_text == current => {
                write_desktop_entry(&target, &baseline, new_content)
            }
            // Either the user edited it, or someone else created it
            // (no baseline to say it was ours): leave it alone.
            _ => false,
        },
        // No entry yet: write it.
        None => write_desktop_entry(&target, &baseline, new_content),
    }
}

fn write_desktop_entry(target: &Path, baseline: &Path, content: &str) -> bool {
    if !write_atomically(target, content.as_bytes()) {
        return false;
    }
    // The baseline is best-effort: if it fails, the next launch sees
    // the entry already current and adopts it.
    let _ = write_atomically(baseline, content.as_bytes());
    true
}

/// The entry to install: the bundled `.desktop` file with the launch
/// lines rewritten, or a minimal generated one when the bundle carries
/// no usable entry.
fn desktop_content(appimage: &str, appdir: Option<&Path>) -> String {
    let exec = format!("Exec=\"{appimage}\" %F");
    if let Some(dir) = appdir {
        if let Some(bundled) = find_bundled_desktop_file(dir) {
            if let Ok(text) = fs::read_to_string(bundled) {
                if let Some(rewritten) = rewrite_desktop_file(&text, &exec) {
                    return rewritten;
                }
            }
        }
    }
    generated_desktop_file(&exec)
}

/// The bundled entry: `com.relay.desktop.desktop` if the bundle ships
/// one under that name, else the single `.desktop` file in the
/// applications dir. (Tauri names it after the binary —
/// `relay-desktop.desktop` — so the second arm is the one expected to
/// hit. More than one file is ambiguous: fall through to generating.)
///
/// The AppDir-root `.desktop` symlink is deliberately not consulted:
/// tauri-bundler writes it with an absolute build-machine path, so it
/// dangles once mounted (tauri-apps/tauri#15110).
fn find_bundled_desktop_file(appdir: &Path) -> Option<PathBuf> {
    let apps_dir = appdir.join("usr").join("share").join("applications");
    let named = apps_dir.join(format!("{DESKTOP_ID}.desktop"));
    if named.is_file() {
        return Some(named);
    }
    let mut found = None;
    let entries = fs::read_dir(&apps_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "desktop") && path.is_file() {
            if found.is_some() {
                return None;
            }
            found = Some(path);
        }
    }
    found
}

/// Rewrite the bundled entry for this launch: `Exec` points at this
/// AppImage, `TryExec` goes (the binary is not on PATH), `Icon` and
/// `StartupWMClass` name the desktop id so the entry, the icon and the
/// window all resolve to the same thing. Every other line is kept
/// verbatim. Returns `None` when the file has no `[Desktop Entry]`
/// section at all (unusable — generate instead).
///
/// The `Icon=` rewrite is load-bearing, not cosmetic: tauri-bundler
/// writes `Icon=<binary name>` (`relay-desktop`), while the icons are
/// installed here under the desktop id (`com.relay.desktop.png`).
/// Keeping the bundled name would leave `Icon=` pointing at a name
/// that does not exist in the theme.
fn rewrite_desktop_file(bundled: &str, exec: &str) -> Option<String> {
    let header = "[Desktop Entry]";
    let header_idx = bundled.lines().position(|line| line.trim() == header)?;
    let mut out: Vec<String> = Vec::new();
    let mut in_entry = false;
    let mut saw_exec = false;
    let mut saw_icon = false;
    let mut saw_wmclass = false;
    for line in bundled.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_entry = trimmed == header;
            out.push(line.to_string());
            continue;
        }
        if in_entry {
            if let Some(key) = line.split('=').next().map(str::trim) {
                match key {
                    "Exec" => {
                        if saw_exec {
                            continue;
                        }
                        saw_exec = true;
                        out.push(exec.to_string());
                        continue;
                    }
                    "TryExec" => continue,
                    "Icon" => {
                        if saw_icon {
                            continue;
                        }
                        saw_icon = true;
                        out.push(format!("Icon={DESKTOP_ID}"));
                        continue;
                    }
                    "StartupWMClass" => {
                        if saw_wmclass {
                            continue;
                        }
                        saw_wmclass = true;
                        out.push(format!("StartupWMClass={DESKTOP_ID}"));
                        continue;
                    }
                    _ => {}
                }
            }
        }
        out.push(line.to_string());
    }
    // Belt and braces for a malformed entry missing a key we need.
    // Drops only happen after the header, so `header_idx` still points
    // at the header in `out`.
    let mut insert_at = header_idx + 1;
    if !saw_exec {
        out.insert(insert_at, exec.to_string());
        insert_at += 1;
    }
    if !saw_icon {
        out.insert(insert_at, format!("Icon={DESKTOP_ID}"));
        insert_at += 1;
    }
    if !saw_wmclass {
        out.insert(insert_at, format!("StartupWMClass={DESKTOP_ID}"));
    }
    let mut content = out.join("\n");
    content.push('\n');
    Some(content)
}

fn generated_desktop_file(exec: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Relay Desktop\n{exec}\nIcon={DESKTOP_ID}\nCategories=Network;InstantMessaging;\nTerminal=false\nStartupWMClass={DESKTOP_ID}\n"
    )
}

/// The alias entry for Tauri's desktop id: same launch lines as the
/// real entry, but `NoDisplay=true` so it never appears in menus —
/// it exists only so a lookup by `Relay Desktop.desktop` finds
/// something. Always generated, never the bundled file: the alias
/// must not inherit menu-visible fields from the bundle.
fn alias_desktop_content(appimage: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Relay Desktop\nExec=\"{appimage}\" %F\nIcon={DESKTOP_ID}\nNoDisplay=true\nTerminal=false\nStartupWMClass={DESKTOP_ID}\n"
    )
}

/// Copy the bundled hicolor icons into the user's icon theme, renamed
/// to the desktop id so the entry's `Icon=` resolves. Only copies when
/// the content differs. Runs even when the entry itself was skipped
/// (user edits, symlink guard).
fn install_icons(appdir: &Path, data_home: &Path) {
    let src_base = appdir
        .join("usr")
        .join("share")
        .join("icons")
        .join("hicolor");
    let Ok(sizes) = fs::read_dir(&src_base) else {
        return;
    };
    for size_entry in sizes.flatten() {
        let size_dir = size_entry.path();
        let Some(size_name) = size_entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let apps_dir = size_dir.join("apps");
        let Ok(icons) = fs::read_dir(&apps_dir) else {
            continue;
        };
        for icon_entry in icons.flatten() {
            let src = icon_entry.path();
            let Some(ext) = src.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            if ext != "png" && ext != "svg" {
                continue;
            }
            if !src.is_file() {
                continue;
            }
            let dest_dir = data_home
                .join("icons")
                .join("hicolor")
                .join(&size_name)
                .join("apps");
            if fs::create_dir_all(&dest_dir).is_err() {
                continue;
            }
            let dest = dest_dir.join(format!("{DESKTOP_ID}.{ext}"));
            if let Ok(bytes) = fs::read(&src) {
                let current = fs::read(&dest).ok();
                if current.as_deref() != Some(bytes.as_slice()) {
                    let _ = write_atomically(&dest, &bytes);
                }
            }
        }
    }
}

/// Refresh the desktop's entry cache after a change. Best-effort: the
/// tool may not exist, and desktops re-scan the dir anyway.
fn update_desktop_database(apps_dir: &Path) {
    let _ = Command::new("update-desktop-database")
        .arg(apps_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output();
}

/// Write `bytes` to `path` via a temp file in the same directory plus
/// rename, so a reader never sees a half-written file.
fn write_atomically(path: &Path, bytes: &[u8]) -> bool {
    let Some(dir) = path.parent() else {
        return false;
    };
    let tmp = dir.join(format!(".{DESKTOP_ID}.tmp.{}", std::process::id()));
    let written = fs::write(&tmp, bytes)
        .and_then(|()| fs::rename(&tmp, path))
        .is_ok();
    if !written {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// Whether `path` itself is a symlink (never following it).
fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}
