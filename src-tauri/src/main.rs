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
            // Register the configured adkm:// scheme for the current executable
            // (installed or dev), so desktop OS links resolve to this app.
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                app.deep_link().register_all()?;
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
