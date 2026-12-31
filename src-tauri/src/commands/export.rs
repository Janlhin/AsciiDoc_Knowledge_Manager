//! Exporting and importing: streamed binary sessions, one-shot writes and the
//! backup archive housekeeping around them.
//!
//! Trust model (R-01): the renderer never hands an absolute write/delete target
//! to the backend. Save targets are chosen in a backend-native dialog; backup
//! directories are granted as opaque tokens after a native folder pick, and
//! list/delete/begin only resolve a token inside that approved directory.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::Engine as _;
use serde::Serialize;
use tauri_plugin_dialog::DialogExt;

use super::*;

/// Write exported note content (UTF-8) through a backend-native save dialog.
/// The renderer only supplies a suggested file name and the bytes; it cannot
/// pass a target path. The dialog guarantees the parent directory exists.
/// `Ok(None)` means the user dismissed the dialog — that is a normal outcome,
/// not an error.
/// Returns the written path on success and `None` on cancel: `Option<()>`
/// serialized both states to JSON `null` (#417).
/// `(async)`: file IO runs off the main thread (R6 lesson).
#[tauri::command(async)]
pub(crate) fn export_save_text(
    app: tauri::AppHandle,
    suggested_name: String,
    filter_name: String,
    extensions: Vec<String>,
    content: String,
) -> CmdResult<Option<String>> {
    let ext_refs: Vec<&str> = extensions.iter().map(|e| e.as_str()).collect();
    let Some(picked) = app
        .dialog()
        .file()
        .set_title("Save exported document")
        .set_file_name(&suggested_name)
        .add_filter(&filter_name, &ext_refs)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let abs = picked.into_path().map_err(|e| {
        eprintln!("[export] save dialog invalid path: {e}");
        "save dialog returned an invalid path".to_string()
    })?;
    // Sibling temp file + rename: a mid-write failure (disk full, kill) must
    // never leave a user-chosen existing file truncated.
    write_atomic(&abs, content.as_bytes()).map_err(|e| io_error_message("export_save_text", &e))?;
    Ok(Some(strip_verbatim(&abs.to_string_lossy()).to_string()))
}

/// #400: write a binary export (the batch HTML site ZIP) through the same
/// backend-native save dialog. The bytes travel as base64 because the IPC
/// bridge is JSON; the renderer still never supplies a target path.
/// Same contract as `export_save_text`: `Ok(Some(path))` = written,
/// `Ok(None)` = dialog dismissed.
#[tauri::command(async)]
pub(crate) fn export_save_binary(
    app: tauri::AppHandle,
    suggested_name: String,
    filter_name: String,
    extensions: Vec<String>,
    data: String,
) -> CmdResult<Option<String>> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("export_save_binary: invalid base64 payload: {e}"))?;
    let ext_refs: Vec<&str> = extensions.iter().map(|e| e.as_str()).collect();
    let Some(picked) = app
        .dialog()
        .file()
        .set_title("Save exported archive")
        .set_file_name(&suggested_name)
        .add_filter(&filter_name, &ext_refs)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let abs = picked.into_path().map_err(|e| {
        eprintln!("[export] save dialog invalid path: {e}");
        "save dialog returned an invalid path".to_string()
    })?;
    write_atomic(&abs, &bytes).map_err(|e| io_error_message("export_save_binary", &e))?;
    Ok(Some(strip_verbatim(&abs.to_string_lossy()).to_string()))
}

/// T-057: name contract for off-disk backup archives. Pruning/deleting outside
/// the vault is only ever allowed on files this app itself named, so a bug can
/// never eat a user's unrelated file in the backup folder.
pub(crate) const BACKUP_PREFIX: &str = "adkm-backup-";

pub(crate) const BACKUP_SUFFIX: &str = ".zip";

/// Encrypted envelope suffix; the backup itself is still app-named.
pub(crate) const ENCRYPTED_SUFFIX: &str = ".adkmenc";

/// Manifest sidecar suffix sitting next to an archive.
pub(crate) const SIDECAR_SUFFIX: &str = ".manifest.json";

/// Names this app may list, create, or delete in an approved folder: the plain
/// `.zip` archive, the encrypted `.adkmenc` envelope, and its `.manifest.json`
/// sidecar. Anything else is refused, so this can never become a general `rm`.
pub(crate) fn is_backup_name(name: &str) -> bool {
    name.starts_with(BACKUP_PREFIX)
        && (name.ends_with(BACKUP_SUFFIX)
            || name.ends_with(ENCRYPTED_SUFFIX)
            || name.ends_with(SIDECAR_SUFFIX))
}

/// Names this app may create in an approved folder: plain archive, encrypted
/// envelope, or manifest sidecar. Anything else is refused by the begin command.
pub(crate) fn is_backup_artifact(name: &str) -> bool {
    is_backup_name(name)
}

/// Reject a backup directory that sits inside the open vault: backing up the
/// vault into itself recurses into its own archive. The frontend guards this
/// too, but the backend must not trust the renderer for the boundary.
fn reject_dir_inside_vault(dir: &Path, vault: &VaultState) -> CmdResult<()> {
    let Ok(vault_root) = vault.root() else {
        return Ok(()); // no vault open → nothing to nest into
    };
    let vault_root = fs::canonicalize(&vault_root).unwrap_or(vault_root);
    if dir.starts_with(&vault_root) {
        return Err("backup folder must not be inside the open vault".into());
    }
    Ok(())
}

/// Chunked backup sessions are owned by the backend, not a shared path.
pub(crate) fn binary_exports() -> &'static Mutex<binary_export::Exports> {
    static EXPORTS: std::sync::OnceLock<Mutex<binary_export::Exports>> = std::sync::OnceLock::new();
    EXPORTS.get_or_init(|| Mutex::new(binary_export::Exports::default()))
}

/// Canonicalize a picked directory and verify it still exists as a directory.
fn canonical_dir(raw: &Path) -> CmdResult<PathBuf> {
    let abs = fs::canonicalize(raw).map_err(|e| io_error_message("backup folder", &e))?;
    if !abs.is_dir() {
        return Err("backup folder is not a directory".into());
    }
    Ok(PathBuf::from(strip_verbatim(&abs.to_string_lossy())))
}

/// A granted backup directory: opaque token for later calls, display path for
/// the settings UI.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupDirGrant {
    pub(crate) token: String,
    pub(crate) dir: String,
}

/// Native folder picker. A script in the renderer can invoke this command, but
/// it cannot choose the returned directory without the user picking it in the
/// OS dialog. The picked dir is remembered in the persisted backend allowlist
/// so a later session can re-issue the same grant without another pick.
#[tauri::command(async)]
pub(crate) fn export_pick_backup_dir(
    app: tauri::AppHandle,
    state: tauri::State<'_, BackupTargets>,
    vault: tauri::State<'_, VaultState>,
    current: Option<String>,
) -> CmdResult<Option<BackupDirGrant>> {
    let mut builder = app.dialog().file().set_title("Choose a backup folder");
    if let Some(current) = current.as_deref() {
        if let Ok(cur) = canonical_dir(Path::new(current)) {
            builder = builder.set_directory(cur);
        }
    }
    let Some(picked) = builder.blocking_pick_folder() else {
        return Ok(None);
    };
    let picked = picked.into_path().map_err(|e| {
        eprintln!("[export] folder dialog invalid path: {e}");
        "folder dialog returned an invalid path".to_string()
    })?;
    let root = canonical_dir(&picked)?;
    reject_dir_inside_vault(&root, &vault)?;
    let root_value = root.to_string_lossy().into_owned();
    update_security_state(&app, |st| {
        if !st.backup_dirs.iter().any(|p| Path::new(p) == root) {
            st.backup_dirs.push(root_value.clone());
        }
        Ok(())
    })?;
    let token = state.issue(root.clone())?;
    Ok(Some(BackupDirGrant {
        token,
        dir: root_value,
    }))
}

/// Re-issue a grant for a directory that was approved through a native dialog
/// in an earlier session. A renderer-supplied old setting that has never been
/// approved returns `None` — the UI must ask the user to pick again.
#[tauri::command(async)]
pub(crate) fn export_resolve_backup_dir(
    app: tauri::AppHandle,
    state: tauri::State<'_, BackupTargets>,
    vault: tauri::State<'_, VaultState>,
    dir: String,
) -> CmdResult<Option<BackupDirGrant>> {
    let Ok(root) = canonical_dir(Path::new(&dir)) else {
        return Ok(None);
    };
    if reject_dir_inside_vault(&root, &vault).is_err() {
        return Ok(None);
    }
    let approved = load_security_state(&app)?
        .backup_dirs
        .iter()
        .any(|p| Path::new(p) == root);
    if !approved {
        return Ok(None);
    }
    let token = state.issue(root.clone())?;
    Ok(Some(BackupDirGrant {
        token,
        dir: root.to_string_lossy().into_owned(),
    }))
}

/// Begin a chunked backup archive. The destination directory must be one issued
/// by `export_pick_backup_dir`; the archive name must match the app's own
/// backup-name contract. Append/finish/abort only reference the returned
/// session id, never a path.
#[tauri::command(async)]
pub(crate) fn export_begin_binary(
    state: tauri::State<'_, BackupTargets>,
    dir_token: String,
    suggested_name: String,
    expected_bytes: u64,
) -> CmdResult<String> {
    let dir = state.resolve(&dir_token)?;
    if !is_backup_artifact(&suggested_name) {
        return Err(format!(
            "export destination name '{suggested_name}' is not a backup artifact"
        ));
    }
    let target = resolve_under(&dir, &suggested_name)?;
    binary_exports()
        .lock()
        .map_err(|e| e.to_string())?
        .begin(target, expected_bytes)
}

#[tauri::command(async)]
pub(crate) fn export_append_binary(session: String, data: String) -> CmdResult<()> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;
    binary_exports()
        .lock()
        .map_err(|e| e.to_string())?
        .append(&session, &bytes)
}

#[tauri::command(async)]
pub(crate) fn export_finish_binary(session: String) -> CmdResult<()> {
    binary_exports()
        .lock()
        .map_err(|e| e.to_string())?
        .finish(&session)
}

#[tauri::command(async)]
pub(crate) fn export_abort_binary(session: String) -> CmdResult<()> {
    binary_exports()
        .lock()
        .map_err(|e| e.to_string())?
        .abort(&session);
    Ok(())
}

/// List backup archives in an approved directory, sorted by name (the
/// timestamp is in the name, so name order is chronological). Only files
/// matching the backup-name contract are returned; anything else in the
/// folder is ignored.
#[tauri::command(async)]
pub(crate) fn export_list_backups(
    state: tauri::State<'_, BackupTargets>,
    dir_token: String,
) -> CmdResult<Vec<String>> {
    let dir = state.resolve(&dir_token)?;
    let rd = fs::read_dir(&dir).map_err(|e| io_error_message("list backups", &e))?;
    let mut names: Vec<String> = Vec::new();
    for entry in rd.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            if is_backup_name(name) {
                names.push(name.to_string());
            }
        }
    }
    names.sort();
    Ok(names)
}

/// Native confirmation text for deleting one backup archive.
fn delete_confirm_message(name: &str) -> String {
    format!("ADKM is about to delete:\n{name}\n\nAllow this?")
}

/// Delete ONE old backup archive inside an approved directory. The name must
/// match the backup-name contract and stay under the approved directory, so
/// this command can never become a general `rm`.
#[tauri::command(async)]
pub(crate) fn export_delete_backup(
    app: tauri::AppHandle,
    state: tauri::State<'_, BackupTargets>,
    dir_token: String,
    name: String,
) -> CmdResult<()> {
    let dir = state.resolve(&dir_token)?;
    if !is_backup_name(&name) {
        return Err(format!(
            "export_delete_backup: refusing to delete non-backup '{name}'"
        ));
    }
    let target = resolve_under(&dir, &name)?;
    if !native_confirm(
        &app,
        "Confirm backup deletion",
        &delete_confirm_message(&name),
    ) {
        return Err("export_delete_backup: cancelled by user".into());
    }
    fs::remove_file(&target).map_err(|e| io_error_message(&format!("delete backup {name}"), &e))
}

/// Dotted-name contracts used to decide what the app may delete.
#[cfg(test)]
mod policy_tests {
    use super::*;

    #[test]
    fn backup_name_contract_accepts_only_own_archives() {
        for good in [
            "adkm-backup-2026-01-01T00-00-00.zip",
            "adkm-backup-2026-01-01T00-00-00.adkmenc",
            "adkm-backup-2026-01-01T00-00-00.manifest.json",
        ] {
            assert!(is_backup_name(good), "{good:?} should be deletable");
        }
        for bad in [
            "x.zip",
            "adkm-backup-x",
            "adkm-backup-x.zip.exe",
            "adkm-backup-x.zip.part",
            "adkm-backup-x.txt",
            "",
        ] {
            assert!(!is_backup_name(bad), "{bad:?} must not look deletable");
        }
    }

    #[test]
    fn artifact_contract_accepts_archives_envelopes_and_sidecars() {
        for good in [
            "adkm-backup-2026-01-01T00-00-00.zip",
            "adkm-backup-2026-01-01T00-00-00.adkmenc",
            "adkm-backup-2026-01-01T00-00-00.manifest.json",
        ] {
            assert!(is_backup_artifact(good), "{good:?} should be an artifact");
        }
        for bad in [
            "adkm-backup-x.txt",
            "notes/adkm-backup-x.zip",
            "adkm-backup-x.zip.exe",
        ] {
            assert!(!is_backup_artifact(bad), "{bad:?} must not be an artifact");
        }
    }

    #[test]
    fn delete_confirm_message_uses_real_newlines() {
        let name = "adkm-backup-2026-01-01T00-00-00.zip";
        assert_eq!(
            delete_confirm_message(name),
            format!("ADKM is about to delete:\n{name}\n\nAllow this?")
        );
    }
}
