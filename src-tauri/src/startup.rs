//! Startup window gating.
//!
//! The main window is created hidden (see `tauri.conf.json`) and is revealed
//! only after the renderer reports its first painted frame. A timed fallback
//! guarantees the window never stays invisible if that signal never arrives
//! (broken webview, crashed bootstrap, blocked IPC).
//!
//! Logging follows the existing backend channel: `eprintln!` with a
//! `[geode]` prefix.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager, State};

/// How long the backend waits for the frontend ready signal before showing
/// the window on its own.
const FALLBACK_DELAY: Duration = Duration::from_secs(5);

/// Whether the window has been asked to show, shared between the command
/// handler and the watchdog thread.
#[derive(Default, Clone)]
pub struct WindowReadyState {
    shown: Arc<AtomicBool>,
}

impl WindowReadyState {
    /// Flip to "shown" on the first call; returns true only for that caller,
    /// so a duplicate ready signal is a no-op.
    fn arm_shown(&self) -> bool {
        !self.shown.swap(true, Ordering::SeqCst)
    }

    fn is_shown(&self) -> bool {
        self.shown.load(Ordering::SeqCst)
    }
}

fn show_main_window(app: &AppHandle, reason: &str) {
    let Some(win) = app.webview_windows().into_values().next() else {
        eprintln!("[geode] window: no window found ({reason})");
        return;
    };
    match win.show() {
        Ok(()) => {
            let _ = win.set_focus();
            eprintln!("[geode] window: shown ({reason})");
        }
        Err(e) => eprintln!("[geode] window: show failed ({reason}): {e}"),
    }
}

/// Renderer reports the first frame is ready. Idempotent: a second signal is
/// ignored so a re-render cannot hide or reshuffle the window.
#[tauri::command]
pub fn window_ready(app: AppHandle, state: State<'_, WindowReadyState>) {
    if !state.arm_shown() {
        return;
    }
    show_main_window(&app, "frontend ready signal");
}

/// Watchdog thread: if the ready signal never arrives, force the window open
/// after `FALLBACK_DELAY`. A window that was already shown by the ready
/// signal is left alone.
pub fn spawn_fallback(app: AppHandle, state: WindowReadyState) {
    std::thread::spawn(move || {
        std::thread::sleep(FALLBACK_DELAY);
        if state.is_shown() {
            return;
        }
        state.arm_shown();
        show_main_window(&app, "fallback: ready signal not received in time");
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_hidden() {
        let state = WindowReadyState::default();
        assert!(!state.is_shown());
    }

    #[test]
    fn first_ready_arms_once() {
        let state = WindowReadyState::default();
        assert!(state.arm_shown());
        assert!(state.is_shown());
        // A second caller cannot re-arm.
        assert!(!state.arm_shown());
    }

    #[test]
    fn fallback_sees_an_already_shown_window() {
        let state = WindowReadyState::default();
        assert!(state.arm_shown());
        // The watchdog's check short-circuits instead of arming again.
        assert!(state.is_shown());
        assert!(!state.arm_shown());
    }
}
