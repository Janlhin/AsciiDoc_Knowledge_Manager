// Geode — Tauri 2 backend. Filesystem commands for the vault.
// Command contract mirrors src/core/vault.ts (TauriVaultAdapter).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::Engine as _;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

mod binary_export;
mod features;
mod git_backup;
mod security;
use security::{resolve_under, strip_verbatim, validate_url, UrlPolicy};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use ureq::RequestExt;

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Node {
    File {
        path: String,
        name: String,
        basename: String,
        extension: String,
        /// ms epoch — birthtime (falls back to mtime where the FS has no created()).
        ctime: f64,
        /// ms epoch — last modified.
        mtime: f64,
        /// bytes on disk.
        size: f64,
    },
    Folder {
        path: String,
        name: String,
        children: Vec<Node>,
    },
}

#[derive(Serialize)]
struct PluginFile {
    name: String,
    content: String,
}

/// An installed Obsidian community plugin under `<vault>/.obsidian/plugins/<dir>/`.
/// Mirrors `ObsidianPluginSource` in src/core/vault.ts (serde camelCase).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ObsidianPluginSource {
    dir: String,
    manifest_json: String,
    main_js: String,
    styles_css: Option<String>,
    data_json: Option<String>,
}

/// A directory entry under `<vault>/.obsidian/<path>`.
/// Mirrors `ConfigDirEntry` in src/core/vault.ts (serde camelCase).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigDirEntry {
    name: String,
    is_dir: bool,
}

/// Active vault filesystem watcher. Replacing the inner watcher drops the old
/// one, which disconnects its mpsc channel and lets its debounce thread exit.
struct WatcherState(Mutex<Option<RecommendedWatcher>>);

/// In-flight LLM streams: request id → cooperative cancel flag. Cancellation is
/// polled line-by-line while reading the SSE response (no socket shutdown race).
#[derive(Default)]
struct LlmCancels(Mutex<HashMap<String, Arc<AtomicBool>>>);

/// #39: the ONLY authority for "which vault is open". The root is canonical
/// and can only be set by a command that either receives a CLI argument or a
/// path selected through a native dialog / already in the persisted allowlist.
/// Renderer code can never pass an arbitrary root to a file command.
#[derive(Default)]
struct VaultState(Mutex<Option<PathBuf>>);

impl VaultState {
    fn root(&self) -> CmdResult<PathBuf> {
        self.0
            .lock()
            .map_err(|_| "vault state poisoned".to_string())?
            .clone()
            .ok_or_else(|| "no vault is open".to_string())
    }

    fn set(&self, root: PathBuf) -> CmdResult<()> {
        *self
            .0
            .lock()
            .map_err(|_| "vault state poisoned".to_string())? = Some(root);
        Ok(())
    }

    /// Resolve a vault-relative path against the backend-owned root (#39/#41).
    fn resolve(&self, rel: &str) -> CmdResult<PathBuf> {
        resolve_under(&self.root()?, rel)
    }

    /// Resolve a path under `<vault>/.obsidian`.
    fn resolve_config(&self, rel: &str) -> CmdResult<PathBuf> {
        let config_rel = format!(".obsidian/{}", rel.trim_start_matches(['/', '\\']));
        self.resolve(&config_rel)
    }
}

/// Persisted backend-side vault trust: the canonical current root plus the
/// canonical roots the user has actually chosen in a native dialog. Stored in
/// app data, NOT localStorage (which renderer script can forge).
#[derive(Default, Serialize, Deserialize)]
struct SecurityState {
    current: Option<String>,
    allowlist: Vec<String>,
    /// LLM hosts explicitly approved in a native dialog (#42).
    #[serde(default)]
    llm_hosts: Vec<String>,
}

fn security_state_path(app: &tauri::AppHandle) -> CmdResult<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir app data: {e}"))?;
    Ok(dir.join("security-state.json"))
}

fn load_security_state(app: &tauri::AppHandle) -> CmdResult<SecurityState> {
    load_security_state_at(&security_state_path(app)?)
}

fn save_security_state(app: &tauri::AppHandle, state: &SecurityState) -> CmdResult<()> {
    save_security_state_at(&security_state_path(app)?, state)
}

/// Read the trusted-vault file at `path`. Missing file is `Ok(default)` so a
/// first run is not an error; a corrupt file IS an error (silently resetting it
/// would drop the user's allowlist without telling anyone).
fn load_security_state_at(path: &Path) -> CmdResult<SecurityState> {
    match fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("security state: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SecurityState::default()),
        Err(e) => Err(format!("read security state: {e}")),
    }
}

fn save_security_state_at(path: &Path, state: &SecurityState) -> CmdResult<()> {
    let json = serde_json::to_string_pretty(state).map_err(|e| format!("security state: {e}"))?;
    fs::write(path, json).map_err(|e| format!("write security state: {e}"))
}

/// Serialises vault mutations that check-then-act on the filesystem (currently
/// rename's "does the target exist?" probe), so two commands from this app cannot
/// interleave between the check and the move.
static VAULT_MUTATION_LOCK: Mutex<()> = Mutex::new(());

type CmdResult<T> = Result<T, String>;

fn node_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// SystemTime → ms epoch (R265, TFile.stat). Pre-epoch / errored times → 0.
fn system_time_ms(t: std::time::SystemTime) -> f64 {
    t.duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// #39: the CLI folder is trusted input, but still canonicalized and written
/// into the backend-owned state. Never accept a vault root from renderer code.
fn canonical_vault_dir(raw: &str) -> CmdResult<PathBuf> {
    let abs = fs::canonicalize(raw)
        .map_err(|e| format!("vault folder not found or not accessible: {raw}: {e}"))?;
    if !abs.is_dir() {
        return Err(format!("vault folder is not a directory: {raw}"));
    }
    Ok(PathBuf::from(strip_verbatim(&abs.to_string_lossy())))
}

fn remember_root(app: &tauri::AppHandle, root: &Path) -> CmdResult<()> {
    let value = root.to_string_lossy().into_owned();
    let mut state = load_security_state(app)?;
    if !state.allowlist.iter().any(|p| Path::new(p) == root) {
        state.allowlist.push(value.clone());
    }
    state.current = Some(value);
    save_security_state(app, &state)
}

/// Boot the backend vault state from the CLI argument or the persisted (native
/// dialog-approved) root. Returns the canonical path for the frontend cache.
#[tauri::command(async)]
fn vault_boot(app: tauri::AppHandle, state: tauri::State<'_, VaultState>) -> Option<String> {
    let cli = std::env::args().nth(1);
    let saved = load_security_state(&app).ok().and_then(|s| s.current);
    let candidate = boot_candidate(cli.as_deref(), saved.as_deref())?;
    if cli.is_some() {
        let _ = remember_root(&app, &candidate);
    }
    let path = candidate.to_string_lossy().into_owned();
    state.set(candidate).ok()?;
    Some(path)
}

/// Pick the vault root to boot: the CLI argument first (it is trusted input and
/// gets remembered), then the persisted root that a native dialog approved.
/// Anything that no longer canonicalizes into a directory is skipped.
fn boot_candidate(cli: Option<&str>, saved: Option<&str>) -> Option<PathBuf> {
    cli.and_then(|p| canonical_vault_dir(p).ok())
        .or_else(|| saved.and_then(|p| canonical_vault_dir(p).ok()))
}

/// Native folder picker. A script in the renderer can invoke this command, but
/// it cannot choose the returned path without the user picking it in the OS
/// dialog — this is the trust anchor for "which vault is open" (#39).
#[tauri::command(async)]
fn vault_open_dialog(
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
fn vault_open_recent(
    app: tauri::AppHandle,
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<String> {
    let root = canonical_vault_dir(&path)?;
    let saved = load_security_state(&app)?;
    if !saved
        .allowlist
        .iter()
        .any(|p| Path::new(p) == root.as_path())
    {
        return Err(format!("vault is not in the trusted vault list: {path}"));
    }
    let mut saved = saved;
    saved.current = Some(root.to_string_lossy().into_owned());
    save_security_state(&app, &saved)?;
    state.set(root.clone())?;
    Ok(root.to_string_lossy().into_owned())
}

#[tauri::command(async)]
fn vault_current(state: tauri::State<'_, VaultState>) -> Option<String> {
    state
        .0
        .lock()
        .ok()?
        .clone()
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command(async)]
fn vault_list(state: tauri::State<'_, VaultState>) -> CmdResult<Node> {
    let root = state.root()?;
    Ok(Node::Folder {
        path: String::new(),
        name: node_name(&root),
        children: read_dir_recursive(&root, &root, "")?,
    })
}

/// Recursive tree read that never follows symlinks/junctions out of the vault.
fn read_dir_recursive(abs: &Path, root: &Path, rel: &str) -> CmdResult<Vec<Node>> {
    let mut children = Vec::new();
    let entries = fs::read_dir(abs).map_err(|e| format!("read_dir {}: {e}", abs.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "node_modules" || name == "target" {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            continue; // never descend into a link out of the vault
        }
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if meta.is_dir() {
            let canonical = fs::canonicalize(&path)
                .map_err(|e| format!("canonicalize {}: {e}", path.display()))?;
            let canonical = PathBuf::from(strip_verbatim(&canonical.to_string_lossy()));
            if !canonical.starts_with(root) {
                continue;
            }
            children.push(Node::Folder {
                path: child_rel.clone(),
                name,
                children: read_dir_recursive(&canonical, root, &child_rel)?,
            });
        } else if meta.is_file() {
            let basename = path
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| name.clone());
            let extension = path
                .extension()
                .map(|s| s.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            let size = meta.len() as f64;
            let mtime = meta.modified().map(system_time_ms).unwrap_or(0.0);
            let ctime = meta.created().map(system_time_ms).unwrap_or(mtime);
            children.push(Node::File {
                path: child_rel,
                name,
                basename,
                extension,
                ctime,
                mtime,
                size,
            });
        }
    }
    Ok(children)
}

#[tauri::command(async)]
fn vault_read(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<String> {
    let abs = state.resolve(&path)?;
    fs::read_to_string(&abs).map_err(|e| format!("read {path}: {e}"))
}

// async — file IO must stay off the main thread (R6 lesson); images can be MBs.
#[tauri::command(async)]
fn vault_read_binary(
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<tauri::ipc::Response> {
    let abs = state.resolve(&path)?;
    let bytes = fs::read(&abs).map_err(|e| format!("read {path}: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Decode a base64 header (UTF-8 path) sent alongside a raw IPC body.
fn binary_path_header(request: &tauri::ipc::Request, name: &str) -> CmdResult<String> {
    use base64::Engine as _;
    let raw = request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("missing {name} header"))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(raw.as_bytes())
        .map_err(|e| format!("bad {name} header: {e}"))?;
    String::from_utf8(bytes).map_err(|e| format!("bad {name} UTF-8: {e}"))
}

/// Extract the raw byte body from a binary write command.
fn raw_body<'a>(request: &'a tauri::ipc::Request<'a>) -> CmdResult<&'a [u8]> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes),
        _ => Err("binary write requires a raw ArrayBuffer body".into()),
    }
}

// #39: no x-adkm-vault header — the root is backend state, never the renderer.
#[tauri::command(async)]
fn vault_write_binary(
    request: tauri::ipc::Request,
    state: tauri::State<'_, VaultState>,
) -> CmdResult<()> {
    use std::io::Write as _;
    let path = binary_path_header(&request, "x-adkm-path")?;
    let bytes = raw_body(&request)?;
    let abs = state.resolve(&path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir parents for {path}: {e}"))?;
    }
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&abs)
        .map_err(|e| format!("create {path}: {e}"))?;
    if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
        drop(f);
        let _ = fs::remove_file(&abs);
        return Err(format!("write {path}: {e}"));
    }
    Ok(())
}

/// Monotonic sequence for unique temp-file names (R122 review). Combined with the process
/// id it guarantees every writer gets a PRIVATE temp even for the same target path.
static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Atomically write `data` to `abs` (create-or-overwrite): write a PRIVATE sibling temp then
/// rename it over the target. R16: a mid-write crash never truncates the target — only the
/// throwaway temp can be lost. R122 review fix: the temp name is UNIQUE per writer
/// (`.{name}.{pid}.{seq}.geode-tmp`), so two concurrent writers to the SAME path never share a
/// temp — each renames its OWN complete file (last-writer-wins), never a torn half-A-half-B mix
/// (the shared-temp clobber that was R17's root cause, here on the overwrite path). The temp is
/// dot-prefixed so the watcher's noise filter (to_vault_relative drops dotfile segments) never
/// surfaces its create/rename events to the frontend.
fn atomic_write(abs: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut tmp_name = std::ffi::OsString::from(".");
    tmp_name.push(
        abs.file_name()
            .map(|n| n.to_os_string())
            .unwrap_or_default(),
    );
    tmp_name.push(format!(".{}.{}.geode-tmp", std::process::id(), seq));
    let tmp = abs.with_file_name(tmp_name);
    fs::write(&tmp, data)
        .and_then(|_| fs::rename(&tmp, abs))
        .inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })
}

#[tauri::command(async)]
fn vault_modify_binary(
    request: tauri::ipc::Request,
    state: tauri::State<'_, VaultState>,
) -> CmdResult<()> {
    let path = binary_path_header(&request, "x-adkm-path")?;
    let bytes = raw_body(&request)?;
    let abs = state.resolve(&path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir parents for {path}: {e}"))?;
    }
    atomic_write(&abs, bytes).map_err(|e| format!("write {path}: {e}"))
}

#[tauri::command(async)]
fn vault_write(
    state: tauri::State<'_, VaultState>,
    path: String,
    content: String,
) -> CmdResult<()> {
    let abs = state.resolve(&path)?;
    atomic_write(&abs, content.as_bytes()).map_err(|e| format!("write {path}: {e}"))
}

/// A3: baseline the renderer captured when it opened the document. A missing
/// field means "do not compare that dimension". `hash` is reserved for a future
/// sha256 check; this slice compares mtime (1s slack, matching the index's
/// coarse-timestamp tolerance), size, and optional normalized buffer content.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct ExpectedBaseline {
    mtime_ms: Option<f64>,
    size: Option<u64>,
    #[allow(dead_code)]
    hash: Option<String>,
    content: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct CurrentStat {
    mtime_ms: f64,
    size: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct WriteOutcome {
    /// `"ok"` — baseline matched, content written. `"conflict"` — the on-disk
    /// file diverged from the baseline; NOTHING was written.
    status: String,
    /// Current on-disk stat at check time (absent for a missing file).
    current: Option<CurrentStat>,
}

fn normalize_conflict_text(text: &str) -> String {
    text.strip_prefix('\u{feff}')
        .unwrap_or(text)
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

#[cfg(test)]
mod save_conflict_content_tests {
    use super::*;
    #[test]
    fn same_size_content_edit_is_rejected_even_with_matching_metadata() {
        let root = std::env::temp_dir().join(format!("adkm-save-content-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let path = root.join("note.md");
        fs::write(&path, "new!").unwrap();
        let meta = fs::metadata(&path).unwrap();
        let state = VaultState::default();
        state.set(root.clone()).unwrap();
        let outcome = vault_write_checked_inner(
            &state,
            "note.md".into(),
            "mine".into(),
            ExpectedBaseline {
                mtime_ms: Some(system_time_ms(meta.modified().unwrap())),
                size: Some(4),
                hash: None,
                content: Some("old!".into()),
            },
        )
        .unwrap();
        assert_eq!(outcome.status, "conflict");
        assert_eq!(fs::read_to_string(&path).unwrap(), "new!");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn same_length_edit_changes_baseline_content() {
        assert_ne!(
            normalize_conflict_text("old!"),
            normalize_conflict_text("new!")
        );
    }
    #[test]
    fn normalization_matches_editor_bom_and_line_endings() {
        assert_eq!(
            normalize_conflict_text("\u{feff}one\r\ntwo\r"),
            "one\ntwo\n"
        );
        assert_eq!(
            normalize_conflict_text("\u{feff}\u{feff}one"),
            "\u{feff}one"
        );
    }
}

/// A3: atomic write guarded by a baseline check. A mismatch returns a structured
/// `conflict` outcome (not an `Err`) so the frontend can keep its dirty buffer
/// and offer a resolution instead of treating this as a plain write failure.
/// Symlink paths are refused by `state.resolve`'s jail guard; an explicit
/// symlink_metadata check rejects any link that slips through.
#[tauri::command(async)]
fn vault_write_checked(
    state: tauri::State<'_, VaultState>,
    path: String,
    content: String,
    expected: ExpectedBaseline,
) -> CmdResult<WriteOutcome> {
    vault_write_checked_inner(&state, path, content, expected)
}

fn vault_write_checked_inner(
    state: &VaultState,
    path: String,
    content: String,
    expected: ExpectedBaseline,
) -> CmdResult<WriteOutcome> {
    let abs = state.resolve(&path)?;
    let meta = fs::symlink_metadata(&abs).ok();
    if let Some(ref m) = meta {
        if m.file_type().is_symlink() {
            return Err(format!("refused to write a symlink: {path}"));
        }
    }
    let current = meta.as_ref().map(|m| CurrentStat {
        mtime_ms: m.modified().map(system_time_ms).unwrap_or(0.0),
        size: m.len(),
    });
    let mismatch = match &current {
        // file vanished externally while we held a baseline → conflict, do not recreate.
        None => {
            expected.mtime_ms.is_some() || expected.size.is_some() || expected.content.is_some()
        }
        Some(cur) => match (&expected.mtime_ms, &expected.size) {
            (Some(em), Some(es)) => (cur.mtime_ms - em).abs() > 1000.0 || cur.size != *es,
            (Some(em), None) => (cur.mtime_ms - em).abs() > 1000.0,
            (None, Some(es)) => cur.size != *es,
            (None, None) => false,
        },
    };
    let content_changed = if let Some(ref baseline) = expected.content {
        match fs::read_to_string(&abs) {
            Ok(text) => normalize_conflict_text(&text) != *baseline,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(error) => return Err(format!("read baseline for {path}: {error}")),
        }
    } else {
        false
    };
    if mismatch || content_changed {
        return Ok(WriteOutcome {
            status: "conflict".into(),
            current,
        });
    }
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir parents for {path}: {e}"))?;
    }
    atomic_write(&abs, content.as_bytes()).map_err(|e| format!("write {path}: {e}"))?;
    // return the post-write stat so the renderer can seed its next baseline from
    // what actually landed on disk.
    let mut after: Option<CurrentStat> = None;
    if let Ok(m) = fs::symlink_metadata(&abs) {
        after = Some(CurrentStat {
            mtime_ms: m.modified().map(system_time_ms).unwrap_or(0.0),
            size: m.len(),
        });
    }
    Ok(WriteOutcome {
        status: "ok".into(),
        current: after,
    })
}

#[tauri::command(async)]
fn vault_stat(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<Option<CurrentStat>> {
    let abs = state.resolve(&path)?;
    match fs::symlink_metadata(&abs) {
        Ok(m) => Ok(Some(CurrentStat {
            mtime_ms: m.modified().map(system_time_ms).unwrap_or(0.0),
            size: m.len(),
        })),
        Err(_) => Ok(None),
    }
}

#[tauri::command(async)]
fn vault_create(
    state: tauri::State<'_, VaultState>,
    path: String,
    content: String,
) -> CmdResult<()> {
    use std::io::Write as _;
    let abs = state.resolve(&path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir parents for {path}: {e}"))?;
    }
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&abs)
        .map_err(|e| format!("create {path}: {e}"))?;
    if let Err(e) = f.write_all(content.as_bytes()).and_then(|_| f.sync_all()) {
        drop(f);
        let _ = fs::remove_file(&abs);
        return Err(format!("write {path}: {e}"));
    }
    Ok(())
}

#[tauri::command(async)]
fn vault_mkdir(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<()> {
    let abs = state.resolve(&path)?;
    fs::create_dir_all(&abs).map_err(|e| format!("mkdir {path}: {e}"))
}

#[tauri::command(async)]
fn vault_rename(
    state: tauri::State<'_, VaultState>,
    old_path: String,
    new_path: String,
) -> CmdResult<()> {
    let from = state.resolve(&old_path)?;
    let to = state.resolve(&new_path)?;
    let _guard = VAULT_MUTATION_LOCK
        .lock()
        .map_err(|_| "vault mutation lock poisoned".to_string())?;
    if to.exists() {
        return Err(format!("target already exists: {new_path}"));
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::rename(&from, &to).map_err(|e| format!("rename {old_path} -> {new_path}: {e}"))
}

fn vault_delete_inner(state: &VaultState, path: &str) -> CmdResult<()> {
    if !Path::new(path)
        .components()
        .any(|c| matches!(c, Component::Normal(_)))
    {
        return Err("cannot delete the vault root".into());
    }
    let abs = state.resolve(path)?;
    if abs.is_dir() {
        fs::remove_dir_all(&abs).map_err(|e| format!("delete folder {path}: {e}"))
    } else {
        fs::remove_file(&abs).map_err(|e| format!("delete {path}: {e}"))
    }
}

#[tauri::command(async)]
fn vault_delete(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<()> {
    vault_delete_inner(&state, &path)
}

#[tauri::command(async)]
fn vault_trash(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == "./" {
        return Err("cannot trash the vault root".into());
    }
    let abs = state.resolve(&path)?;
    let trash_dir = state.resolve(".trash")?;
    fs::create_dir_all(&trash_dir).map_err(|e| format!("mkdir .trash: {e}"))?;
    let base = abs
        .file_name()
        .ok_or_else(|| format!("no file name in '{path}'"))?
        .to_string_lossy()
        .to_string();
    let (name, dest) = trash_destination(&trash_dir, &base);
    fs::rename(&abs, &dest).map_err(|e| format!("trash {path}: {e}"))?;
    Ok(format!(".trash/{name}"))
}

/// Name for a trashed file: the original name, or `"stem N.ext"` for the first
/// free N. Kept separate from the rename so the numbering rule is testable.
fn trash_destination(trash_dir: &Path, base: &str) -> (String, PathBuf) {
    let (stem, ext) = match base.rfind('.') {
        Some(i) if i > 0 => (base[..i].to_string(), base[i..].to_string()),
        _ => (base.to_string(), String::new()),
    };
    let mut name = base.to_string();
    let mut n = 1;
    while trash_dir.join(&name).exists() {
        name = format!("{stem} {n}{ext}");
        n += 1;
    }
    let dest = trash_dir.join(&name);
    (name, dest)
}

#[tauri::command(async)]
fn vault_list_trash(state: tauri::State<'_, VaultState>) -> CmdResult<Vec<String>> {
    let trash_dir = state.resolve(".trash")?;
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(&trash_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            out.push(format!(".trash/{name}"));
        }
    }
    Ok(out)
}

/// Best-effort removal of orphaned atomic-write temp files
/// (".{name}.geode-tmp"). Skips the same noise directories as vault_list, but
/// deliberately looks INSIDE dot-prefixed file names (the temps are dotfiles
/// by design so the watcher ignores them). Depth-capped, never fatal.
fn sweep_geode_tmp(dir: &Path, depth: u32) {
    if depth > 32 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            sweep_geode_tmp(&path, depth + 1);
        } else if name.starts_with('.') && name.ends_with(".geode-tmp") {
            if let Err(e) = fs::remove_file(&path) {
                eprintln!("[geode] failed to sweep temp file {}: {e}", path.display());
            }
        }
    }
}

/// Convert an absolute event path into a vault-relative, forward-slash path.
/// Returns None for paths outside the vault, the vault root itself, or paths
/// containing noise segments (dotfiles, node_modules, target) — same filter
/// as `vault_list`.
fn to_vault_relative(root: &str, abs: &Path) -> Option<String> {
    let abs_str = abs.to_string_lossy();
    let abs_str = strip_verbatim(&abs_str);
    let rest = abs_str.strip_prefix(root)?;
    let rel = rest.trim_start_matches(['\\', '/']).replace('\\', "/");
    if rel.is_empty() {
        return None;
    }
    let noisy = rel
        .split('/')
        .any(|seg| seg.starts_with('.') || seg == "node_modules" || seg == "target");
    if noisy {
        return None;
    }
    Some(rel)
}

/// Start (or replace) a recursive watcher on the vault. File events are
/// debounced for ~400ms, then emitted as one `vault:fs-change` Tauri event
/// carrying the distinct vault-relative changed paths.
#[tauri::command(async)]
fn vault_watch(
    app: tauri::AppHandle,
    state: tauri::State<'_, WatcherState>,
    vault_state: tauri::State<'_, VaultState>,
) -> CmdResult<()> {
    let root_path = vault_state.root()?;
    let canonical = fs::canonicalize(&root_path)
        .map_err(|e| format!("canonicalize {}: {e}", root_path.display()))?;
    let root = strip_verbatim(&canonical.to_string_lossy()).to_string();

    // R16: best-effort sweep of atomic-write temp residue (".{name}.geode-tmp"
    // left by a crash between write and rename). Once per vault open — the
    // naming pattern is app-exclusive, so deletion is safe; errors are logged
    // and never fatal. Runs before the watcher is installed.
    sweep_geode_tmp(&canonical, 0);

    let (tx, rx) = mpsc::channel::<Vec<PathBuf>>();
    let mut watcher =
        notify::recommended_watcher(move |res: Result<notify::Event, notify::Error>| {
            if let Ok(event) = res {
                if !event.paths.is_empty() {
                    let _ = tx.send(event.paths);
                }
            }
        })
        .map_err(|e| format!("create watcher: {e}"))?;
    watcher
        .watch(&canonical, RecursiveMode::Recursive)
        .map_err(|e| format!("watch {}: {e}", root_path.display()))?;

    let emit_app = app.clone();
    std::thread::spawn(move || {
        // Block until the first event of a burst (exit when the watcher
        // is dropped and the channel disconnects).
        while let Ok(mut raw) = rx.recv() {
            // Debounce: keep collecting for ~400ms after the first event.
            let deadline = Instant::now() + Duration::from_millis(400);
            let mut disconnected = false;
            loop {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                match rx.recv_timeout(deadline - now) {
                    Ok(mut paths) => raw.append(&mut paths),
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }
            if disconnected {
                break; // watcher replaced/dropped — stale thread stays silent
            }
            let mut rels: Vec<String> = raw
                .iter()
                .filter_map(|p| to_vault_relative(&root, p))
                .collect();
            rels.sort();
            rels.dedup();
            if !rels.is_empty() {
                let _ = emit_app.emit("vault:fs-change", rels);
            }
        }
    });

    // Replace any previous watcher; dropping it stops its thread (see above).
    *state.0.lock().map_err(|e| e.to_string())? = Some(watcher);
    Ok(())
}

/// List `<vault>/.geode/plugins/*.js` as {name, content}, sorted by name.
/// A missing plugins directory is not an error — returns an empty list.
#[tauri::command(async)]
fn vault_plugin_files(state: tauri::State<'_, VaultState>) -> CmdResult<Vec<PluginFile>> {
    let dir = state.resolve(".geode/plugins")?;
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    let entries = fs::read_dir(&dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        // A linked plugin script would execute outside the trust boundary.
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        if path.extension().is_none_or(|ext| ext != "js") {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let content = fs::read_to_string(&path).map_err(|e| format!("read plugin {name}: {e}"))?;
        files.push(PluginFile { name, content });
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(files)
}

/// #40: explicit native confirmation before ANY `.geode/plugins/*.js` from a
/// vault is evaluated. The renderer decides which files are untrusted, but a
/// script in the renderer cannot answer the dialog on the user's behalf.
#[tauri::command(async)]
fn plugin_trust_prompt(app: tauri::AppHandle, names: Vec<String>) -> bool {
    if names.is_empty() {
        return true;
    }
    let list = names
        .iter()
        .take(20)
        .map(|n| format!("• {n}"))
        .collect::<Vec<_>>()
        .join("\n");
    native_confirm(
        &app,
        "Untrusted vault plugins",
        &format!(
            "This vault contains executable JavaScript plugins:\n{list}\n\nOpening a vault does not run them. Allow ADKM to run these scripts? You can disable them later in Settings → Plugins."
        ),
    )
}

/// Read an optional UTF-8 file. Ok(None) when missing, Err(reason) on a real
/// read failure (permissions, invalid UTF-8, ...).
fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("read {}: {e}", path.display())),
    }
}

/// List installed Obsidian community plugins under `<vault>/.obsidian/plugins/*/`.
/// A directory is included only when BOTH manifest.json and main.js exist and
/// read as UTF-8; unreadable/incomplete dirs are skipped (logged), never fatal.
/// A missing plugins directory is not an error — returns an empty list.
#[tauri::command(async)]
fn vault_obsidian_plugins(
    state: tauri::State<'_, VaultState>,
) -> CmdResult<Vec<ObsidianPluginSource>> {
    let plugins_dir = state.resolve(".obsidian/plugins")?;
    if !plugins_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut sources = Vec::new();
    let entries = fs::read_dir(&plugins_dir)
        .map_err(|e| format!("read_dir {}: {e}", plugins_dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        let dir = entry.file_name().to_string_lossy().into_owned();
        let manifest_json = match fs::read_to_string(path.join("manifest.json")) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[obsidian-plugins] skipping {dir}: manifest.json: {e}");
                continue;
            }
        };
        let main_js = match fs::read_to_string(path.join("main.js")) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[obsidian-plugins] skipping {dir}: main.js: {e}");
                continue;
            }
        };
        // optional companions — a read error here also just degrades to None
        let styles_css = read_optional(&path.join("styles.css")).unwrap_or_else(|e| {
            eprintln!("[obsidian-plugins] {dir}: {e}");
            None
        });
        let data_json = read_optional(&path.join("data.json")).unwrap_or_else(|e| {
            eprintln!("[obsidian-plugins] {dir}: {e}");
            None
        });
        sources.push(ObsidianPluginSource {
            dir,
            manifest_json,
            main_js,
            styles_css,
            data_json,
        });
    }
    sources.sort_by(|a, b| a.dir.cmp(&b.dir));
    Ok(sources)
}

/// Max bytes accepted from an `http_request` response body (anti-abuse cap).
const HTTP_BODY_LIMIT: u64 = 10 * 1024 * 1024;

/// HTTP request from the frontend transport (src/core/net.ts, serde camelCase).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HttpRequest {
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body_base64: Option<String>,
}

/// HTTP response back to the frontend (serde camelCase).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpResponse {
    status: u16,
    headers: HashMap<String, String>,
    body_base64: String,
}

/// #42: pin DNS at connection time. ureq resolves again for every redirect /
/// retry, so checking only the initial URL would still allow DNS rebinding.
#[derive(Debug)]
struct GuardedResolver {
    policy: UrlPolicy,
}

impl ureq::unversioned::resolver::Resolver for GuardedResolver {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        use ureq::unversioned::resolver::DefaultResolver;
        let addrs = DefaultResolver::default().resolve(uri, config, timeout)?;
        if self.policy == UrlPolicy::Public {
            for addr in addrs.iter() {
                if !security::is_public_ip(addr.ip()) {
                    return Err(ureq::Error::HostNotFound);
                }
            }
        }
        Ok(addrs)
    }
}

fn guarded_agent(policy: UrlPolicy, timeout_secs: u64) -> ureq::Agent {
    use ureq::unversioned::transport::{Connector, RustlsConnector, TcpConnector};
    let connector = ().chain(TcpConnector::default()).chain(RustlsConnector::default());
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .http_status_as_error(false)
        // Redirects are followed manually, validating EVERY hop (#42).
        .max_redirects(0)
        .build();
    ureq::Agent::with_parts(config, connector, GuardedResolver { policy })
}

/// Native yes/no confirmation. Renderer script can request it, but cannot
/// answer it — used to gate secret reads and private LLM endpoints (#39/#42).
fn native_confirm(app: &tauri::AppHandle, title: &str, message: &str) -> bool {
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNo)
        .blocking_show()
}

const MAX_HTTP_REDIRECTS: usize = 4;

/// Send a request with the URL policy enforced on the initial URL and on every
/// redirect hop. Redirects are manual so a 302 to 127.0.0.1 is rejected.
fn send_guarded(
    url: &str,
    method: &str,
    headers: Option<&HashMap<String, String>>,
    body: Option<&[u8]>,
    policy: UrlPolicy,
) -> CmdResult<ureq::http::Response<ureq::Body>> {
    let agent = guarded_agent(policy, 30);
    let mut current = url::Url::parse(url).map_err(|e| format!("invalid URL: {e}"))?;
    validate_url(current.as_str(), policy)?;
    for _hop in 0..=MAX_HTTP_REDIRECTS {
        let mut request_headers = ureq::http::HeaderMap::new();
        if let Some(headers) = headers {
            for (name, value) in headers {
                let name = ureq::http::HeaderName::try_from(name.as_str())
                    .map_err(|e| format!("invalid header name: {e}"))?;
                let value = ureq::http::HeaderValue::try_from(value.as_str())
                    .map_err(|e| format!("invalid header value: {e}"))?;
                request_headers.insert(name, value);
            }
        }
        let response = match body {
            Some(bytes) => {
                let mut request = ureq::http::Request::builder()
                    .method(method)
                    .uri(current.as_str())
                    .body(bytes)
                    .map_err(|e| format!("invalid request: {e}"))?;
                *request.headers_mut() = request_headers;
                request.with_agent(&agent).run()
            }
            None => {
                let mut request = ureq::http::Request::builder()
                    .method(method)
                    .uri(current.as_str())
                    .body(())
                    .map_err(|e| format!("invalid request: {e}"))?;
                *request.headers_mut() = request_headers;
                request.with_agent(&agent).run()
            }
        }
        .map_err(|e| format!("transport: {e}"))?;

        let code = response.status().as_u16();
        if matches!(code, 301 | 302 | 303 | 307 | 308) {
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "redirect without Location header".to_string())?
                .to_owned();
            current = next_redirect(&current, &location, policy)?;
            continue;
        }
        return Ok(response);
    }
    Err(format!("too many redirects (max {MAX_HTTP_REDIRECTS})"))
}

/// Follow one redirect: resolve `location` against the current URL and
/// re-validate the result, so a 302 into loopback or plain http is rejected
/// before it is ever fetched.
fn next_redirect(current: &url::Url, location: &str, policy: UrlPolicy) -> CmdResult<url::Url> {
    let next = current
        .join(location)
        .map_err(|e| format!("invalid redirect target: {e}"))?;
    validate_url(next.as_str(), policy)?;
    Ok(next)
}

/// CORS-free HTTP for the frontend, backing the compat layer's `requestUrl`.
/// GET by default, 30s timeout. Generic requests are https + public hosts
/// only; every redirect hop is revalidated (#42). HTTP error statuses (4xx/5xx)
/// are returned as normal responses, not command errors.
#[tauri::command(async)]
fn http_request(req: HttpRequest) -> CmdResult<HttpResponse> {
    let body = match &req.body_base64 {
        Some(b64) => Some(
            base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("http_request: invalid base64 body: {e}"))?,
        ),
        None => None,
    };
    let method = req.method.as_deref().unwrap_or("GET").to_uppercase();
    // ureq validates headers (no CR/LF) but writes the method into the request
    // line unchecked — reject anything that could smuggle CRLF
    if method.is_empty() || !method.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(format!(
            "http_request: invalid HTTP method '{}'",
            method.escape_default()
        ));
    }
    let response = send_guarded(
        &req.url,
        &method,
        req.headers.as_ref(),
        body.as_deref(),
        UrlPolicy::Public,
    )
    .map_err(|e| format!("http_request: {e}"))?;

    // 4xx/5xx are a real response the caller decides what to do with.
    let status = response.status().as_u16();
    let mut headers = HashMap::new();
    let response_headers = response.headers();
    for name in response_headers.keys() {
        // duplicate response headers (e.g. Set-Cookie) join with ", "
        let joined = response_headers
            .get_all(name)
            .iter()
            .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned())
            .collect::<Vec<_>>()
            .join(", ");
        headers.insert(name.as_str().to_owned(), joined);
    }

    let mut bytes: Vec<u8> = Vec::new();
    response
        .into_body()
        .into_reader()
        .take(HTTP_BODY_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("http_request: read body: {e}"))?;
    if bytes.len() as u64 > HTTP_BODY_LIMIT {
        return Err(format!(
            "http_request: response body exceeds the {HTTP_BODY_LIMIT}-byte limit"
        ));
    }

    Ok(HttpResponse {
        status,
        headers,
        body_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

/// Write exported note content (UTF-8) to an ABSOLUTE path returned by the
/// native save dialog. No safe_join on purpose — exporting outside the vault
/// is the point; the path always comes from a user-driven dialog, which also
/// guarantees the parent directory exists. Relative paths are rejected.
/// `(async)`: file IO runs off the main thread (R6 lesson).
#[tauri::command(async)]
fn export_write(app: tauri::AppHandle, path: String, content: String) -> CmdResult<()> {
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
    write_export_file(abs, content.as_bytes()).map_err(|e| format!("export_write {path}: {e}"))
}

/// Sibling temp file + rename for user-chosen export targets. Kept separate so
/// the "never truncate the destination" rule has one implementation and a test.
fn write_export_file(abs: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut tmp_name = abs
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    tmp_name.push(".geode-export.tmp");
    let tmp = abs.with_file_name(tmp_name);
    fs::write(&tmp, bytes)
        .and_then(|_| fs::rename(&tmp, abs))
        .inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })
}

/// T-057: name contract for off-disk backup archives. Pruning/deleting outside
/// the vault is only ever allowed on files this app itself named, so a bug can
/// never eat a user's unrelated file in the backup folder.
const BACKUP_PREFIX: &str = "adkm-backup-";
const BACKUP_SUFFIX: &str = ".zip";

fn is_backup_name(name: &str) -> bool {
    name.starts_with(BACKUP_PREFIX) && name.ends_with(BACKUP_SUFFIX)
}

/// Write base64-encoded bytes to an ABSOLUTE path (T-057 off-disk backup).
/// Same guarantees as `export_write`: relative paths rejected, sibling temp
/// file + rename so a half-written archive can never replace a good one.
#[tauri::command(async)]
fn export_write_binary(app: tauri::AppHandle, path: String, data: String) -> CmdResult<()> {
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
    write_export_file(abs, &bytes).map_err(|e| format!("export_write_binary {path}: {e}"))
}

/// Chunked backup sessions are owned by the backend, not a shared path.
fn binary_exports() -> &'static Mutex<binary_export::Exports> {
    static EXPORTS: std::sync::OnceLock<Mutex<binary_export::Exports>> = std::sync::OnceLock::new();
    EXPORTS.get_or_init(|| Mutex::new(binary_export::Exports::default()))
}

#[tauri::command(async)]
fn export_begin_binary(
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
fn export_append_binary(session: String, data: String) -> CmdResult<()> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;
    binary_exports()
        .lock()
        .map_err(|e| e.to_string())?
        .append(&session, &bytes)
}

#[tauri::command(async)]
fn export_finish_binary(session: String) -> CmdResult<()> {
    binary_exports()
        .lock()
        .map_err(|e| e.to_string())?
        .finish(&session)
}

#[tauri::command(async)]
fn export_abort_binary(session: String) -> CmdResult<()> {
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
fn export_list_backups(dir: String) -> CmdResult<Vec<String>> {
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
fn export_delete_backup(app: tauri::AppHandle, path: String) -> CmdResult<()> {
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

/// Read a config file under `<vault>/.obsidian/`. Ok(None) when missing.
#[tauri::command(async)]
fn vault_read_config(
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<Option<String>> {
    let abs = state.resolve_config(&path)?;
    read_optional(&abs)
}

/// List entries directly under `<vault>/.obsidian/<path>` (non-recursive).
/// A missing directory is not an error — returns an empty list.
#[tauri::command(async)]
fn vault_list_config_dir(
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<Vec<ConfigDirEntry>> {
    let abs = state.resolve_config(&path)?;
    if !abs.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let entries = fs::read_dir(&abs).map_err(|e| format!("read_dir {}: {e}", abs.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_dir = entry.metadata().map(|m| m.is_dir()).unwrap_or(false);
        out.push(ConfigDirEntry { name, is_dir });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// Write a config file under `<vault>/.obsidian/`, creating parent directories.
#[tauri::command(async)]
fn vault_write_config(
    state: tauri::State<'_, VaultState>,
    path: String,
    content: String,
) -> CmdResult<()> {
    let abs = state.resolve_config(&path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir parents for {path}: {e}"))?;
    }
    fs::write(&abs, content).map_err(|e| format!("write config {path}: {e}"))
}

/// R218: reveal a vault file in the OS file manager (Finder/Explorer). The
/// webview passes only a vault-RELATIVE path; the backend-owned root and
/// canonical check confine it (same gate as every vault_* IO command).
#[tauri::command(async)]
fn reveal_in_system(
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
fn open_in_default_app(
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

/* ---------------- ADKM AI: OS credential store + SSE streaming ---------------- */

/// Keychain namespace for every ADKM secret (Windows Credential Manager target
/// prefix / macOS Keychain service). Stable — changing it orphans stored keys.
const SECRET_SERVICE: &str = "adkm";

/// #39: renderer script cannot be distinguished from "app code" in one
/// webview, so `secret_get` is gated behind a native confirmation that only a
/// human can answer. No silent enumeration of the credential store.
static SECRETS_UNLOCKED: AtomicBool = AtomicBool::new(false);

#[tauri::command(async)]
fn secret_is_unlocked() -> bool {
    SECRETS_UNLOCKED.load(Ordering::Relaxed)
}

#[tauri::command(async)]
fn secret_unlock(app: tauri::AppHandle) -> bool {
    let ok = native_confirm(
        &app,
        "Access stored API keys",
        "ADKM is asking to read API keys from the OS credential store. Only allow this if you triggered an AI action yourself.",
    );
    if ok {
        SECRETS_UNLOCKED.store(true, Ordering::Relaxed);
    }
    ok
}

/// Test-only shortcut: the real gate always requires a native dialog answer.
#[cfg(test)]
fn unlock_secrets_for_test() {
    SECRETS_UNLOCKED.store(true, Ordering::Relaxed);
}

/// Store (or overwrite) a secret in the OS credential store. Values never touch
/// the vault or localStorage: they live in Credential Manager / Keychain.
#[tauri::command(async)]
fn secret_set(name: String, value: String) -> CmdResult<()> {
    if name.trim().is_empty() {
        return Err("secret_set: name must not be empty".into());
    }
    keyring::Entry::new(SECRET_SERVICE, &name)
        .map_err(|e| format!("secret_set: {e}"))?
        .set_password(&value)
        .map_err(|e| format!("secret_set: {e}"))
}

/// Read a secret. A missing entry is `Ok(None)` — not an error, so the caller
/// can distinguish "no key configured" from a real credential-store failure.
#[tauri::command(async)]
fn secret_get(name: String) -> CmdResult<Option<String>> {
    if !SECRETS_UNLOCKED.load(Ordering::Relaxed) {
        return Err("secret_get: access is locked; confirm in the native dialog first".into());
    }
    let entry =
        keyring::Entry::new(SECRET_SERVICE, &name).map_err(|e| format!("secret_get: {e}"))?;
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("secret_get: {e}")),
    }
}

/// Delete a secret. Missing entries are a no-op (idempotent).
#[tauri::command(async)]
fn secret_delete(name: String) -> CmdResult<()> {
    let entry =
        keyring::Entry::new(SECRET_SERVICE, &name).map_err(|e| format!("secret_delete: {e}"))?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("secret_delete: {e}")),
    }
}

/// Frontend `llm_stream` payload (serde camelCase).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LlmStreamRequest {
    request_id: String,
    url: String,
    headers: HashMap<String, String>,
    body_text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LlmChunkPayload {
    request_id: String,
    /// Raw `data:` payload from the SSE frame (JSON for OpenAI-compatible APIs).
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LlmDonePayload {
    request_id: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LlmErrorPayload {
    request_id: String,
    message: String,
}

/// Cap on a single streamed response body (anti-abuse, mirrors HTTP_BODY_LIMIT).
const LLM_STREAM_LIMIT: usize = 4 * 1024 * 1024;

/// Start an SSE request and return immediately. Deltas are pushed as
/// `llm:chunk` events; termination is exactly one `llm:done` or `llm:error`,
/// all keyed by `requestId` so concurrent panels cannot cross-talk.
#[tauri::command(async)]
fn llm_stream(
    app: tauri::AppHandle,
    state: tauri::State<'_, LlmCancels>,
    req: LlmStreamRequest,
) -> CmdResult<()> {
    let (scheme, host) =
        validate_url(&req.url, UrlPolicy::LlmApproved).map_err(|e| format!("llm_stream: {e}"))?;
    if scheme != "http" && scheme != "https" {
        return Err(format!("llm_stream: unsupported scheme '{scheme}'"));
    }
    // A private/local LLM endpoint is fine only after the user approves this
    // exact host in a native dialog (#42). The approval is persisted in app
    // data, never in localStorage where renderer script could forge it.
    let mut saved = load_security_state(&app)?;
    let blocked = security::host_has_blocked_address(&host)?;
    // A public host is still pinned to public DNS answers at connect time:
    // without this, a rebinding to 127.0.0.1 would bypass the approval gate.
    let policy = if blocked {
        if !saved.llm_hosts.contains(&host) {
            let message = format!(
                "ADKM wants to send an AI request to {scheme}://{host}, which is on localhost or a private network. Allow this endpoint?"
            );
            if !native_confirm(&app, "Approve LLM endpoint", &message) {
                return Err(format!("llm_stream: endpoint '{host}' was not approved"));
            }
            saved.llm_hosts.push(host.clone());
            save_security_state(&app, &saved)?;
        }
        UrlPolicy::LlmApproved
    } else {
        UrlPolicy::Public
    };
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut map = state
            .0
            .lock()
            .map_err(|_| "llm_stream: cancel registry poisoned".to_string())?;
        map.insert(req.request_id.clone(), flag.clone());
    }
    std::thread::spawn(move || {
        let outcome = run_llm_stream(&app, &req, &flag, policy);
        let id = req.request_id.clone();
        match outcome {
            Ok(()) => {
                let _ = app.emit(
                    "llm:done",
                    LlmDonePayload {
                        request_id: id.clone(),
                    },
                );
            }
            Err(message) => {
                let _ = app.emit(
                    "llm:error",
                    LlmErrorPayload {
                        request_id: id.clone(),
                        message,
                    },
                );
            }
        }
        if let Some(state) = app.try_state::<LlmCancels>() {
            if let Ok(mut map) = state.0.lock() {
                map.remove(&id);
            }
        }
    });
    Ok(())
}

fn run_llm_stream(
    app: &tauri::AppHandle,
    req: &LlmStreamRequest,
    flag: &AtomicBool,
    policy: UrlPolicy,
) -> CmdResult<()> {
    // Guarded resolver re-checks DNS on every connection; no automatic
    // redirects (an SSE stream must not be redirected into private networks).
    let agent = guarded_agent(policy, 180);
    let mut request = ureq::http::Request::builder()
        .method("POST")
        .uri(req.url.as_str())
        .body(req.body_text.as_str())
        .map_err(|e| format!("llm: invalid request: {e}"))?;
    for (key, value) in &req.headers {
        let name = ureq::http::HeaderName::try_from(key.as_str())
            .map_err(|e| format!("llm: invalid header name: {e}"))?;
        let value = ureq::http::HeaderValue::try_from(value.as_str())
            .map_err(|e| format!("llm: invalid header value: {e}"))?;
        request.headers_mut().insert(name, value);
    }
    let mut response = request
        .with_agent(&agent)
        .run()
        .map_err(|e| format!("transport: {e}"))?;
    let code = response.status().as_u16();
    if (400..600).contains(&code) {
        // Surface the provider's JSON error text: "401 invalid api key" is
        // what the user needs to see, not a bare status code.
        let body = response.body_mut().read_to_string().unwrap_or_default();
        let body: String = body.chars().take(800).collect();
        return Err(format!("HTTP {code}: {body}"));
    }
    let mut reader = BufReader::new(response.into_body().into_reader());
    let mut line = String::new();
    let mut total = 0usize;
    loop {
        if flag.load(Ordering::Relaxed) {
            return Ok(());
        }
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|e| format!("read: {e}"))?;
        if read == 0 {
            return Ok(());
        }
        total += read;
        if total > LLM_STREAM_LIMIT {
            return Err("response exceeded 4 MB".into());
        }
        // Only `data:` frames carry deltas; `event:` / `id:` / `retry:` /
        // comment lines are ignored. Parsing JSON stays on the TS side so the
        // Rust layer remains provider-agnostic.
        let Some(data) = sse_data_payload(&line) else {
            continue;
        };
        if data == "[DONE]" {
            return Ok(());
        }
        app.emit(
            "llm:chunk",
            LlmChunkPayload {
                request_id: req.request_id.clone(),
                data: data.to_string(),
            },
        )
        .map_err(|e| format!("emit: {e}"))?;
    }
}

/// Payload of one SSE `data:` line, or None for other frames / empty payloads.
/// Split out so the frame contract is unit-testable without a network.
fn sse_data_payload(line: &str) -> Option<&str> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    let data = trimmed.strip_prefix("data:")?;
    let data = data.trim_start();
    if data.is_empty() {
        return None;
    }
    Some(data)
}

/// Ask an in-flight stream to stop. Unknown ids are ignored (the stream may
/// have finished between the click and the IPC arrival).
#[tauri::command]
fn llm_cancel(state: tauri::State<'_, LlmCancels>, request_id: String) {
    if let Ok(map) = state.0.lock() {
        if let Some(flag) = map.get(&request_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .manage(WatcherState(Mutex::new(None)))
        .manage(VaultState::default())
        .manage(LlmCancels::default())
        .manage(features::index::IndexState::default())
        .invoke_handler(tauri::generate_handler![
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
            vault_watch,
            vault_plugin_files,
            plugin_trust_prompt,
            vault_obsidian_plugins,
            vault_read_config,
            vault_write_config,
            vault_list_config_dir,
            reveal_in_system,
            open_in_default_app,
            http_request,
            export_write,
            export_write_binary,
            export_begin_binary,
            export_append_binary,
            export_finish_binary,
            export_abort_binary,
            export_list_backups,
            export_delete_backup,
            git_backup::git_backup_probe,
            git_backup::git_backup_prepare,
            git_backup::git_backup_exec,
            git_backup::git_backup_scan_large,
            secret_set,
            secret_get,
            secret_is_unlocked,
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
                let win = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(600));
                    let _ = win.destroy();
                    std::thread::sleep(Duration::from_millis(150));
                    win.app_handle().exit(0);
                });
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running ADKM");
}

#[cfg(test)]
mod watcher_tests {
    use super::to_vault_relative;
    use std::path::PathBuf;

    #[test]
    fn maps_inside_vault_to_forward_slash_relative() {
        let root = "C:/vault";
        let abs = PathBuf::from("C:/vault/notes/a.md");
        assert_eq!(
            to_vault_relative(root, &abs),
            Some("notes/a.md".to_string())
        );
    }

    #[test]
    fn windows_backslashes_become_forward_slash() {
        let root = "C:\\vault";
        let abs = PathBuf::from("C:\\vault\\notes\\a.md");
        assert_eq!(
            to_vault_relative(root, &abs),
            Some("notes/a.md".to_string())
        );
    }

    #[test]
    fn atomic_write_temp_dotfile_is_filtered() {
        // §9.2: the editor's temp-then-rename writes a dot-prefixed `.{name}.{pid}.{seq}.geode-tmp`;
        // its create/rename events must never surface to the frontend.
        let root = "C:/vault";
        let abs = PathBuf::from("C:/vault/notes/.a.md.123.7.geode-tmp");
        assert_eq!(to_vault_relative(root, &abs), None);
    }

    #[test]
    fn noise_segments_are_filtered() {
        let root = "C:/vault";
        assert_eq!(
            to_vault_relative(root, &PathBuf::from("C:/vault/node_modules/x.js")),
            None
        );
        assert_eq!(
            to_vault_relative(root, &PathBuf::from("C:/vault/target/debug/y.exe")),
            None
        );
        assert_eq!(
            to_vault_relative(root, &PathBuf::from("C:/vault/.obsidian/plugins/z/main.js")),
            None
        );
    }

    #[test]
    fn outside_vault_and_root_are_filtered() {
        let root = "C:/vault";
        assert_eq!(
            to_vault_relative(root, &PathBuf::from("C:/other/a.md")),
            None
        );
        assert_eq!(to_vault_relative(root, &PathBuf::from("C:/vault")), None);
    }
}

#[cfg(test)]
mod ai_tests {
    use super::{secret_delete, secret_get, secret_set, sse_data_payload, unlock_secrets_for_test};

    #[test]
    fn sse_frames() {
        assert_eq!(sse_data_payload("data: {\"x\":1}\n"), Some("{\"x\":1}"));
        assert_eq!(sse_data_payload("data:{\"x\":1}\r\n"), Some("{\"x\":1}"));
        assert_eq!(sse_data_payload("data:[DONE]"), Some("[DONE]"));
        assert_eq!(sse_data_payload("event: message"), None);
        assert_eq!(sse_data_payload(": keep-alive"), None);
        assert_eq!(sse_data_payload("data:   "), None);
    }

    /// Writes to the real OS credential store, then removes what it created.
    /// Ignored by default (a headless CI runner may have no store); run with:
    ///   cargo test -- --ignored
    #[test]
    #[ignore = "writes to the OS credential store"]
    fn credential_store_roundtrip() {
        unlock_secrets_for_test();
        // Second name mirrors the real `defaultSecretName()` shape (`llm:<id>`),
        // which contains a colon — prove the store accepts it.
        for name in [
            "adkm-selftest-roundtrip".to_string(),
            "llm:selftest".to_string(),
        ] {
            secret_set(name.clone(), "value-1".to_string()).expect("set");
            assert_eq!(
                secret_get(name.clone()).expect("get"),
                Some("value-1".to_string())
            );
            secret_set(name.clone(), "value-2".to_string()).expect("overwrite");
            assert_eq!(
                secret_get(name.clone()).expect("get overwritten"),
                Some("value-2".to_string())
            );
            secret_delete(name.clone()).expect("delete");
            assert_eq!(secret_get(name.clone()).expect("get after delete"), None);
            secret_delete(name).expect("delete is idempotent");
        }
    }
}

#[cfg(test)]
mod vault_delete_regression_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!(
                "adkm-delete-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&p).expect("fresh fixture only");
            fs::write(p.join("keep.txt"), b"synthetic note").unwrap();
            Self(p)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            if self.0.exists() {
                fs::remove_dir_all(&self.0).unwrap();
            }
        }
    }
    #[test]
    fn root_aliases_are_rejected_without_removing_notes() {
        let mut aliases = vec!["", ".", "./", "././"];
        // Backslashes are separators on Windows, but valid name characters on Unix.
        if cfg!(windows) {
            aliases.extend([".\\", ".\\.\\"]);
        }
        for rel in aliases {
            let f = Fixture::new();
            let result = vault_delete_inner(&state(&f), rel);
            assert_eq!(
                result,
                Err("cannot delete the vault root".into()),
                "alias: {rel:?}"
            );
            assert_eq!(fs::read(f.0.join("keep.txt")).unwrap(), b"synthetic note");
        }
    }
    #[test]
    fn child_file_and_directory_deletion_still_work() {
        let f = Fixture::new();
        fs::create_dir(f.0.join("child")).unwrap();
        fs::write(f.0.join("child/note.txt"), b"dummy").unwrap();
        fs::write(f.0.join("remove.txt"), b"dummy").unwrap();
        vault_delete_inner(&state(&f), "./child").unwrap();
        vault_delete_inner(&state(&f), "remove.txt").unwrap();
        assert!(!f.0.join("child").exists());
        assert!(!f.0.join("remove.txt").exists());
        assert!(f.0.join("keep.txt").exists());
    }
    fn state(f: &Fixture) -> VaultState {
        let state = VaultState::default();
        state.set(f.0.clone()).unwrap();
        state
    }

    #[test]
    fn root_is_backend_owned_and_forged_root_is_ignored() {
        let f = Fixture::new();
        let state = state(&f);
        // The renderer no longer has a `vault` parameter to forge: an absolute
        // path passed where a vault-relative path is expected is rejected (#39).
        assert!(state.resolve("C:////Windows////win.ini").is_err());
        assert!(state.resolve("C:////").is_err());
        assert!(state.resolve("notes/ok.md").is_ok());
        assert_eq!(state.root().unwrap(), f.0);
    }

    #[test]
    fn traversal_and_absolute_paths_remain_rejected() {
        let f = Fixture::new();
        for rel in [
            "../keep.txt".to_owned(),
            f.0.join("keep.txt").to_string_lossy().into_owned(),
        ] {
            assert!(vault_delete_inner(&state(&f), &rel).is_err());
            assert!(f.0.join("keep.txt").exists());
        }
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    /// Fresh scratch directory, removed on drop. Every test gets its own so the
    /// suite stays parallel-safe.
    pub struct Scratch(pub PathBuf);

    impl Scratch {
        pub fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "adkm-{tag}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&path).expect("scratch dir");
            Self(path)
        }

        pub fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

/// `atomic_write` and the export writer: the two places the app promises "the
/// destination is either the old bytes or the new bytes, never a mix".
#[cfg(test)]
mod store_tests {
    use super::*;
    use crate::test_support::Scratch;

    #[test]
    fn atomic_write_replaces_completely_and_leaves_no_temp() {
        let s = Scratch::new("atomic");
        let target = s.path("note.md");
        fs::write(&target, b"old-and-long").unwrap();
        atomic_write(&target, b"new").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_eq!(fs::read_dir(&s.0).unwrap().count(), 1, "a temp file leaked");
    }

    #[test]
    fn atomic_write_concurrent_same_target_never_mixes() {
        let s = Scratch::new("atomic-race");
        let target = s.path("note.md");
        let a = vec![b'A'; 64 * 1024];
        let b = vec![b'B'; 64 * 1024];
        let handles: Vec<_> = [a.clone(), b.clone()]
            .into_iter()
            .map(|data| {
                let target = target.clone();
                std::thread::spawn(move || atomic_write(&target, &data).unwrap())
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        let got = fs::read(&target).unwrap();
        assert_eq!(got.len(), a.len());
        assert!(
            got == a || got == b,
            "last writer must win as a whole file, not a byte-level mix"
        );
        assert_eq!(fs::read_dir(&s.0).unwrap().count(), 1, "a temp file leaked");
    }

    #[test]
    fn write_export_file_overwrites_and_cleans_up() {
        let s = Scratch::new("export");
        let target = s.path("out.zip");
        fs::write(&target, b"old").unwrap();
        write_export_file(&target, b"new-bytes").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new-bytes");
        let leftovers: Vec<String> = fs::read_dir(&s.0)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp left behind: {leftovers:?}");
    }

    #[test]
    fn write_export_file_keeps_destination_when_the_write_fails() {
        let s = Scratch::new("export-fail");
        let target = s.path("out.bin");
        fs::write(&target, b"keep").unwrap();
        // Occupy the temp name with a directory so writing it must fail.
        fs::create_dir(s.path("out.bin.geode-export.tmp")).unwrap();
        assert!(write_export_file(&target, b"new").is_err());
        assert_eq!(
            fs::read(&target).unwrap(),
            b"keep",
            "a failed export must not truncate the existing file"
        );
    }
}

/// Temp-file residue sweeping on vault open.
#[cfg(test)]
mod sweep_tests {
    use super::*;
    use crate::test_support::Scratch;

    #[test]
    fn sweep_removes_own_temps_and_keeps_everything_else() {
        let s = Scratch::new("sweep");
        fs::create_dir_all(s.path("notes")).unwrap();
        fs::create_dir_all(s.path(".git")).unwrap();
        fs::create_dir_all(s.path("node_modules/pkg")).unwrap();
        fs::write(s.path(".a.md.123.0.geode-tmp"), b"x").unwrap();
        fs::write(s.path("notes/.b.md.1.9.geode-tmp"), b"x").unwrap();
        fs::write(s.path("notes/keep.md"), b"keep").unwrap();
        fs::write(s.path(".git/.c.md.1.1.geode-tmp"), b"keep me").unwrap();
        fs::write(s.path("node_modules/pkg/.d.md.1.1.geode-tmp"), b"keep me").unwrap();

        sweep_geode_tmp(&s.0, 0);

        assert!(!s.path(".a.md.123.0.geode-tmp").exists());
        assert!(!s.path("notes/.b.md.1.9.geode-tmp").exists());
        assert_eq!(fs::read(s.path("notes/keep.md")).unwrap(), b"keep");
        assert!(
            s.path(".git/.c.md.1.1.geode-tmp").exists(),
            "dot directories are never descended into"
        );
        assert!(
            s.path("node_modules/pkg/.d.md.1.1.geode-tmp").exists(),
            "node_modules is skipped"
        );
    }

    #[test]
    fn sweep_tolerates_missing_dirs_and_the_depth_cap() {
        let s = Scratch::new("sweep-edge");
        sweep_geode_tmp(&s.path("missing"), 0); // unreadable dir: never fatal
        sweep_geode_tmp(&s.0, 40); // past the depth cap: returns immediately
    }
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

/// Recycle-bin naming: the only thing standing between two same-named files and
/// one silently replacing the other.
#[cfg(test)]
mod trash_tests {
    use super::*;
    use crate::test_support::Scratch;

    #[test]
    fn trash_numbering_adds_a_counter_before_the_extension() {
        let s = Scratch::new("trash");
        let trash = s.path(".trash");
        fs::create_dir_all(&trash).unwrap();

        let (name, dest) = trash_destination(&trash, "note.md");
        assert_eq!(name, "note.md");
        assert_eq!(dest, trash.join("note.md"));

        fs::write(trash.join("note.md"), b"1").unwrap();
        assert_eq!(trash_destination(&trash, "note.md").0, "note 1.md");

        fs::write(trash.join("note 1.md"), b"2").unwrap();
        assert_eq!(trash_destination(&trash, "note.md").0, "note 2.md");

        // A dotfile has no extension to rotate, so the counter goes last.
        fs::write(trash.join(".env"), b"1").unwrap();
        assert_eq!(trash_destination(&trash, ".env").0, ".env 1");
    }
}

/// Redirect handling: a hop is a fresh URL and must pass the same policy as the
/// first one, otherwise a public page can bounce the app into loopback.
#[cfg(test)]
mod redirect_tests {
    use super::*;

    #[test]
    fn redirect_into_loopback_private_or_plain_http_is_rejected() {
        let base = url::Url::parse("https://93.184.216.34/a").unwrap();
        assert!(
            next_redirect(&base, "http://127.0.0.1/x", UrlPolicy::Public).is_err(),
            "plain http hop must be refused by the public policy"
        );
        assert!(
            next_redirect(&base, "https://127.0.0.1/x", UrlPolicy::Public).is_err(),
            "loopback hop"
        );
        assert!(
            next_redirect(&base, "https://10.0.0.5/x", UrlPolicy::Public).is_err(),
            "private hop"
        );
        let ok = next_redirect(&base, "https://93.184.216.34/b", UrlPolicy::Public).unwrap();
        assert_eq!(ok.as_str(), "https://93.184.216.34/b");
    }
}

/// The trusted-vault file: a corrupt file must be an error, not a silent reset.
#[cfg(test)]
mod state_file_tests {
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
}
