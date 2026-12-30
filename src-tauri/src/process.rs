//! Silent child-process creation for the GUI app (issue #263).
//!
//! ADKM is a Windows GUI-subsystem process. Spawning a console-subsystem
//! executable such as `git.exe` without `CREATE_NO_WINDOW` makes Windows
//! allocate a visible console / conhost window (or a `pwsh` wrapper window),
//! which is a 1.0.0 release blocker. Every runtime spawn in `src-tauri/src`
//! must go through [`silent_command`].

use std::ffi::OsStr;
use std::process::Command;

/// Windows `CREATE_NO_WINDOW` creation flag.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Create a `Command` that will not open a console window on Windows.
///
/// On Windows, `CommandExt::creation_flags(CREATE_NO_WINDOW)` keeps the OS from
/// allocating a console for console-subsystem children (and any shell / `pwsh`
/// wrapper they launch). On other platforms this is a plain `Command::new`.
pub fn silent_command<S: AsRef<OsStr>>(program: S) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut command = Command::new(program);
        command.creation_flags(CREATE_NO_WINDOW);
        command
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn create_no_window_flag_is_pinned() {
        // 0x08000000 is the documented Windows CREATE_NO_WINDOW DWORD.
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
    }

    #[cfg(windows)]
    #[test]
    fn silent_command_creates_no_console_window() {
        extern "C" {
            fn GetConsoleWindow() -> *mut std::ffi::c_void;
        }
        const PROBE: &str = "ADKM_NO_CONSOLE_PROBE";
        const MARKER: &str = "ADKM_NO_CONSOLE_PROBE_OK";

        // Re-entered as the child process: with CREATE_NO_WINDOW, Windows does
        // not set a console handle even when the parent owns one.
        if std::env::var_os(PROBE).is_some() {
            assert!(
                unsafe { GetConsoleWindow() }.is_null(),
                "child process was given a console window"
            );
            println!("{MARKER}");
            return;
        }

        let exe = std::env::current_exe().expect("test executable path");
        let output = silent_command(&exe)
            .args([
                "--exact",
                "process::tests::silent_command_creates_no_console_window",
                "--nocapture",
            ])
            .env(PROBE, "1")
            .output()
            .expect("spawn silent probe");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "silent child must not have a console: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            stdout.contains(MARKER),
            "probe test did not execute, stdout: {stdout}"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn silent_command_spawns_on_non_windows() {
        let status = silent_command("sh")
            .args(["-c", "exit 0"])
            .status()
            .expect("spawn plain command");
        assert!(status.success());
    }

    #[test]
    fn release_main_declares_windows_gui_subsystem() {
        // #263: a console-subsystem `adkm.exe` makes Windows allocate a visible
        // console window on launch; guard the release-only crate attribute.
        assert!(
            include_str!("main.rs")
                .contains("#![cfg_attr(not(debug_assertions), windows_subsystem = \"windows\")]"),
            "main.rs must declare windows_subsystem = \"windows\" for release builds"
        );
    }
}
