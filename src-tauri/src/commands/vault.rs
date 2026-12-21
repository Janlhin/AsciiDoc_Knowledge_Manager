//! Vault files: the tree read, single-note reads and writes, delete/trash, and
//! the filesystem watcher that tells the renderer what changed.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use notify::{RecursiveMode, Watcher};
use tauri::Emitter;

use super::*;

pub(crate) fn node_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// SystemTime → ms epoch (R265, TFile.stat). Pre-epoch / errored times → 0.
pub(crate) fn system_time_ms(t: std::time::SystemTime) -> f64 {
    t.duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Text read ceiling: a normal note is KB, a long-asciidoc reference stays well
/// under this. 50 MB leaves headroom for large attachments opened as text while
/// still bounding an accidental whole-vault dump through IPC.
const TEXT_READ_LIMIT: u64 = 50 * 1024 * 1024;
/// Binary preview ceiling: images and office/ebook previews are pulled through
/// IPC for display; a 25 MB cap keeps a multi-hundred-MB archive from being
/// dragged into the renderer just to preview a page.
const BINARY_READ_LIMIT: u64 = 25 * 1024 * 1024;

/// Read a file under `limit`, checking the metadata size first so an oversized
/// file is rejected before its bytes are pulled through IPC.
fn limited_read(abs: &Path, limit: u64, context: &str) -> CmdResult<Vec<u8>> {
    let meta = fs::metadata(abs).map_err(|e| io_error_message(context, &e))?;
    if meta.len() > limit {
        return Err(format!("{context}: file exceeds the {limit} byte limit"));
    }
    fs::read(abs).map_err(|e| io_error_message(context, &e))
}

#[tauri::command(async)]
pub(crate) fn vault_list(state: tauri::State<'_, VaultState>) -> CmdResult<Node> {
    let root = state.root()?;
    Ok(Node::Folder {
        path: String::new(),
        name: node_name(&root),
        children: read_dir_recursive(&root, &root, "")?,
    })
}

/// Total nodes (files + folders) a single `vault_list` walk may build before it
/// refuses to build the full tree. A personal note vault normally holds a few
/// thousand notes; 100k is a generous ceiling well above that, while still
/// bounding the `Vec<Node>` and the serde payload shipped over IPC. Beyond it,
/// the whole-tree read is exactly the uncontrolled memory/IPC pressure R-11
/// flagged.
const MAX_TREE_NODES: usize = 100_000;
/// Maximum folder nesting depth a `vault_list` walk may descend. Real vaults
/// nest a handful of levels; 64 is far above any sensible human layout and
/// keeps Rust recursion depth trivial.
const MAX_TREE_DEPTH: usize = 64;

/// Recursive tree read that never follows symlinks/junctions out of the vault.
///
/// The public wrapper injects the configured node budget and depth ceiling;
/// the helper keeps them injectable so the gate can be exercised in tests.
pub(crate) fn read_dir_recursive(abs: &Path, root: &Path, rel: &str) -> CmdResult<Vec<Node>> {
    let mut budget = MAX_TREE_NODES;
    read_dir_recursive_within(abs, root, rel, &mut budget, 0, MAX_TREE_DEPTH)
}

/// Shared recursive walker. Every produced Node (file or folder) consumes one
/// budget slot.
///
/// We refuse with an explicit `Err` instead of silently truncating the tree:
/// the frontend treats `vault_list` as the authoritative whole vault — the file
/// browser and link resolution both index the full tree — so a truncated tree
/// would drop files and broken links with no visible signal. Truncation is a
/// "looks fine but is wrong" failure; an Err is a loud, visible failure.
fn read_dir_recursive_within(
    abs: &Path,
    root: &Path,
    rel: &str,
    budget: &mut usize,
    depth: usize,
    max_depth: usize,
) -> CmdResult<Vec<Node>> {
    let mut children = Vec::new();
    let entries =
        fs::read_dir(abs).map_err(|e| io_error_message(&format!("read_dir {rel}"), &e))?;
    for entry in entries {
        let entry = entry.map_err(|e| io_error_message(&format!("entry {rel}"), &e))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_noise_segment(&name) {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| io_error_message(&format!("metadata {rel}/{name}"), &e))?;
        if meta.file_type().is_symlink() {
            continue; // never descend into a link out of the vault
        }
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if meta.is_dir() {
            if depth + 1 > max_depth {
                return Err(format!("vault_list: directory depth exceeds {max_depth}"));
            }
            let canonical = fs::canonicalize(&path)
                .map_err(|e| io_error_message(&format!("canonicalize {child_rel}"), &e))?;
            let canonical = PathBuf::from(strip_verbatim(&canonical.to_string_lossy()));
            if !canonical.starts_with(root) {
                continue; // outside the vault: skip without spending a budget slot
            }
            if *budget == 0 {
                return Err(format!(
                    "vault_list: vault has more than {MAX_TREE_NODES} entries; refusing to build the full directory tree"
                ));
            }
            *budget -= 1;
            let grandchildren = read_dir_recursive_within(
                &canonical,
                root,
                &child_rel,
                budget,
                depth + 1,
                max_depth,
            )?;
            children.push(Node::Folder {
                path: child_rel.clone(),
                name,
                children: grandchildren,
            });
        } else if meta.is_file() {
            if *budget == 0 {
                return Err(format!(
                    "vault_list: vault has more than {MAX_TREE_NODES} entries; refusing to build the full directory tree"
                ));
            }
            *budget -= 1;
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
pub(crate) fn vault_read(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<String> {
    let abs = state.resolve(&path)?;
    let bytes = limited_read(&abs, TEXT_READ_LIMIT, &format!("read {path}"))?;
    String::from_utf8(bytes).map_err(|_| format!("read {path}: invalid UTF-8"))
}

// async — file IO must stay off the main thread (R6 lesson); images can be MBs.
#[tauri::command(async)]
pub(crate) fn vault_read_binary(
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<tauri::ipc::Response> {
    let abs = state.resolve(&path)?;
    let bytes = limited_read(&abs, BINARY_READ_LIMIT, &format!("read {path}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Decode a base64 header (UTF-8 path) sent alongside a raw IPC body.
pub(crate) fn binary_path_header(request: &tauri::ipc::Request, name: &str) -> CmdResult<String> {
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
pub(crate) fn raw_body<'a>(request: &'a tauri::ipc::Request<'a>) -> CmdResult<&'a [u8]> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes),
        _ => Err("binary write requires a raw ArrayBuffer body".into()),
    }
}

/// `vault_create` / `vault_write_binary` have always answered "create" when the
/// destination was already there and "write" for anything else that went wrong
/// while putting the bytes down. The two prefixes are part of what the renderer
/// shows, so the mapping stays even though one writer now serves both.
pub(crate) fn create_or_write_error(path: &str, e: std::io::Error) -> String {
    // Keep the create/write prefix the renderer matches; drop the embedded
    // absolute OS path and keep only the error category.
    eprintln!("[fs] write {path}: {e}");
    let category = io_error_category(&e);
    if e.kind() == std::io::ErrorKind::AlreadyExists {
        format!("create {path}: {category}")
    } else {
        format!("write {path}: {category}")
    }
}

// #39: no x-adkm-vault header — the root is backend state, never the renderer.
#[tauri::command(async)]
pub(crate) fn vault_write_binary(
    request: tauri::ipc::Request,
    state: tauri::State<'_, VaultState>,
) -> CmdResult<()> {
    let path = binary_path_header(&request, "x-adkm-path")?;
    let bytes = raw_body(&request)?;
    let abs = state.resolve(&path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| io_error_message(&format!("mkdir parents for {path}"), &e))?;
    }
    write_new(&abs, bytes).map_err(|e| create_or_write_error(&path, e))
}

#[tauri::command(async)]
pub(crate) fn vault_modify_binary(
    request: tauri::ipc::Request,
    state: tauri::State<'_, VaultState>,
) -> CmdResult<()> {
    let path = binary_path_header(&request, "x-adkm-path")?;
    let bytes = raw_body(&request)?;
    let abs = state.resolve(&path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| io_error_message(&format!("mkdir parents for {path}"), &e))?;
    }
    write_atomic(&abs, bytes).map_err(|e| io_error_message(&format!("write {path}"), &e))
}

#[tauri::command(async)]
pub(crate) fn vault_write(
    state: tauri::State<'_, VaultState>,
    path: String,
    content: String,
) -> CmdResult<()> {
    let abs = state.resolve(&path)?;
    write_atomic(&abs, content.as_bytes())
        .map_err(|e| io_error_message(&format!("write {path}"), &e))
}

pub(crate) fn normalize_conflict_text(text: &str) -> String {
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
pub(crate) fn vault_write_checked(
    state: tauri::State<'_, VaultState>,
    path: String,
    content: String,
    expected: ExpectedBaseline,
) -> CmdResult<WriteOutcome> {
    vault_write_checked_inner(&state, path, content, expected)
}

pub(crate) fn vault_write_checked_inner(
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
            Err(error) => {
                return Err(io_error_message(
                    &format!("read baseline for {path}"),
                    &error,
                ))
            }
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
        fs::create_dir_all(parent)
            .map_err(|e| io_error_message(&format!("mkdir parents for {path}"), &e))?;
    }
    write_atomic(&abs, content.as_bytes())
        .map_err(|e| io_error_message(&format!("write {path}"), &e))?;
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
pub(crate) fn vault_stat(
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<Option<CurrentStat>> {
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
pub(crate) fn vault_create(
    state: tauri::State<'_, VaultState>,
    path: String,
    content: String,
) -> CmdResult<()> {
    let _guard = VAULT_MUTATION_LOCK
        .lock()
        .map_err(|_| "vault mutation lock poisoned".to_string())?;
    let abs = state.resolve(&path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| io_error_message(&format!("mkdir parents for {path}"), &e))?;
    }
    write_new(&abs, content.as_bytes()).map_err(|e| create_or_write_error(&path, e))
}

#[tauri::command(async)]
pub(crate) fn vault_mkdir(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<()> {
    let _guard = VAULT_MUTATION_LOCK
        .lock()
        .map_err(|_| "vault mutation lock poisoned".to_string())?;
    let abs = state.resolve(&path)?;
    fs::create_dir_all(&abs).map_err(|e| io_error_message(&format!("mkdir {path}"), &e))
}

#[tauri::command(async)]
pub(crate) fn vault_rename(
    state: tauri::State<'_, VaultState>,
    old_path: String,
    new_path: String,
) -> CmdResult<()> {
    let _guard = VAULT_MUTATION_LOCK
        .lock()
        .map_err(|_| "vault mutation lock poisoned".to_string())?;
    let from = state.resolve(&old_path)?;
    let to = state.resolve(&new_path)?;
    if to.exists() {
        return Err(format!("target already exists: {new_path}"));
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| io_error_message(&format!("rename parents for {new_path}"), &e))?;
    }
    fs::rename(&from, &to)
        .map_err(|e| io_error_message(&format!("rename {old_path} -> {new_path}"), &e))
}

pub(crate) fn vault_delete_inner(state: &VaultState, path: &str) -> CmdResult<()> {
    if is_vault_root(path) {
        return Err("cannot delete the vault root".into());
    }
    let _guard = VAULT_MUTATION_LOCK
        .lock()
        .map_err(|_| "vault mutation lock poisoned".to_string())?;
    let abs = state.resolve(path)?;
    if abs.is_dir() {
        fs::remove_dir_all(&abs).map_err(|e| io_error_message(&format!("delete folder {path}"), &e))
    } else {
        fs::remove_file(&abs).map_err(|e| io_error_message(&format!("delete {path}"), &e))
    }
}

#[tauri::command(async)]
pub(crate) fn vault_delete(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<()> {
    vault_delete_inner(&state, &path)
}

#[tauri::command(async)]
pub(crate) fn vault_trash(state: tauri::State<'_, VaultState>, path: String) -> CmdResult<String> {
    vault_trash_inner(&state, &path)
}

pub(crate) fn vault_trash_inner(state: &VaultState, path: &str) -> CmdResult<String> {
    if path.trim().is_empty() || is_vault_root(path) {
        return Err("cannot trash the vault root".into());
    }
    let _guard = VAULT_MUTATION_LOCK
        .lock()
        .map_err(|_| "vault mutation lock poisoned".to_string())?;
    let abs = state.resolve(path)?;
    let trash_dir = state.resolve(".trash")?;
    fs::create_dir_all(&trash_dir).map_err(|e| io_error_message("mkdir .trash", &e))?;
    let base = abs
        .file_name()
        .ok_or_else(|| format!("no file name in '{path}'"))?
        .to_string_lossy()
        .to_string();
    let (name, dest) = trash_destination(&trash_dir, &base);
    fs::rename(&abs, &dest).map_err(|e| io_error_message(&format!("trash {path}"), &e))?;
    Ok(format!(".trash/{name}"))
}

/// Name for a trashed file: the original name, or `"stem N.ext"` for the first
/// free N. Kept separate from the rename so the numbering rule is testable.
pub(crate) fn trash_destination(trash_dir: &Path, base: &str) -> (String, PathBuf) {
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
pub(crate) fn vault_list_trash(state: tauri::State<'_, VaultState>) -> CmdResult<Vec<String>> {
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

/// Read-only probe: is the open vault held by a cloud-drive placeholder?
/// Only metadata is inspected; no file content is opened and no attribute
/// is changed.
#[tauri::command(async)]
pub(crate) fn vault_cloud_status(
    state: tauri::State<'_, VaultState>,
) -> CmdResult<crate::cloud::CloudStatus> {
    Ok(crate::cloud::inspect(&state.root()?))
}

/// Convert an absolute event path into a vault-relative, forward-slash path.
/// Returns None for paths outside the vault, the vault root itself, or paths
/// containing noise segments (dotfiles, node_modules, target) — same filter
/// as `vault_list`.
pub(crate) fn to_vault_relative(root: &str, abs: &Path) -> Option<String> {
    let abs_str = abs.to_string_lossy();
    let abs_str = strip_verbatim(&abs_str);
    let rest = abs_str.strip_prefix(root)?;
    let rel = rest.trim_start_matches(['\\', '/']).replace('\\', "/");
    if rel.is_empty() {
        return None;
    }
    if !is_clean_relative(&rel) {
        return None;
    }
    Some(rel)
}

/// Start (or replace) a recursive watcher on the vault. File events are
/// debounced for ~400ms, then emitted as one `vault:fs-change` Tauri event
/// carrying the distinct vault-relative changed paths.
#[tauri::command(async)]
pub(crate) fn vault_watch(
    app: tauri::AppHandle,
    state: tauri::State<'_, WatcherState>,
    vault_state: tauri::State<'_, VaultState>,
) -> CmdResult<()> {
    let root_path = vault_state.root()?;
    let canonical = fs::canonicalize(&root_path)
        .map_err(|e| io_error_message("canonicalize vault root", &e))?;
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
        .map_err(|e| {
            eprintln!("[fs] create watcher: {e}");
            "failed to create the filesystem watcher".to_string()
        })?;
    watcher
        .watch(&canonical, RecursiveMode::Recursive)
        .map_err(|e| {
            eprintln!("[fs] watch vault root: {e}");
            "failed to watch the vault root".to_string()
        })?;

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

    #[test]
    fn trash_rejects_every_alias_of_the_vault_root() {
        let s = Scratch::new("trash-root");
        fs::write(s.path("keep.md"), b"keep").unwrap();
        let state = VaultState::default();
        state.set(s.0.clone()).unwrap();

        let mut aliases = vec!["", " ", ".", "./", "././"];
        // Backslashes are separators on Windows, but valid name characters on Unix.
        if cfg!(windows) {
            aliases.extend([".\\", ".\\.\\"]);
        }
        for rel in aliases {
            assert_eq!(
                vault_trash_inner(&state, rel),
                Err("cannot trash the vault root".into()),
                "alias: {rel:?}"
            );
            assert_eq!(
                fs::read(s.path("keep.md")).unwrap(),
                b"keep",
                "alias {rel:?} moved the vault away"
            );
        }
    }
}

#[cfg(test)]
mod vault_tree_gate_tests {
    use super::*;
    use crate::test_support::Scratch;

    fn count_nodes(nodes: &[Node]) -> usize {
        nodes
            .iter()
            .map(|n| match n {
                Node::Folder { children, .. } => 1 + count_nodes(children),
                Node::File { .. } => 1,
            })
            .sum()
    }

    fn collect_files<'a>(nodes: &'a [Node], out: &mut Vec<&'a Node>) {
        for n in nodes {
            match n {
                Node::Folder { children, .. } => collect_files(children, out),
                Node::File { .. } => out.push(n),
            }
        }
    }

    #[test]
    fn small_tree_within_budget_returns_full_tree() {
        let s = Scratch::new("tree-gate-ok");
        fs::create_dir_all(s.path("notes")).unwrap();
        fs::write(s.path("notes/a.md"), b"a").unwrap();
        fs::write(s.path("b.md"), b"b").unwrap();

        // Public wrapper keeps its original signature and semantics.
        let children = read_dir_recursive(&s.0, &s.0, "").unwrap();
        assert_eq!(count_nodes(&children), 3);

        let mut budget = MAX_TREE_NODES;
        let children =
            read_dir_recursive_within(&s.0, &s.0, "", &mut budget, 0, MAX_TREE_DEPTH).unwrap();
        assert_eq!(count_nodes(&children), 3);

        let mut files = Vec::new();
        collect_files(&children, &mut files);
        assert_eq!(files.len(), 2);
        for f in files {
            let Node::File {
                basename,
                extension,
                size,
                ..
            } = f
            else {
                unreachable!()
            };
            assert!(!basename.is_empty());
            assert_eq!(extension, "md");
            assert!(*size > 0.0);
        }
    }

    #[test]
    fn node_budget_exhausted_is_an_explicit_err_not_truncation() {
        let s = Scratch::new("tree-gate-budget");
        for i in 0..5 {
            fs::write(s.path(&format!("note{i}.md")), b"x").unwrap();
        }

        let mut budget = 5;
        let ok = read_dir_recursive_within(&s.0, &s.0, "", &mut budget, 0, MAX_TREE_DEPTH);
        assert!(ok.is_ok());
        assert_eq!(count_nodes(&ok.unwrap()), 5);

        let mut budget = 4;
        let err = match read_dir_recursive_within(&s.0, &s.0, "", &mut budget, 0, MAX_TREE_DEPTH) {
            Ok(_) => panic!("budget must refuse"),
            Err(e) => e,
        };
        assert!(err.contains("entries"), "message: {err}");
        assert!(
            err.contains("refusing to build the full directory tree"),
            "message: {err}"
        );
        assert!(err.contains(&MAX_TREE_NODES.to_string()), "message: {err}");
    }

    #[test]
    fn depth_ceiling_exceeded_is_an_explicit_err() {
        let s = Scratch::new("tree-gate-depth");
        // root/a/b/c/d.txt: folder `c` sits at nesting level 3 under the root.
        fs::create_dir_all(s.path("a/b/c")).unwrap();
        fs::write(s.path("a/b/c/d.txt"), b"d").unwrap();

        let mut budget = MAX_TREE_NODES;
        let err = match read_dir_recursive_within(&s.0, &s.0, "", &mut budget, 0, 2) {
            Ok(_) => panic!("depth must refuse"),
            Err(e) => e,
        };
        assert!(err.contains("directory depth exceeds 2"), "message: {err}");

        // The same tree walks fine under the production ceiling.
        let mut budget = MAX_TREE_NODES;
        let ok = read_dir_recursive_within(&s.0, &s.0, "", &mut budget, 0, MAX_TREE_DEPTH).unwrap();
        assert_eq!(count_nodes(&ok), 4);
    }
}
