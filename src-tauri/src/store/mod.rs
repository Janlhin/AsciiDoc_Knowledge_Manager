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
pub(crate) type CmdResult<T> = Result<T, String>;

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
    pub(crate) fn root(&self) -> CmdResult<PathBuf> {
        self.0
            .lock()
            .map_err(|_| "vault state poisoned".to_string())?
            .clone()
            .ok_or_else(|| "no vault is open".to_string())
    }

    pub(crate) fn set(&self, root: PathBuf) -> CmdResult<()> {
        *self
            .0
            .lock()
            .map_err(|_| "vault state poisoned".to_string())? = Some(root);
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

/// Backend-approved off-disk backup directories: issued opaque token →
/// canonical directory. The renderer never passes an absolute write/delete
/// target; it only names the token it received from a backend-picked dialog.
#[derive(Default)]
pub(crate) struct BackupTargets(pub(crate) Mutex<HashMap<String, PathBuf>>);

impl BackupTargets {
    /// Record an approved directory and hand back an opaque token for it.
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
        self.0
            .lock()
            .map_err(|_| "backup targets poisoned".to_string())?
            .insert(token.clone(), root);
        Ok(token)
    }

    /// Resolve an issued token to its canonical approved directory.
    pub(crate) fn resolve(&self, token: &str) -> CmdResult<PathBuf> {
        self.0
            .lock()
            .map_err(|_| "backup targets poisoned".to_string())?
            .get(token)
            .cloned()
            .ok_or_else(|| "unknown or expired backup target".to_string())
    }
}
