//! The persisted trusted-vault file (`security-state.json`).
//!
//! Stored in app data, never in localStorage — renderer script can forge
//! localStorage, and this file is what decides which roots file commands may
//! touch without asking.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::Manager;

use super::CmdResult;

/// Persisted backend-side vault trust: the canonical current root plus the
/// canonical roots the user has actually chosen in a native dialog.
#[derive(Default, Serialize, Deserialize)]
pub(crate) struct SecurityState {
    pub(crate) current: Option<String>,
    pub(crate) allowlist: Vec<String>,
    /// LLM hosts explicitly approved in a native dialog (#42).
    #[serde(default)]
    pub(crate) llm_hosts: Vec<String>,
}

pub(crate) fn security_state_path(app: &tauri::AppHandle) -> CmdResult<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir app data: {e}"))?;
    Ok(dir.join("security-state.json"))
}

pub(crate) fn load_security_state(app: &tauri::AppHandle) -> CmdResult<SecurityState> {
    load_security_state_at(&security_state_path(app)?)
}

pub(crate) fn save_security_state(app: &tauri::AppHandle, state: &SecurityState) -> CmdResult<()> {
    save_security_state_at(&security_state_path(app)?, state)
}

/// Read the trusted-vault file at `path`. Missing file is `Ok(default)` so a
/// first run is not an error; a corrupt file IS an error (silently resetting it
/// would drop the user's allowlist without telling anyone).
pub(crate) fn load_security_state_at(path: &Path) -> CmdResult<SecurityState> {
    match fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("security state: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SecurityState::default()),
        Err(e) => Err(format!("read security state: {e}")),
    }
}

pub(crate) fn save_security_state_at(path: &Path, state: &SecurityState) -> CmdResult<()> {
    let json = serde_json::to_string_pretty(state).map_err(|e| format!("security state: {e}"))?;
    super::write_atomic(path, json.as_bytes()).map_err(|e| format!("write security state: {e}"))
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

        let state = SecurityState {
            current: Some("C:/v".into()),
            allowlist: vec!["C:/v".into()],
            llm_hosts: vec!["127.0.0.1".into()],
        };
        save_security_state_at(&path, &state).unwrap();
        let back = load_security_state_at(&path).unwrap();
        assert_eq!(back.current.as_deref(), Some("C:/v"));
        assert_eq!(back.allowlist, vec!["C:/v".to_string()]);
        assert_eq!(back.llm_hosts, vec!["127.0.0.1".to_string()]);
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
}
