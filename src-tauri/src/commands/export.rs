//! Exporting and importing: streamed binary sessions, one-shot writes and the
//! backup archive housekeeping around them.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::Engine as _;

use super::*;

/// Write exported note content (UTF-8) to an ABSOLUTE path returned by the
/// native save dialog. No safe_join on purpose — exporting outside the vault
/// is the point; the path always comes from a user-driven dialog, which also
/// guarantees the parent directory exists. Relative paths are rejected.
/// `(async)`: file IO runs off the main thread (R6 lesson).
#[tauri::command(async)]
pub(crate) fn export_write(app: tauri::AppHandle, path: String, content: String) -> CmdResult<()> {
    let abs = Path::new(&path);
    if !abs.is_absolute() {
        return Err(format!("export_write: path must be absolute, got '{path}'"));
    }
    if !native_confirm(
        &app,
        "Confirm file export",
        &format!("ADKM is about to write to://n{path}//n//nAllow this export?"),
    ) {
        return Err("export_write: cancelled by user".into());
    }
    // sibling temp file + rename: a mid-write failure (disk full, kill) must
    // never leave a user-chosen existing file truncated
    write_atomic(abs, content.as_bytes()).map_err(|e| format!("export_write {path}: {e}"))
}

/// T-057: name contract for off-disk backup archives. Pruning/deleting outside
/// the vault is only ever allowed on files this app itself named, so a bug can
/// never eat a user's unrelated file in the backup folder.
pub(crate) const BACKUP_PREFIX: &str = "adkm-backup-";

pub(crate) const BACKUP_SUFFIX: &str = ".zip";

pub(crate) fn is_backup_name(name: &str) -> bool {
    name.starts_with(BACKUP_PREFIX) && name.ends_with(BACKUP_SUFFIX)
}

/// Write base64-encoded bytes to an ABSOLUTE path (T-057 off-disk backup).
/// Same guarantees as `export_write`: relative paths rejected, sibling temp
/// file + rename so a half-written archive can never replace a good one.
#[tauri::command(async)]
pub(crate) fn export_write_binary(
    app: tauri::AppHandle,
    path: String,
    data: String,
) -> CmdResult<()> {
    use base64::Engine as _;
    let abs = Path::new(&path);
    if !abs.is_absolute() {
        return Err(format!(
            "export_write_binary: path must be absolute, got '{path}'"
        ));
    }
    if !native_confirm(
        &app,
        "Confirm file export",
        &format!("ADKM is about to write binary data to://n{path}//n//nAllow this export?"),
    ) {
        return Err("export_write_binary: cancelled by user".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("export_write_binary: bad base64: {e}"))?;
    write_atomic(abs, &bytes).map_err(|e| format!("export_write_binary {path}: {e}"))
}

/// Chunked backup sessions are owned by the backend, not a shared path.
pub(crate) fn binary_exports() -> &'static Mutex<binary_export::Exports> {
    static EXPORTS: std::sync::OnceLock<Mutex<binary_export::Exports>> = std::sync::OnceLock::new();
    EXPORTS.get_or_init(|| Mutex::new(binary_export::Exports::default()))
}

#[tauri::command(async)]
pub(crate) fn export_begin_binary(
    app: tauri::AppHandle,
    path: String,
    expected_bytes: u64,
) -> CmdResult<String> {
    if !native_confirm(
        &app,
        "Confirm backup export",
        &format!("ADKM is about to write a backup to://n{path}//n//nAllow this export?"),
    ) {
        return Err("export_begin_binary: cancelled by user".into());
    }
    binary_exports()
        .lock()
        .map_err(|e| e.to_string())?
        .begin(PathBuf::from(path), expected_bytes)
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

/// List backup archives in an ABSOLUTE directory, sorted by name (the timestamp
/// is in the name, so name order is chronological). Only files matching the
/// backup-name contract are returned; anything else in the folder is ignored.
#[tauri::command(async)]
pub(crate) fn export_list_backups(dir: String) -> CmdResult<Vec<String>> {
    let abs = Path::new(&dir);
    if !abs.is_absolute() {
        return Err(format!(
            "export_list_backups: dir must be absolute, got '{dir}'"
        ));
    }
    let rd = fs::read_dir(abs).map_err(|e| format!("export_list_backups {dir}: {e}"))?;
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

/// Delete ONE old backup archive. Refuses any path whose file name does not match
/// the backup-name contract — this command must never become a general `rm`.
#[tauri::command(async)]
pub(crate) fn export_delete_backup(app: tauri::AppHandle, path: String) -> CmdResult<()> {
    let abs = Path::new(&path);
    if !abs.is_absolute() {
        return Err(format!(
            "export_delete_backup: path must be absolute, got '{path}'"
        ));
    }
    if !native_confirm(
        &app,
        "Confirm backup deletion",
        &format!("ADKM is about to delete://n{path}//n//nAllow this?"),
    ) {
        return Err("export_delete_backup: cancelled by user".into());
    }
    let name = abs.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !is_backup_name(name) {
        return Err(format!(
            "export_delete_backup: refusing to delete non-backup '{name}'"
        ));
    }
    fs::remove_file(abs).map_err(|e| format!("export_delete_backup {path}: {e}"))
}

/// Restore one entry from an extracted backup archive into a user-chosen
/// directory. The target path goes through the shared vault-path gate, so
/// traversal, absolute paths and symlink/junction detours are refused.
#[tauri::command(async)]
pub(crate) fn restore_write_file(dir: String, rel_path: String, data: String) -> CmdResult<()> {
    let root = Path::new(&dir);
    if !root.is_absolute() {
        return Err(format!(
            "restore_write_file: dir must be absolute, got '{dir}'"
        ));
    }
    let target = resolve_under(root, &rel_path)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("restore_write_file: bad base64: {e}"))?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("restore_write_file: mkdir {}: {e}", parent.display()))?;
    }
    let mut tmp_name = target
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    tmp_name.push(".geode-restore.tmp");
    let tmp = target.with_file_name(tmp_name);
    fs::write(&tmp, &bytes)
        .and_then(|_| binary_export::publish_new(&tmp, &target))
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("restore_write_file {}: {e}", target.display())
        })
}

/// Dotted-name contracts used to decide what the app may delete.
#[cfg(test)]
mod policy_tests {
    use super::*;

    #[test]
    fn backup_name_contract_accepts_only_own_archives() {
        assert!(is_backup_name("adkm-backup-2026-01-01T00-00-00.zip"));
        for bad in [
            "x.zip",
            "adkm-backup-x",
            "adkm-backup-x.zip.exe",
            "adkm-backup-x.zip.part",
            "",
        ] {
            assert!(!is_backup_name(bad), "{bad:?} must not look deletable");
        }
    }
}

/// Backup restore guardrails: writes stay under the chosen directory.
#[cfg(test)]
mod restore_write_tests {
    use super::*;
    use crate::test_support::Scratch;

    #[test]
    fn writes_nested_file_under_target_dir() {
        let s = Scratch::new("restore");
        let data = base64::engine::general_purpose::STANDARD.encode("hello vault");
        restore_write_file(
            s.0.to_string_lossy().into_owned(),
            "notes/a.md".into(),
            data,
        )
        .unwrap();
        assert_eq!(fs::read(s.path("notes/a.md")).unwrap(), b"hello vault");
    }

    #[test]
    fn rejects_traversal_and_absolute_paths() {
        let s = Scratch::new("restore-guard");
        let root = s.0.to_string_lossy().into_owned();
        assert!(restore_write_file(root.clone(), "../escape.txt".into(), "".into()).is_err());
        assert!(restore_write_file(root.clone(), "C:\\Windows\\x.txt".into(), "".into()).is_err());
        assert!(!s.path("escape.txt").exists());
    }
}
