//! Remembering the main window's size, position, and maximized state
//! across shutdowns, kept in `window_state.json` in the app data dir
//! (same directory pattern as `known_hubs.rs`).
//!
//! Why it exists: a Windows user dragged a corner (snap-resize) to
//! size Relay for their desktop, shut it down, and it came back at
//! the default 1200x800 in the default spot — nothing persisted the
//! geometry. This module is Relay's own code for that (no new
//! dependency, no network, no telemetry): capture on resize/move
//! (throttled) and on close, restore in `setup` before the window is
//! shown (the config starts it hidden so there is no default-size
//! flash), clamped to a currently-visible monitor so unplugging the
//! display it was on cannot strand it off-screen.
//!
//! Geometry is stored in PHYSICAL pixels: that is what Windows snap
//! works in, so a snapped half/quarter comes back exact. The cost
//! is that a display-scale change between runs keeps the physical
//! size (the logical size shifts) — the clamp still keeps it fully
//! visible, and the next drag re-records it.
//!
//! Maximized is remembered separately from the normal geometry:
//! while maximized, captures keep the last un-maximized rectangle
//! and only flip the flag, so un-maximizing after a restart returns
//! to the size the user actually chose. Minimized captures are
//! skipped entirely (a minimized window reports a bogus position on
//! Windows), so closing from the taskbar keeps the last real spot.
//!
//! A missing or malformed file means "first run" — the config
//! defaults apply, never a launch failure.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent};

/// The store file, in the app data dir.
const WINDOW_STATE_FILE: &str = "window_state.json";

/// Smallest geometry worth restoring. The config's min size
/// (900x600 logical) is enforced by the OS on top of this; the floor
/// here only rejects corrupt/hand-edited values.
const MIN_WIDTH: u32 = 200;
const MIN_HEIGHT: u32 = 200;
/// Largest geometry worth restoring (a corrupt value guard, far
/// above any real multi-monitor span for one window).
const MAX_DIMENSION: u32 = 32_768;

/// Minimum gap between event-driven saves. A corner drag fires a
/// stream of resize/move events; the file is tiny but there is no
/// reason to rewrite it per event. Close always saves, so the final
/// geometry is never lost to the throttle.
const SAVE_THROTTLE: Duration = Duration::from_millis(500);

/// One saved window geometry: outer position + inner size (the pair
/// Tauri's `set_position`/`set_size` take), physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedWindow {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

impl SavedWindow {
    fn is_sane(&self) -> bool {
        self.width >= MIN_WIDTH
            && self.height >= MIN_HEIGHT
            && self.width <= MAX_DIMENSION
            && self.height <= MAX_DIMENSION
    }
}

/// A monitor's work area in physical pixels (taskbar/dock excluded),
/// the rectangle a restored window must fit inside.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Clamp `saved` into the visible monitors: the monitor it overlaps
/// most wins (so a window on a left-hand display with negative
/// coordinates stays there); with no overlap at all (that display
/// was unplugged) it lands on the first monitor. The size shrinks
/// to fit that monitor and the position moves so the whole window
/// is inside its work area. With no monitors reported the saved
/// geometry passes through untouched.
pub fn clamp_to_monitors(saved: SavedWindow, monitors: &[MonitorRect]) -> SavedWindow {
    let Some(target) = best_monitor(&saved, monitors) else {
        return saved;
    };
    let width = saved.width.min(target.width.max(1));
    let height = saved.height.min(target.height.max(1));
    let max_x = target.x + target.width as i32 - width as i32;
    let max_y = target.y + target.height as i32 - height as i32;
    SavedWindow {
        x: saved.x.clamp(target.x.min(max_x), max_x.max(target.x)),
        y: saved.y.clamp(target.y.min(max_y), max_y.max(target.y)),
        width,
        height,
        maximized: saved.maximized,
    }
}

/// The monitor with the largest overlap area with `saved`, or the
/// first monitor when nothing overlaps.
fn best_monitor(saved: &SavedWindow, monitors: &[MonitorRect]) -> Option<MonitorRect> {
    let mut best: Option<(i64, MonitorRect)> = None;
    for monitor in monitors {
        let overlap_w = (saved.x + saved.width as i32).min(monitor.x + monitor.width as i32)
            - saved.x.max(monitor.x);
        let overlap_h = (saved.y + saved.height as i32).min(monitor.y + monitor.height as i32)
            - saved.y.max(monitor.y);
        let area = i64::from(overlap_w.max(0)) * i64::from(overlap_h.max(0));
        if best.is_none_or(|(best_area, _)| area > best_area) {
            best = Some((area, *monitor));
        }
    }
    best.map(|(_, monitor)| monitor)
}

fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(WINDOW_STATE_FILE)
}

/// Load the saved geometry, or `None` on first run / a malformed or
/// insane file.
pub fn load(data_dir: &Path) -> Option<SavedWindow> {
    let text = fs::read_to_string(state_path(data_dir)).ok()?;
    let saved: SavedWindow = serde_json::from_str(&text).ok()?;
    saved.is_sane().then_some(saved)
}

/// Persist the geometry atomically (write-then-rename), best-effort:
/// a failed save only means the next launch uses the older spot.
fn save(data_dir: &Path, saved: &SavedWindow) {
    let Ok(text) = serde_json::to_string(saved) else {
        return;
    };
    let _ = fs::create_dir_all(data_dir);
    let tmp = data_dir.join(format!("{WINDOW_STATE_FILE}.tmp"));
    if fs::write(&tmp, text).is_ok() {
        let _ = fs::rename(&tmp, state_path(data_dir));
    }
}

/// The window's current geometry as a `SavedWindow`, or `None` when
/// it should not be recorded: minimized (bogus position), or any
/// getter failing. While maximized the previous un-maximized
/// rectangle is kept and only the flag flips.
fn capture(window: &WebviewWindow, previous: Option<SavedWindow>) -> Option<SavedWindow> {
    if window.is_minimized().unwrap_or(false) {
        return None;
    }
    if window.is_maximized().unwrap_or(false) {
        return Some(match previous {
            Some(prev) => SavedWindow {
                maximized: true,
                ..prev
            },
            None => {
                let pos = window.outer_position().ok()?;
                let size = window.inner_size().ok()?;
                SavedWindow {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    maximized: true,
                }
            }
        });
    }
    let pos = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    let captured = SavedWindow {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized: false,
    };
    captured.is_sane().then_some(captured)
}

/// Restore the saved geometry onto the main window and start
/// recording changes. Called from `setup`: the config starts the
/// window hidden, this applies size/position/maximized, then shows
/// it — so the first visible frame is already where the user left
/// it. Every step is best-effort; the window is shown regardless.
pub fn restore_and_track(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let data_dir = app.path().app_data_dir().ok();
    let saved = data_dir.as_deref().and_then(load);

    if let Some(saved) = saved {
        let monitors: Vec<MonitorRect> = window
            .available_monitors()
            .unwrap_or_default()
            .iter()
            .map(|monitor| {
                let area = monitor.work_area();
                MonitorRect {
                    x: area.position.x,
                    y: area.position.y,
                    width: area.size.width,
                    height: area.size.height,
                }
            })
            .collect();
        let clamped = clamp_to_monitors(saved, &monitors);
        let _ = window.set_size(PhysicalSize::new(clamped.width, clamped.height));
        let _ = window.set_position(PhysicalPosition::new(clamped.x, clamped.y));
        if clamped.maximized {
            let _ = window.maximize();
        }
    }
    let _ = window.show();
    let _ = window.set_focus();

    let Some(data_dir) = data_dir else {
        return;
    };
    // The last recorded geometry (seeded with the restored one, so a
    // maximized restore keeps its un-maximized rectangle) and the
    // throttle clock, shared by the event handler.
    let state = Mutex::new((saved, Instant::now() - SAVE_THROTTLE));
    let tracked = window.clone();
    window.on_window_event(move |event| {
        let force = matches!(event, WindowEvent::CloseRequested { .. });
        if !force
            && !matches!(
                event,
                WindowEvent::Resized(_) | WindowEvent::Moved(_) | WindowEvent::Focused(false)
            )
        {
            return;
        }
        let Ok(mut guard) = state.lock() else {
            return;
        };
        if !force && guard.1.elapsed() < SAVE_THROTTLE {
            return;
        }
        if let Some(captured) = capture(&tracked, guard.0) {
            if guard.0 != Some(captured) {
                save(&data_dir, &captured);
                guard.0 = Some(captured);
            }
            guard.1 = Instant::now();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(x: i32, y: i32, width: u32, height: u32) -> SavedWindow {
        SavedWindow {
            x,
            y,
            width,
            height,
            maximized: false,
        }
    }

    const PRIMARY: MonitorRect = MonitorRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1040,
    };

    #[test]
    fn geometry_inside_a_monitor_is_untouched() {
        let state = saved(100, 80, 1200, 800);
        assert_eq!(clamp_to_monitors(state, &[PRIMARY]), state);
    }

    #[test]
    fn snapped_half_comes_back_exact() {
        // Windows snap-left on a 1920x1080 screen with a taskbar.
        let state = saved(0, 0, 960, 1040);
        assert_eq!(clamp_to_monitors(state, &[PRIMARY]), state);
    }

    #[test]
    fn window_on_a_left_display_stays_there() {
        let left = MonitorRect {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let state = saved(-1800, 50, 1200, 800);
        assert_eq!(clamp_to_monitors(state, &[PRIMARY, left]), state);
    }

    #[test]
    fn unplugged_display_lands_on_the_remaining_one() {
        // Saved entirely on a since-removed right-hand display.
        let state = saved(2100, 100, 1200, 800);
        let clamped = clamp_to_monitors(state, &[PRIMARY]);
        assert_eq!(clamped.x, 1920 - 1200);
        assert_eq!(clamped.y, 100);
        assert_eq!((clamped.width, clamped.height), (1200, 800));
    }

    #[test]
    fn partially_offscreen_is_pulled_fully_inside() {
        let state = saved(1700, 900, 1200, 800);
        let clamped = clamp_to_monitors(state, &[PRIMARY]);
        assert_eq!(clamped.x, 1920 - 1200);
        assert_eq!(clamped.y, 1040 - 800);
    }

    #[test]
    fn oversized_window_shrinks_to_the_work_area() {
        let state = saved(-100, -50, 2560, 1440);
        let clamped = clamp_to_monitors(state, &[PRIMARY]);
        assert_eq!((clamped.x, clamped.y), (0, 0));
        assert_eq!((clamped.width, clamped.height), (1920, 1040));
    }

    #[test]
    fn maximized_flag_survives_the_clamp() {
        let mut state = saved(2100, 100, 1200, 800);
        state.maximized = true;
        assert!(clamp_to_monitors(state, &[PRIMARY]).maximized);
    }

    #[test]
    fn no_monitors_passes_geometry_through() {
        let state = saved(2100, 100, 1200, 800);
        assert_eq!(clamp_to_monitors(state, &[]), state);
    }

    #[test]
    fn insane_geometry_is_rejected() {
        assert!(!saved(0, 0, 10, 800).is_sane());
        assert!(!saved(0, 0, 1200, 0).is_sane());
        assert!(!saved(0, 0, 999_999, 800).is_sane());
        assert!(saved(-500, -200, 1200, 800).is_sane());
    }

    #[test]
    fn load_round_trips_and_tolerates_garbage() {
        let dir =
            std::env::temp_dir().join(format!("relay-window-state-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(load(&dir), None);

        let state = SavedWindow {
            maximized: true,
            ..saved(-960, 0, 960, 1040)
        };
        save(&dir, &state);
        assert_eq!(load(&dir), Some(state));

        fs::write(state_path(&dir), "not json").unwrap();
        assert_eq!(load(&dir), None);

        // A pre-maximized-flag file still parses.
        fs::write(
            state_path(&dir),
            r#"{"x":10,"y":20,"width":1200,"height":800}"#,
        )
        .unwrap();
        assert_eq!(load(&dir), Some(saved(10, 20, 1200, 800)));

        let _ = fs::remove_dir_all(&dir);
    }
}
