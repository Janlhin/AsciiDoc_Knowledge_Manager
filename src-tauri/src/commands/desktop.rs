//! Handing a file to the OS: open it with the default application, or reveal it
//! in the system file manager.

use super::*;

/// R218: reveal a vault file in the OS file manager (Finder/Explorer). The
/// webview passes only a vault-RELATIVE path; the backend-owned root and
/// canonical check confine it (same gate as every vault_* IO command).
#[tauri::command(async)]
pub(crate) fn reveal_in_system(
    app: tauri::AppHandle,
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let abs = state.resolve(&path)?;
    app.opener()
        .reveal_item_in_dir(&abs)
        .map_err(|e| format!("reveal {path}: {e}"))
}

/// R218: open a vault file with the OS default application. Same backend
/// confinement as `reveal_in_system`; never an arbitrary URL.
#[tauri::command(async)]
pub(crate) fn open_in_default_app(
    app: tauri::AppHandle,
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let abs = state.resolve(&path)?;
    app.opener()
        .open_path(abs.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| format!("open {path}: {e}"))
}
