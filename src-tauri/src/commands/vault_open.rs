//! Opening and switching the vault: the commands that decide which root the
//! rest of the backend is allowed to touch.

use std::fs;
use std::path::{Path, PathBuf};

use tauri_plugin_dialog::DialogExt;

use super::*;

/// #39: the CLI folder is trusted input, but still canonicalized and written
/// into the backend-owned state. Never accept a vault root from renderer code.
pub(crate) fn canonical_vault_dir(raw: &str) -> CmdResult<PathBuf> {
    let abs = fs::canonicalize(raw)
        .map_err(|e| format!("vault folder not found or not accessible: {raw}: {e}"))?;
    if !abs.is_dir() {
        return Err(format!("vault folder is not a directory: {raw}"));
    }
    Ok(PathBuf::from(strip_verbatim(&abs.to_string_lossy())))
}

pub(crate) fn remember_root(app: &tauri::AppHandle, root: &Path) -> CmdResult<()> {
    let value = root.to_string_lossy().into_owned();
    update_security_state(app, |state| {
        if !state.allowlist.iter().any(|p| Path::new(p) == root) {
            state.allowlist.push(value.clone());
        }
        state.current = Some(value.clone());
        Ok(())
    })
}

/// Boot the backend vault state from the CLI argument or the persisted (native
/// dialog-approved) root. Returns the canonical path for the frontend cache.
#[tauri::command(async)]
pub(crate) fn vault_boot(
    app: tauri::AppHandle,
    state: tauri::State<'_, VaultState>,
) -> CmdResult<Option<String>> {
    let cli = std::env::args().nth(1);
    // A corrupt trusted-vault file is an explicit error, never "no saved vault" (#118).
    let saved = load_security_state(&app)?.current;
    let Some(candidate) = boot_candidate(cli.as_deref(), saved.as_deref()) else {
        return Ok(None);
    };
    if cli.is_some() {
        let _ = remember_root(&app, &candidate);
    }
    let path = candidate.to_string_lossy().into_owned();
    // A poisoned state lock must surface as an error instead of `None` (#118).
    state.set(candidate)?;
    Ok(Some(path))
}

/// Pick the vault root to boot: the CLI argument first (it is trusted input and
/// gets remembered), then the persisted root that a native dialog approved.
/// Anything that no longer canonicalizes into a directory is skipped.
pub(crate) fn boot_candidate(cli: Option<&str>, saved: Option<&str>) -> Option<PathBuf> {
    cli.and_then(|p| canonical_vault_dir(p).ok())
        .or_else(|| saved.and_then(|p| canonical_vault_dir(p).ok()))
}

/// Native folder picker. A script in the renderer can invoke this command, but
/// it cannot choose the returned path without the user picking it in the OS
/// dialog — this is the trust anchor for "which vault is open" (#39).
#[tauri::command(async)]
pub(crate) fn vault_open_dialog(
    app: tauri::AppHandle,
    state: tauri::State<'_, VaultState>,
) -> CmdResult<Option<String>> {
    let Some(picked) = app
        .dialog()
        .file()
        .set_title("Open vault folder")
        .blocking_pick_folder()
    else {
        return Ok(None);
    };
    let picked = picked
        .into_path()
        .map_err(|e| format!("vault dialog returned an invalid path: {e}"))?;
    let root = canonical_vault_dir(&picked.to_string_lossy())?;
    remember_root(&app, &root)?;
    state.set(root.clone())?;
    Ok(Some(root.to_string_lossy().into_owned()))
}

/// Reopen a vault previously approved through the native dialog. `path` is
/// accepted only when its canonical form is in the backend allowlist, so a
/// forged `C://` (or a localStorage-injected path) is rejected (#39).
#[tauri::command(async)]
pub(crate) fn vault_open_recent(
    app: tauri::AppHandle,
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<String> {
    let root = canonical_vault_dir(&path)?;
    let root_value = root.to_string_lossy().into_owned();
    update_security_state(&app, |saved| {
        if !saved
            .allowlist
            .iter()
            .any(|p| Path::new(p) == root.as_path())
        {
            return Err(format!("vault is not in the trusted vault list: {path}"));
        }
        saved.current = Some(root_value.clone());
        Ok(())
    })?;
    state.set(root.clone())?;
    Ok(root_value)
}

#[tauri::command(async)]
pub(crate) fn vault_current(state: tauri::State<'_, VaultState>) -> CmdResult<Option<String>> {
    state.current()
}

/// Boot root selection: the CLI argument is trusted input, the persisted root is
/// only used when it still canonicalizes into a directory.
#[cfg(test)]
mod boot_tests {
    use super::*;
    use crate::test_support::Scratch;

    #[test]
    fn cli_wins_and_invalid_candidates_are_skipped() {
        let a = Scratch::new("boot-a");
        let b = Scratch::new("boot-b");
        let a_s = a.0.to_string_lossy().into_owned();
        let b_s = b.0.to_string_lossy().into_owned();

        let picked = boot_candidate(Some(&a_s), Some(&b_s)).expect("cli wins");
        assert!(picked.is_dir());
        assert_eq!(picked.file_name(), a.0.file_name());

        let picked = boot_candidate(None, Some(&b_s)).expect("falls back to the persisted root");
        assert_eq!(picked.file_name(), b.0.file_name());

        let picked = boot_candidate(Some("Z:/definitely-missing"), Some(&b_s))
            .expect("a stale CLI argument falls through to the persisted root");
        assert_eq!(picked.file_name(), b.0.file_name());
    }

    #[test]
    fn nothing_usable_yields_none() {
        assert!(boot_candidate(Some("Z:/nope"), Some("Z:/also-nope")).is_none());
        assert!(boot_candidate(None, None).is_none());
    }

    #[test]
    fn command_signatures_return_explicit_cmd_result() {
        // Compile-time pin: neither command may degrade state corruption to `None`.
        let _: fn(tauri::AppHandle, tauri::State<'_, VaultState>) -> CmdResult<Option<String>> =
            vault_boot;
        let _: fn(tauri::State<'_, VaultState>) -> CmdResult<Option<String>> = vault_current;
    }
}
