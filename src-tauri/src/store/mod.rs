//! Backend-owned state and the rules that guard it.
//!
//! Everything here is the app's own bookkeeping — which vault is open, the live
//! watcher handle, in-flight LLM cancel flags, the persisted trusted-vault file
//! — plus the write primitives those records go through. No command lives here;
//! commands live in `commands/` and only use this module.

mod security_state;
mod write;

pub(crate) use security_state::{load_security_state, update_security_state};
pub(crate) use write::{sweep_geode_tmp, write_atomic, write_new};

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use notify::RecommendedWatcher;

use crate::security::resolve_under;

/// Every command returns this. Kept as a plain `String` error on purpose: the
/// renderer matches on the prefix, so the type must not change here.
/// Stable prefixes are catalogued in `docs/IPC-ERROR-CONTRACT.adoc` (#118).
pub(crate) type CmdResult<T> = Result<T, String>;

/// Documented prefix for a poisoned backend state lock.
pub(crate) const ERR_VAULT_STATE_POISONED: &str = "vault state poisoned";
/// Documented prefix for commands that require an open vault.
pub(crate) const ERR_NO_VAULT_OPEN: &str = "no vault is open";

/// Serialises vault mutations that check-then-act on the filesystem (create,
/// mkdir, rename, delete, trash), so two commands from this app cannot
/// interleave between the check and the change. Held only across the local
/// filesystem probe + act — never across a dialog or network call.
pub(crate) static VAULT_MUTATION_LOCK: Mutex<()> = Mutex::new(());

/// Active vault filesystem watcher. Replacing the inner watcher drops the old
/// one, which disconnects its mpsc channel and lets its debounce thread exit.
pub(crate) struct WatcherState(pub(crate) Mutex<Option<RecommendedWatcher>>);

/// In-flight LLM streams: request id → cooperative cancel flag. Cancellation is
/// polled line-by-line while reading the SSE response (no socket shutdown race).
#[derive(Default)]
pub(crate) struct LlmCancels(pub(crate) Mutex<HashMap<String, Arc<AtomicBool>>>);

/// #39: the ONLY authority for "which vault is open". The root is canonical
/// and can only be set by a command that either receives a CLI argument or a
/// path selected through a native dialog / already in the persisted allowlist.
/// Renderer code can never pass an arbitrary root to a file command.
#[derive(Default)]
pub(crate) struct VaultState(pub(crate) Mutex<Option<PathBuf>>);

impl VaultState {
    /// Current canonical root, or `Ok(None)` when no vault is open. A poisoned
    /// lock is an explicit `Err` so `vault_current` never disguises state
    /// corruption as "no vault open" (#118).
    pub(crate) fn current(&self) -> CmdResult<Option<String>> {
        Ok(self
            .0
            .lock()
            .map_err(|_| ERR_VAULT_STATE_POISONED.to_string())?
            .clone()
            .map(|p| p.to_string_lossy().into_owned()))
    }

    pub(crate) fn root(&self) -> CmdResult<PathBuf> {
        self.0
            .lock()
            .map_err(|_| ERR_VAULT_STATE_POISONED.to_string())?
            .clone()
            .ok_or_else(|| ERR_NO_VAULT_OPEN.to_string())
    }

    pub(crate) fn set(&self, root: PathBuf) -> CmdResult<()> {
        *self
            .0
            .lock()
            .map_err(|_| ERR_VAULT_STATE_POISONED.to_string())? = Some(root);
        Ok(())
    }

    /// Resolve a vault-relative path against the backend-owned root (#39/#41).
    pub(crate) fn resolve(&self, rel: &str) -> CmdResult<PathBuf> {
        resolve_under(&self.root()?, rel)
    }

    /// Resolve a path under `<vault>/.obsidian`.
    pub(crate) fn resolve_config(&self, rel: &str) -> CmdResult<PathBuf> {
        let config_rel = format!(".obsidian/{}", rel.trim_start_matches(['/', '\\']));
        self.resolve(&config_rel)
    }
}

/// Monotone issuer for opaque target tokens (backup dir grants).
static TARGET_SEQ: AtomicU64 = AtomicU64::new(1);

/// Upper bound on issued backup-target tokens. Once the table reaches this
/// size, the oldest grant is evicted before a new one is inserted. Per-root
/// reissue collapses older tokens for the same directory on its own, so this
/// cap only guards against a long-running session accumulating many distinct
/// approved directories.
const MAX_BACKUP_TARGETS: usize = 64;

/// Backend-approved off-disk backup directories: issued opaque token →
/// (canonical directory, insertion sequence). The renderer never passes an
/// absolute write/delete target; it only names the token it received from a
/// backend-picked dialog.
#[derive(Default)]
pub(crate) struct BackupTargets(pub(crate) Mutex<HashMap<String, (PathBuf, u64)>>);

impl BackupTargets {
    /// Record an approved directory and hand back an opaque token for it.
    ///
    /// Re-issuing the same directory retires its earlier token: only the newest
    /// grant for a root stays valid. Past the cap, the oldest live grant is
    /// evicted insertion-ordered.
    pub(crate) fn issue(&self, root: PathBuf) -> CmdResult<String> {
        let seq = TARGET_SEQ.fetch_add(1, Ordering::Relaxed);
        let token = format!(
            "dir-{}-{}-{seq}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_nanos()
        );
        let mut guard = self
            .0
            .lock()
            .map_err(|_| "backup targets poisoned".to_string())?;
        // One valid grant per directory: drop earlier tokens for this root
        // before counting against the cap.
        guard.retain(|_, (dir, _)| *dir != root);
        if guard.len() >= MAX_BACKUP_TARGETS {
            let oldest = guard.values().min_by_key(|(_, s)| *s).map(|(_, s)| *s);
            if let Some(oldest) = oldest {
                guard.retain(|_, (_, s)| *s != oldest);
            }
        }
        guard.insert(token.clone(), (root, seq));
        Ok(token)
    }

    /// Resolve an issued token to its canonical approved directory.
    pub(crate) fn resolve(&self, token: &str) -> CmdResult<PathBuf> {
        self.0
            .lock()
            .map_err(|_| "backup targets poisoned".to_string())?
            .get(token)
            .map(|(dir, _)| dir.clone())
            .ok_or_else(|| "unknown or expired backup target".to_string())
    }
}

#[cfg(test)]
mod backup_targets_tests {
    use super::*;

    #[test]
    fn reissue_same_directory_replaces_old_token() {
        let store = BackupTargets::default();
        let root = PathBuf::from("C:\\backups\\same");
        let old = store.issue(root.clone()).unwrap();
        let new = store.issue(root.clone()).unwrap();

        assert!(store.resolve(&old).is_err());
        assert_eq!(store.resolve(&new).unwrap(), root);
        // Only one grant for this root remains.
        assert_eq!(store.0.lock().unwrap().len(), 1);
    }

    #[test]
    fn different_directories_keep_independent_tokens() {
        let store = BackupTargets::default();
        let a = PathBuf::from("C:\\backups\\a");
        let b = PathBuf::from("C:\\backups\\b");
        let ta = store.issue(a.clone()).unwrap();
        let tb = store.issue(b.clone()).unwrap();

        assert_eq!(store.resolve(&ta).unwrap(), a);
        assert_eq!(store.resolve(&tb).unwrap(), b);
    }

    #[test]
    fn over_limit_evicts_oldest_token() {
        let store = BackupTargets::default();
        let mut oldest: Option<String> = None;
        for i in 0..=MAX_BACKUP_TARGETS {
            let root = PathBuf::from(format!("C:\\backups\\dir-{i}"));
            let token = store.issue(root).unwrap();
            if i == 0 {
                oldest = Some(token);
            }
        }

        assert!(store.resolve(&oldest.unwrap()).is_err());
        assert_eq!(store.0.lock().unwrap().len(), MAX_BACKUP_TARGETS);
    }
}

#[cfg(test)]
mod vault_state_tests {
    use super::*;

    /// Poison the state mutex the same way a panic in a command would.
    fn poisoned() -> std::sync::Arc<VaultState> {
        let state = std::sync::Arc::new(VaultState::default());
        let shared = std::sync::Arc::clone(&state);
        let _ = std::thread::spawn(move || {
            let _guard = shared.0.lock().unwrap();
            panic!("simulate command panic while holding vault state");
        })
        .join();
        state
    }

    #[test]
    fn current_distinguishes_no_vault_from_open_vault() {
        let state = VaultState::default();
        assert_eq!(state.current().unwrap(), None);
        assert_eq!(state.root().unwrap_err(), ERR_NO_VAULT_OPEN);

        state.set(PathBuf::from("C:\\vaults\\demo")).unwrap();
        assert_eq!(
            state.current().unwrap().as_deref(),
            Some("C:\\vaults\\demo")
        );
    }

    #[test]
    fn poisoned_state_returns_explicit_error_never_none() {
        let state = poisoned();
        assert_eq!(
            state.current().unwrap_err(),
            ERR_VAULT_STATE_POISONED,
            "a poisoned lock must not be disguised as `Ok(None)`"
        );
        assert_eq!(state.root().unwrap_err(), ERR_VAULT_STATE_POISONED);
        assert_eq!(
            state.set(PathBuf::from("C:\\vaults\\demo")).unwrap_err(),
            ERR_VAULT_STATE_POISONED
        );
        assert!(
            !state.current().unwrap_err().contains("C:\\"),
            "error strings must never carry local absolute paths (#190)"
        );
    }
}
