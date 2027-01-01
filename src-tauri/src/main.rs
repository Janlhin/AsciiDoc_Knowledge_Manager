//! Backend entry point: build the Tauri app, hand it the state the commands
//! share, and register the command surface. Everything else lives in a module.

// Release builds must be a Windows GUI subsystem binary. Without this crate
// attribute, Windows allocates a console window for `adkm.exe` on launch and
// `eprintln!` startup diagnostics ("[geode] window: shown ...") appear in it
// (#263). Keep debug builds as console so `cargo test` / dev debugging still
// see stderr; child processes are independently silenced via `process::silent_command`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod binary_export;
mod cloud;
mod commands;
mod dto;
mod features;
mod process;
mod rules;
mod security;
mod startup;
mod store;
#[cfg(test)]
mod test_support;

use std::sync::Mutex;
use std::time::Duration;

use commands::*;
use tauri::Manager;

#[cfg(any(windows, target_os = "linux"))]
const ADKM_SCHEME: &str = "adkm";

/// Cargo build output (`target/debug`, `target/release`) is a local dev or
/// ad-hoc build, not an installed application. Such builds must never claim
/// the machine's `adkm://` association.
#[cfg(any(windows, target_os = "linux"))]
fn is_build_output_exe(exe: &std::path::Path) -> bool {
    exe.components()
        .map(|c| c.as_os_str())
        .collect::<Vec<_>>()
        .windows(2)
        .any(|pair| {
            pair[0].eq_ignore_ascii_case("target")
                && (pair[1].eq_ignore_ascii_case("debug")
                    || pair[1].eq_ignore_ascii_case("release"))
        })
}

/// Decide whether startup may register the configured scheme. Only a release
/// executable outside Cargo output may claim an association that is positively
/// known to be unregistered; an unknown state (`None`) is treated as already
/// claimed so a failed probe never overwrites the user's handler.
#[cfg(any(windows, target_os = "linux"))]
fn should_register_adkm_scheme(
    exe: Option<&std::path::Path>,
    is_registered: Option<bool>,
    is_debug_build: bool,
) -> bool {
    is_registered == Some(false)
        && !is_debug_build
        && exe.is_some_and(|path| !is_build_output_exe(path))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .manage(WatcherState(Mutex::new(None)))
        .manage(VaultState::default())
        .manage(BackupTargets::default())
        .manage(RestoreSessions::default())
        .manage(LlmCancels::default())
        .manage(features::index::IndexState::default())
        .manage(startup::WindowReadyState::default())
        .setup(|app| {
            let state = app.state::<startup::WindowReadyState>().inner().clone();
            startup::spawn_fallback(app.handle().clone(), state);
            // Only an installed executable may claim an unclaimed adkm://
            // association; dev launches must not overwrite the user's handler.
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let registered = app.deep_link().is_registered(ADKM_SCHEME).ok();
                if should_register_adkm_scheme(
                    std::env::current_exe().ok().as_deref(),
                    registered,
                    cfg!(debug_assertions),
                ) {
                    app.deep_link().register_all()?;
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            window_ready,
            vault_boot,
            vault_open_dialog,
            vault_open_recent,
            vault_current,
            vault_list,
            vault_read,
            vault_read_binary,
            vault_write_binary,
            vault_modify_binary,
            vault_write,
            vault_write_checked,
            vault_stat,
            vault_create,
            vault_mkdir,
            vault_rename,
            vault_delete,
            vault_trash,
            vault_list_trash,
            vault_cloud_status,
            vault_watch,
            vault_plugin_files,
            // Known trade-off (#117, not a backend enforcement gate): see
            // "Current trust model and known boundaries" in `docs/SECURITY.md`.
            plugin_trust_prompt,
            vault_obsidian_plugins,
            vault_read_config,
            vault_write_config,
            vault_list_config_dir,
            reveal_in_system,
            open_in_default_app,
            http_request,
            export_save_text,
            export_save_binary,
            export_pick_backup_dir,
            export_resolve_backup_dir,
            export_begin_binary,
            export_append_binary,
            export_finish_binary,
            export_abort_binary,
            export_list_backups,
            export_delete_backup,
            git_backup_probe,
            git_backup_prepare,
            git_backup_exec,
            git_backup_scan_large,
            restore_pick_dir,
            restore_probe,
            restore_confirm,
            restore_write_file,
            restore_read_existing,
            restore_finish,
            secret_set,
            secret_get,
            secret_is_unlocked,
            // Known trade-off (#117, unlock persists for process lifetime): see
            // "Current trust model and known boundaries" in `docs/SECURITY.md`.
            secret_unlock,
            secret_delete,
            llm_stream,
            llm_cancel,
            features::index::index_open,
            features::index::index_close,
            features::index::index_upsert,
            features::index::index_remove,
            features::index::index_remove_prefix,
            features::index::index_rename,
            features::index::index_rename_prefix,
            features::index::index_search,
            features::index::index_known,
            features::index::index_clear
        ])
        .on_window_event(|window, event| {
            // Tauri v2 calls `api.prevent_close()` whenever the frontend has a
            // listener for the close-requested event, so the window NEVER
            // closes by itself — the JS side has to explicitly destroy it.
            // If that JS path breaks for any reason (the listener is never
            // delivered, the IPC invoke fails, the webview is busy), the
            // title-bar X becomes a permanent no-op and the app is unkillable
            // from the UI. That is exactly the bug we hit.
            //
            // So we own the close here, on the Rust side, where it does not
            // depend on the webview at all: stop the default handling, give
            // the webview a moment to flush unsaved edits, then destroy the
            // window natively. The trailing exit(0) is the hard guarantee
            // that the process actually goes away.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Relock stored API keys when the main window closes; closing an
                // auxiliary `adoc-*` window must not reset an active unlock.
                commands::lock_secrets_on_window_close(window.label());
                api.prevent_close();
                // Issue #273: dedicated xref windows (`adoc-*`) may close
                // independently; only the main window's exit tears down the
                // whole process, so a second window can be closed without
                // killing the editor (and its unsaved edits) in the first.
                let is_main = window.label() == "main";
                let win = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(600));
                    let _ = win.destroy();
                    if is_main {
                        std::thread::sleep(Duration::from_millis(150));
                        win.app_handle().exit(0);
                    }
                });
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running ADKM");
}

#[cfg(all(test, any(windows, target_os = "linux")))]
mod tests {
    use super::{is_build_output_exe, should_register_adkm_scheme};
    use std::path::Path;

    #[test]
    fn detects_cargo_build_output_executables() {
        assert!(is_build_output_exe(Path::new(
            "C:/repo/wt/adkm-link/src-tauri/target/debug/adkm.exe"
        )));
        assert!(is_build_output_exe(Path::new(
            "C:/repo/wt/adkm-link/src-tauri/target/release/adkm.exe"
        )));
        assert!(is_build_output_exe(Path::new(
            "/home/user/project/target/release/adkm"
        )));
        assert!(!is_build_output_exe(Path::new(
            "C:/Users/user/AppData/Local/Programs/ADKM/adkm.exe"
        )));
        assert!(!is_build_output_exe(Path::new("/opt/ADKM/adkm")));
    }

    #[test]
    fn registers_only_unclaimed_scheme_from_installed_release_executable() {
        let installed = Path::new("C:/Users/user/AppData/Local/Programs/ADKM/adkm.exe");
        let dev = Path::new("C:/repo/src-tauri/target/debug/adkm.exe");
        let release_out = Path::new("C:/repo/src-tauri/target/release/adkm.exe");

        assert!(should_register_adkm_scheme(
            Some(installed),
            Some(false),
            false
        ));
        assert!(!should_register_adkm_scheme(
            Some(installed),
            Some(true),
            false
        ));
        assert!(!should_register_adkm_scheme(Some(installed), None, false));
        assert!(!should_register_adkm_scheme(
            Some(installed),
            Some(false),
            true
        ));
        assert!(!should_register_adkm_scheme(Some(dev), Some(false), false));
        assert!(!should_register_adkm_scheme(
            Some(release_out),
            Some(false),
            false
        ));
        assert!(!should_register_adkm_scheme(None, Some(false), false));
    }
}
