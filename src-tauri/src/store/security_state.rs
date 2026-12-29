//! The persisted trusted-vault file (`security-state.json`).
//!
//! Stored in app data, never in localStorage — renderer script can forge
//! localStorage, and this file is what decides which roots file commands may
//! touch without asking.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::security::io_error_message;

use super::CmdResult;

/// Persisted backend-side vault trust: the canonical current root plus the
/// canonical roots the user has actually chosen in a native dialog.
#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct SecurityState {
    pub(crate) current: Option<String>,
    pub(crate) allowlist: Vec<String>,
    /// LLM hosts explicitly approved in a native dialog (#42).
    #[serde(default)]
    pub(crate) llm_hosts: Vec<String>,
    /// Backup folders the user picked through a native folder dialog, so a
    /// renderer-supplied old setting can be re-approved without another pick.
    #[serde(default)]
    pub(crate) backup_dirs: Vec<String>,
    /// Plugins the user confirmed in a native dialog. Identifiers are opaque
    /// strings supplied by the caller (file name or `name@hash`); the backend
    /// only compares and deduplicates them, never parses a hash.
    #[serde(default)]
    pub(crate) approved_plugins: Vec<String>,
}

pub(crate) fn security_state_path(app: &tauri::AppHandle) -> CmdResult<PathBuf> {
    let dir = app.path().app_data_dir().map_err(|e| {
        eprintln!("[security state] app data dir: {e}");
        "app data dir: unavailable".to_string()
    })?;
    fs::create_dir_all(&dir).map_err(|e| io_error_message("mkdir app data", &e))?;
    Ok(dir.join("security-state.json"))
}

pub(crate) fn load_security_state(app: &tauri::AppHandle) -> CmdResult<SecurityState> {
    load_security_state_at(&security_state_path(app)?)
}

/// The one lock every read-modify-write of the trusted-vault file goes through.
/// It is held for the load+edit+save triple only — never across a user decision,
/// because the OS dialogs this file gates can stay open for seconds.
static STATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_state() -> std::sync::MutexGuard<'static, ()> {
    // A panic in one editor must not wedge every later vault operation, so a
    // poisoned lock is recovered rather than propagated.
    STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Read, edit, write back — as one step. Two commands updating the file at the
/// same time both take effect; neither can write back a snapshot that predates
/// the other's change. `edit` returns an error to abort without writing.
pub(crate) fn update_security_state_at<F>(path: &Path, edit: F) -> CmdResult<()>
where
    F: FnOnce(&mut SecurityState) -> CmdResult<()>,
{
    let _guard = lock_state();
    let mut state = load_security_state_at(path)?;
    edit(&mut state)?;
    save_security_state_at(path, &state)
}

pub(crate) fn update_security_state<F>(app: &tauri::AppHandle, edit: F) -> CmdResult<()>
where
    F: FnOnce(&mut SecurityState) -> CmdResult<()>,
{
    update_security_state_at(&security_state_path(app)?, edit)
}

/// Read the trusted-vault file at `path`. Missing file is `Ok(default)` so a
/// first run is not an error; a corrupt file IS an error (silently resetting it
/// would drop the user's allowlist without telling anyone).
pub(crate) fn load_security_state_at(path: &Path) -> CmdResult<SecurityState> {
    match fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("security state: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SecurityState::default()),
        Err(e) => Err(io_error_message("read security state", &e)),
    }
}

pub(crate) fn save_security_state_at(path: &Path, state: &SecurityState) -> CmdResult<()> {
    let json = serde_json::to_string_pretty(state).map_err(|e| format!("security state: {e}"))?;
    super::write_atomic(path, json.as_bytes())
        .map_err(|e| io_error_message("write security state", &e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Scratch;

    #[test]
    fn missing_file_is_default_and_roundtrip_keeps_entries() {
        let s = Scratch::new("state");
        let path = s.path("security-state.json");
        let empty = load_security_state_at(&path).unwrap();
        assert!(empty.current.is_none());
        assert!(empty.allowlist.is_empty());
        assert!(empty.llm_hosts.is_empty());
        assert!(empty.approved_plugins.is_empty());

        let state = SecurityState {
            current: Some("C:/v".into()),
            allowlist: vec!["C:/v".into()],
            llm_hosts: vec!["127.0.0.1".into()],
            backup_dirs: vec!["D:/bk".into()],
            approved_plugins: vec!["a.js".into(), "b.js@deadbeef".into()],
        };
        save_security_state_at(&path, &state).unwrap();
        let back = load_security_state_at(&path).unwrap();
        assert_eq!(back.current.as_deref(), Some("C:/v"));
        assert_eq!(back.allowlist, vec!["C:/v".to_string()]);
        assert_eq!(back.llm_hosts, vec!["127.0.0.1".to_string()]);
        assert_eq!(
            back.approved_plugins,
            vec!["a.js".to_string(), "b.js@deadbeef".to_string()]
        );
    }

    #[test]
    fn legacy_state_without_approved_plugins_defaults_to_empty() {
        let s = Scratch::new("state-legacy");
        let path = s.path("security-state.json");
        fs::write(&path, b"{\"current\":\"C:/v\",\"allowlist\":[\"C:/v\"]}").unwrap();
        let state = load_security_state_at(&path).unwrap();
        assert_eq!(state.current.as_deref(), Some("C:/v"));
        assert!(state.approved_plugins.is_empty());
    }

    #[test]
    fn corrupt_file_is_an_error_not_a_silent_reset() {
        let s = Scratch::new("state-corrupt");
        let path = s.path("security-state.json");
        fs::write(&path, b"{\"allowlist\": [").unwrap();
        assert!(
            load_security_state_at(&path).is_err(),
            "a truncated file must not look like a fresh install"
        );
    }

    #[test]
    fn io_errors_keep_stable_prefix_without_local_absolute_path() {
        let s = Scratch::new("state-path-free");
        let path = s.path("security-state.json");
        // A directory at the state file's path fails to read on every platform.
        fs::create_dir(&path).unwrap();
        let err = load_security_state_at(&path).unwrap_err();
        assert!(err.starts_with("read security state:"), "prefix: {err}");
        assert!(
            !err.contains(s.0.to_string_lossy().as_ref()),
            "wire error leaked local path: {err}"
        );
        assert!(
            !err.contains("\\\\?\\"),
            "wire error leaked verbatim path: {err}"
        );

        let blocked = s.path("blocked");
        fs::write(&blocked, b"not a dir").unwrap();
        let err = save_security_state_at(
            &blocked.join("security-state.json"),
            &SecurityState::default(),
        )
        .unwrap_err();
        assert!(err.starts_with("write security state:"), "prefix: {err}");
        assert!(
            !err.contains(s.0.to_string_lossy().as_ref()),
            "wire error leaked local path: {err}"
        );
    }

    #[test]
    fn concurrent_trust_grants_are_not_lost() {
        let s = Scratch::new("state-race");
        let path = s.path("security-state.json");
        save_security_state_at(&path, &SecurityState::default()).unwrap();

        let mut handles = Vec::new();
        for i in 0..16 {
            let path = path.clone();
            handles.push(std::thread::spawn(move || {
                // One grant, exactly as a command performs it.
                update_security_state_at(&path, |state| {
                    state.allowlist.push(format!("C:/vault-{i}"));
                    Ok(())
                })
                .unwrap();
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }

        let back = load_security_state_at(&path).unwrap();
        assert_eq!(
            back.allowlist.len(),
            16,
            "a concurrent grant was overwritten: {:?}",
            back.allowlist
        );
    }
}
