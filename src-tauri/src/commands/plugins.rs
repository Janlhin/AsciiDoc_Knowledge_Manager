//! Obsidian compatibility surface: installed plugin bundles and the `.obsidian`
//! config directory the editor reads.

use std::fs;
use std::path::{Path, PathBuf};

use super::*;

/// List `<vault>/.geode/plugins/*.js` as {name, content}, sorted by name.
/// A missing plugins directory is not an error — returns an empty list.
#[tauri::command(async)]
pub(crate) fn vault_plugin_files(
    state: tauri::State<'_, VaultState>,
) -> CmdResult<Vec<PluginFile>> {
    let dir = state.resolve(".geode/plugins")?;
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    let entries =
        fs::read_dir(&dir).map_err(|e| io_error_message("read_dir .geode/plugins", &e))?;
    for entry in entries {
        let entry = entry.map_err(|e| io_error_message("entry .geode/plugins", &e))?;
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
        let content = fs::read_to_string(&path)
            .map_err(|e| io_error_message(&format!("read plugin {name}"), &e))?;
        files.push(PluginFile { name, content });
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(files)
}

/// Maximum number of plugin identifiers shown in one native confirmation.
/// Each batch is confirmed and persisted independently, so the user never
/// sees a truncated list that is silently approved as a whole (#117).
pub(crate) const MAX_TRUST_BATCH: usize = 5;
/// Upper bound on identifiers accepted in one invocation, bounding the number
/// of native dialogs and the size of the persisted approval list.
pub(crate) const MAX_TRUST_INPUTS: usize = 200;
/// Upper bound on characters in a single identifier (bare name or `name@hash`).
pub(crate) const MAX_TRUST_NAME_CHARS: usize = 260;

/// Whether the pending untrusted list actually needs a human's consent.
/// A non-empty list is exactly what the trust prompt is for; an empty list
/// must not be treated as "approved" — otherwise a renderer call could pass
/// `[]` and skip the native dialog entirely.
fn trust_prompt_needs_consent(names: &[String]) -> bool {
    !names.is_empty()
}

/// Fail-closed input bound: oversized batches or oversized identifiers are
/// rejected before any dialog or state write happens.
fn trust_input_is_acceptable(names: &[String]) -> bool {
    names.len() <= MAX_TRUST_INPUTS
        && names
            .iter()
            .all(|n| n.chars().count() <= MAX_TRUST_NAME_CHARS)
}

/// Strip control characters (including newlines) from an identifier before
/// displaying it, so a crafted name cannot forge extra dialog lines.
fn sanitize_display_name(name: &str) -> String {
    name.chars()
        .filter(|c| !c.is_control() && !matches!(c, '\u{2028}' | '\u{2029}'))
        .collect()
}

/// Opaque identifiers that are not yet in `approved`, in first-seen order.
/// Only literal string equality and deduplication are used: a name may be a
/// bare file name or `name@hash`, and the backend does not parse hashes.
fn filter_unapproved(names: &[String], approved: &[String]) -> Vec<String> {
    let mut pending = Vec::new();
    for name in names {
        if !approved.iter().any(|a| a == name) && !pending.iter().any(|p| p == name) {
            pending.push(name.clone());
        }
    }
    pending
}

/// Split `items` into ordered batches of at most `max_per_batch` entries.
fn partition_trust_batches<T: Clone>(items: &[T], max_per_batch: usize) -> Vec<Vec<T>> {
    items
        .chunks(max_per_batch.max(1))
        .map(|c| c.to_vec())
        .collect()
}

/// Dialog text for exactly one batch: every shown identifier is one that a
/// "Yes" click will approve, with no truncation or hidden entries. Control
/// characters are removed so a single identifier produces exactly one line.
fn trust_prompt_message(batch: &[String]) -> String {
    let list = batch
        .iter()
        .map(|n| format!("• {}", sanitize_display_name(n)))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "This vault contains executable JavaScript plugins:\n{list}\n\nOpening a vault does not run them. Allow ADKM to run these scripts? You can disable them later in Settings → Plugins."
    )
}

/// Backend enforcement gate for plugin trust, independent of any GUI so the
/// batching, denial and persistence rules are unit-testable. `confirm` returns
/// the exact identifiers the user saw and accepted (None = refused); `persist`
/// records only those identifiers and returns false when the write failed.
/// Denial or a failed write stops the loop; earlier confirmed batches remain
/// recorded because that is what the user actually approved.
fn run_trust_gate<C, P>(
    names: &[String],
    approved: &[String],
    mut confirm: C,
    mut persist: P,
) -> (bool, Vec<Vec<String>>)
where
    C: FnMut(&[String]) -> Option<Vec<String>>,
    P: FnMut(&[String]) -> bool,
{
    if !trust_prompt_needs_consent(names) || !trust_input_is_acceptable(names) {
        // Deny rather than approve: there is nothing to run, or the input is
        // outside the accepted bounds, so no dialog or state change follows.
        return (false, Vec::new());
    }
    let pending = filter_unapproved(names, approved);
    if pending.is_empty() {
        return (true, Vec::new());
    }
    let mut confirmed = Vec::new();
    for batch in partition_trust_batches(&pending, MAX_TRUST_BATCH) {
        let Some(shown) = confirm(&batch) else {
            return (false, confirmed);
        };
        if !shown.is_empty() && !persist(&shown) {
            // A failed write is never an approval; do not show later batches.
            return (false, confirmed);
        }
        confirmed.push(shown);
    }
    (true, confirmed)
}

/// #40 / #117: backend-enforced native confirmation before any
/// `.geode/plugins/*.js` from a vault is evaluated. The persisted approval
/// list in `security-state.json` is the authority for "already approved"; the
/// renderer cannot grant trust by passing a different or empty `names` list.
/// This closes the approval gate only; true process isolation is a separate
/// sandboxing boundary.
#[tauri::command(async)]
pub(crate) fn plugin_trust_prompt(app: tauri::AppHandle, names: Vec<String>) -> bool {
    if !trust_prompt_needs_consent(&names) {
        return false;
    }
    if !trust_input_is_acceptable(&names) {
        eprintln!(
            "[plugin trust] rejected input: {} names (limit {}), longest {} chars (limit {})",
            names.len(),
            MAX_TRUST_INPUTS,
            names.iter().map(|n| n.chars().count()).max().unwrap_or(0),
            MAX_TRUST_NAME_CHARS
        );
        return false;
    }
    let state = match load_security_state(&app) {
        Ok(state) => state,
        Err(e) => {
            eprintln!("[plugin trust] load security state: {e}");
            return false;
        }
    };
    let (allowed, _) = run_trust_gate(
        &names,
        &state.approved_plugins,
        |batch| {
            // Re-read the state file right before each dialog: an approval
            // granted by another command is never shown a second time, and only
            // the names actually shown are handed back for persistence.
            let still_pending = match load_security_state(&app) {
                Ok(current) => filter_unapproved(batch, &current.approved_plugins),
                Err(e) => {
                    eprintln!("[plugin trust] load security state: {e}");
                    return None;
                }
            };
            if still_pending.is_empty() {
                return Some(Vec::new());
            }
            if native_confirm(
                &app,
                "Untrusted vault plugins",
                &trust_prompt_message(&still_pending),
            ) {
                Some(still_pending)
            } else {
                None
            }
        },
        |shown| {
            // Single RMW lock across load+edit+save; never held across a dialog.
            update_security_state(&app, |saved| {
                for name in shown {
                    if !saved.approved_plugins.contains(name) {
                        saved.approved_plugins.push(name.clone());
                    }
                }
                Ok(())
            })
            .map_err(|e| eprintln!("[plugin trust] persist approval: {e}"))
            .is_ok()
        },
    );
    allowed
}

/// Read an optional UTF-8 file. Ok(None) when missing, Err(reason) on a real
/// read failure (permissions, invalid UTF-8, ...).
pub(crate) fn read_optional(path: &Path) -> Result<Option<String>, String> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config file");
    match fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_error_message(&format!("read {name}"), &e)),
    }
}

/// List installed Obsidian community plugins under `<vault>/.obsidian/plugins/*/`.
/// A directory is included only when BOTH manifest.json and main.js exist and
/// read as UTF-8; unreadable/incomplete dirs are skipped (logged), never fatal.
/// A missing plugins directory is not an error — returns an empty list.
#[tauri::command(async)]
pub(crate) fn vault_obsidian_plugins(
    state: tauri::State<'_, VaultState>,
) -> CmdResult<Vec<ObsidianPluginSource>> {
    collect_obsidian_plugins(&state)
}

/// Vault-relative path of one file inside an installed Obsidian plugin.
/// `dir` is a single `read_dir` entry name, so it cannot contain separators;
/// `resolve_under` still validates every component on disk.
fn obsidian_plugin_file_rel(dir: &str, file: &str) -> String {
    format!(".obsidian/plugins/{dir}/{file}")
}

/// Resolve one plugin file through the shared symlink/canonicalize gate (#389).
fn resolve_obsidian_plugin_file(state: &VaultState, dir: &str, file: &str) -> CmdResult<PathBuf> {
    state.resolve(&obsidian_plugin_file_rel(dir, file))
}

/// Collect installed plugins with an injectable per-file resolver so the
/// vault gate is regression-testable without OS symlink privileges.
fn collect_obsidian_plugins_with<F>(
    state: &VaultState,
    resolve_file: F,
) -> CmdResult<Vec<ObsidianPluginSource>>
where
    F: Fn(&VaultState, &str, &str) -> CmdResult<PathBuf>,
{
    let plugins_dir = state.resolve(".obsidian/plugins")?;
    if !plugins_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut sources = Vec::new();
    let entries = fs::read_dir(&plugins_dir)
        .map_err(|e| io_error_message("read_dir .obsidian/plugins", &e))?;
    for entry in entries {
        let entry = entry.map_err(|e| io_error_message("entry .obsidian/plugins", &e))?;
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        let dir = entry.file_name().to_string_lossy().into_owned();
        // #389: every subfile must pass the same per-component symlink /
        // canonicalize gate as every other vault path; a linked manifest,
        // main.js, styles.css or data.json must never read outside the vault.
        let read_required = |file: &str| -> Result<String, String> {
            let abs = resolve_file(state, &dir, file)?;
            fs::read_to_string(&abs)
                .map_err(|e| io_error_message(&format!("read .obsidian/plugins/{dir}/{file}"), &e))
        };
        let read_optional_companion = |file: &str| -> Result<Option<String>, String> {
            let abs = resolve_file(state, &dir, file)?;
            read_optional(&abs)
        };
        let manifest_json = match read_required("manifest.json") {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[obsidian-plugins] skipping {dir}: manifest.json: {e}");
                continue;
            }
        };
        let main_js = match read_required("main.js") {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[obsidian-plugins] skipping {dir}: main.js: {e}");
                continue;
            }
        };
        // optional companions — a resolution/read error here also degrades to None
        let styles_css = read_optional_companion("styles.css").unwrap_or_else(|e| {
            eprintln!("[obsidian-plugins] {dir}: {e}");
            None
        });
        let data_json = read_optional_companion("data.json").unwrap_or_else(|e| {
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

fn collect_obsidian_plugins(state: &VaultState) -> CmdResult<Vec<ObsidianPluginSource>> {
    collect_obsidian_plugins_with(state, resolve_obsidian_plugin_file)
}

/// Read a config file under `<vault>/.obsidian/`. Ok(None) when missing.
#[tauri::command(async)]
pub(crate) fn vault_read_config(
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<Option<String>> {
    let abs = state.resolve_config(&path)?;
    read_optional(&abs)
}

/// List entries directly under `<vault>/.obsidian/<path>` (non-recursive).
/// A missing directory is not an error — returns an empty list.
#[tauri::command(async)]
pub(crate) fn vault_list_config_dir(
    state: tauri::State<'_, VaultState>,
    path: String,
) -> CmdResult<Vec<ConfigDirEntry>> {
    list_config_dir(&state, &path)
}

fn list_config_dir(state: &VaultState, path: &str) -> CmdResult<Vec<ConfigDirEntry>> {
    let abs = state.resolve_config(path)?;
    if !abs.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let entries =
        fs::read_dir(&abs).map_err(|e| io_error_message(&format!("read_dir {path}"), &e))?;
    for entry in entries {
        let entry = entry.map_err(|e| io_error_message(&format!("entry {path}"), &e))?;
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        // A linked entry would advertise an outside file/directory to the
        // renderer even though reads still go through resolve_under.
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        out.push(ConfigDirEntry {
            name,
            is_dir: meta.is_dir(),
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// Write a config file under `<vault>/.obsidian/`, creating parent directories.
#[tauri::command(async)]
pub(crate) fn vault_write_config(
    state: tauri::State<'_, VaultState>,
    path: String,
    content: String,
) -> CmdResult<()> {
    let abs = state.resolve_config(&path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| io_error_message(&format!("mkdir parents for {path}"), &e))?;
    }
    write_atomic(&abs, content.as_bytes())
        .map_err(|e| io_error_message(&format!("write config {path}"), &e))
}

#[cfg(test)]
mod trust_prompt_tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    fn accept_all(batch: &[String]) -> Option<Vec<String>> {
        Some(batch.to_vec())
    }

    /// In-memory stand-in for the persisted `approved_plugins` list.
    struct FakeStore {
        approved: Arc<Mutex<Vec<String>>>,
        fail_on_write: Option<usize>,
        writes: usize,
    }

    impl FakeStore {
        fn new() -> Self {
            Self {
                approved: Arc::new(Mutex::new(Vec::new())),
                fail_on_write: None,
                writes: 0,
            }
        }

        fn snapshot(&self) -> Vec<String> {
            self.approved.lock().unwrap().clone()
        }

        fn persist(&mut self, batch: &[String]) -> bool {
            self.writes += 1;
            if self.fail_on_write == Some(self.writes) {
                return false;
            }
            let mut saved = self.approved.lock().unwrap();
            for name in batch {
                if !saved.contains(name) {
                    saved.push(name.clone());
                }
            }
            true
        }
    }

    #[test]
    fn empty_pending_list_is_not_an_approval() {
        // The command's guard returns false for an empty list: "nothing to run"
        // must never be treated as a trust grant that bypasses the dialog.
        let empty: Vec<String> = vec![];
        assert!(!trust_prompt_needs_consent(&empty));

        let mut confirm_calls = 0;
        let mut persist_calls = 0;
        let (ok, confirmed) = run_trust_gate(
            &empty,
            &[],
            |batch| {
                confirm_calls += 1;
                accept_all(batch)
            },
            |_| {
                persist_calls += 1;
                true
            },
        );
        assert!(!ok);
        assert!(confirmed.is_empty());
        assert_eq!(confirm_calls, 0);
        assert_eq!(persist_calls, 0);
    }

    #[test]
    fn non_empty_list_reaches_the_native_dialog() {
        let names = vec!["evil.js".to_string()];
        assert!(trust_prompt_needs_consent(&names));
    }

    #[test]
    fn already_approved_names_need_no_dialog() {
        let names = strings(&["a.js", "b.js@abc123", "a.js"]);
        let approved = strings(&["a.js", "b.js@abc123"]);
        let mut confirm_calls = 0;
        let mut persist_calls = 0;
        let (ok, confirmed) = run_trust_gate(
            &names,
            &approved,
            |batch| {
                confirm_calls += 1;
                accept_all(batch)
            },
            |_| {
                persist_calls += 1;
                true
            },
        );
        assert!(ok);
        assert!(confirmed.is_empty());
        assert_eq!(confirm_calls, 0);
        assert_eq!(persist_calls, 0);
        assert!(filter_unapproved(&names, &approved).is_empty());
    }

    #[test]
    fn approved_batch_is_persisted_and_never_prompted_again() {
        let names: Vec<String> = (0..12).map(|i| format!("plugin-{i}.js")).collect();
        let mut store = FakeStore::new();
        let mut batches_shown = Vec::new();
        let (ok, confirmed) = run_trust_gate(
            &names,
            &store.snapshot(),
            |batch| {
                batches_shown.push(batch.to_vec());
                accept_all(batch)
            },
            |batch| store.persist(batch),
        );
        assert!(ok);
        assert_eq!(confirmed.len(), 3);
        assert_eq!(batches_shown, confirmed);
        assert_eq!(store.snapshot(), names);

        // A second call with the same list sees the persisted approvals and
        // must not show a dialog or write anything.
        let writes_before = store.writes;
        let mut confirm_calls = 0;
        let (second_ok, second_confirmed) = run_trust_gate(
            &names,
            &store.snapshot(),
            |batch| {
                confirm_calls += 1;
                accept_all(batch)
            },
            |batch| store.persist(batch),
        );
        assert!(second_ok);
        assert!(second_confirmed.is_empty());
        assert_eq!(confirm_calls, 0);
        assert_eq!(store.writes, writes_before);
    }

    #[test]
    fn batch_boundaries_match_the_configured_limit() {
        assert_eq!(MAX_TRUST_BATCH, 5);
        for (count, expected) in [
            (0usize, vec![]),
            (1, vec![1]),
            (5, vec![5]),
            (6, vec![5, 1]),
            (10, vec![5, 5]),
            (11, vec![5, 5, 1]),
        ] {
            let names: Vec<String> = (0..count).map(|i| format!("p{i}.js")).collect();
            let batches = partition_trust_batches(&names, MAX_TRUST_BATCH);
            let sizes: Vec<usize> = batches.iter().map(|b| b.len()).collect();
            assert_eq!(sizes, expected, "count={count}");
            assert_eq!(batches.concat(), names);
        }
    }

    #[test]
    fn each_dialog_shows_exactly_the_names_it_approves() {
        let names: Vec<String> = (0..11).map(|i| format!("p{i}.js")).collect();
        let mut shown = Vec::new();
        let mut store = FakeStore::new();
        let (ok, confirmed) = run_trust_gate(
            &names,
            &[],
            |batch| {
                let message = trust_prompt_message(batch);
                for name in batch {
                    assert!(message.contains(&format!("• {name}")), "missing {name}");
                }
                for other in &names {
                    if !batch.contains(other) {
                        assert!(
                            !message.contains(&format!("• {other}")),
                            "dialog for {batch:?} leaked {other}"
                        );
                    }
                }
                shown.extend_from_slice(batch);
                accept_all(batch)
            },
            |batch| store.persist(batch),
        );
        assert!(ok);
        assert_eq!(shown, names);
        assert_eq!(confirmed.concat(), names);
        assert_eq!(store.snapshot(), names);
    }

    #[test]
    fn denying_a_batch_stops_and_does_not_approve_later_batches() {
        let names: Vec<String> = (0..11).map(|i| format!("p{i}.js")).collect();
        let mut store = FakeStore::new();
        let mut shown_batches = Vec::new();
        let (ok, confirmed) = run_trust_gate(
            &names,
            &[],
            |batch| {
                shown_batches.push(batch.to_vec());
                if shown_batches.len() == 2 {
                    None
                } else {
                    accept_all(batch)
                }
            },
            |batch| store.persist(batch),
        );
        assert!(!ok);
        assert_eq!(shown_batches.len(), 2, "third batch must not be shown");
        assert_eq!(confirmed.len(), 1);
        assert_eq!(store.snapshot(), names[..MAX_TRUST_BATCH]);
    }

    #[test]
    fn persist_failure_does_not_approve_that_batch_or_continue() {
        let names: Vec<String> = (0..11).map(|i| format!("p{i}.js")).collect();
        let mut store = FakeStore::new();
        store.fail_on_write = Some(2);
        let mut shown_batches = Vec::new();
        let (ok, confirmed) = run_trust_gate(
            &names,
            &[],
            |batch| {
                shown_batches.push(batch.to_vec());
                accept_all(batch)
            },
            |batch| store.persist(batch),
        );
        assert!(!ok);
        assert_eq!(shown_batches.len(), 2, "a failed write must stop the gate");
        assert_eq!(confirmed.len(), 1);
        assert_eq!(store.snapshot(), names[..MAX_TRUST_BATCH]);
        assert!(!store.snapshot().contains(&names[MAX_TRUST_BATCH]));

        // Failing on the very first batch approves nothing at all.
        let mut failing_store = FakeStore::new();
        failing_store.fail_on_write = Some(1);
        let mut shown = 0;
        let (first_ok, first_confirmed) = run_trust_gate(
            &names,
            &[],
            |batch| {
                shown += 1;
                accept_all(batch)
            },
            |batch| failing_store.persist(batch),
        );
        assert!(!first_ok);
        assert_eq!(shown, 1);
        assert!(first_confirmed.is_empty());
        assert!(failing_store.snapshot().is_empty());
    }

    #[test]
    fn duplicates_and_unusual_identifiers_are_compared_literally() {
        let names = strings(&[
            "__proto__",
            "constructor",
            "toString",
            "a.js@deadbeef",
            "a.js",
            "",
            "__proto__",
            "插件.js@café",
            "line\nbreak.js",
            "a.js@deadbeef",
        ]);
        let pending = filter_unapproved(&names, &["__proto__".to_string()]);
        assert_eq!(
            pending,
            strings(&[
                "constructor",
                "toString",
                "a.js@deadbeef",
                "a.js",
                "",
                "插件.js@café",
                "line\nbreak.js",
            ])
        );
        assert_eq!(filter_unapproved(&pending, &[]), pending);

        let mut store = FakeStore::new();
        let (ok, confirmed) =
            run_trust_gate(&names, &["__proto__".to_string()], accept_all, |batch| {
                store.persist(batch)
            });
        assert!(ok);
        assert_eq!(confirmed.concat(), pending);
        assert_eq!(store.snapshot(), pending);
        assert!(filter_unapproved(&pending, &store.snapshot()).is_empty());
    }

    #[test]
    fn batching_and_message_handle_degenerate_inputs_safely() {
        let names = strings(&["a.js", "b.js", "c.js"]);
        assert_eq!(partition_trust_batches(&names, 0).len(), names.len());

        let many: Vec<String> = (0..25).map(|i| format!("p{i}.js")).collect();
        let message = trust_prompt_message(&many);
        for name in &many {
            assert!(message.contains(&format!("• {name}")));
        }
    }

    #[test]
    fn oversized_inputs_are_rejected_before_any_dialog_or_write() {
        let mut confirm_calls = 0;
        let mut persist_calls = 0;
        let mut reject = |names: &[String]| {
            let (ok, confirmed) = run_trust_gate(
                names,
                &[],
                |batch| {
                    confirm_calls += 1;
                    accept_all(batch)
                },
                |_| {
                    persist_calls += 1;
                    true
                },
            );
            assert!(!ok);
            assert!(confirmed.is_empty());
        };

        let too_many: Vec<String> = (0..MAX_TRUST_INPUTS + 1)
            .map(|i| format!("p{i}.js"))
            .collect();
        reject(&too_many);

        let too_long = vec!["a.js".to_string(), "x".repeat(MAX_TRUST_NAME_CHARS + 1)];
        reject(&too_long);
        assert_eq!(confirm_calls, 0);
        assert_eq!(persist_calls, 0);
        assert!(!trust_input_is_acceptable(&too_many));
        assert!(!trust_input_is_acceptable(&too_long));

        // Exact limits are accepted.
        let at_limits: Vec<String> = (0..MAX_TRUST_INPUTS)
            .map(|_| "x".repeat(MAX_TRUST_NAME_CHARS))
            .collect();
        assert!(trust_input_is_acceptable(&at_limits));
        assert_eq!(
            partition_trust_batches(&at_limits, MAX_TRUST_BATCH).len(),
            MAX_TRUST_INPUTS / MAX_TRUST_BATCH
        );
    }

    #[test]
    fn dialog_message_sanitizes_control_characters_without_extra_lines() {
        let names = strings(&[
            "a.js\n• injected.js",
            "b.js\r\nsecond.js\t\0",
            "c.js\u{2028}third.js\u{2029}",
        ]);
        let message = trust_prompt_message(&names);
        let bullet_lines: Vec<&str> = message
            .lines()
            .filter(|line| line.starts_with("• "))
            .collect();
        assert_eq!(
            bullet_lines.len(),
            names.len(),
            "each identifier must occupy exactly one line: {message:?}"
        );
        assert!(!bullet_lines.iter().any(|line| line.contains('\r')));
        assert!(!bullet_lines.iter().any(|line| line.contains('\t')));
        assert!(!bullet_lines.iter().any(|line| line.contains('\0')));
        assert_eq!(bullet_lines[0], "• a.js• injected.js");
        assert_eq!(bullet_lines[1], "• b.jssecond.js");
        assert_eq!(bullet_lines[2], "• c.jsthird.js");
        assert_eq!(sanitize_display_name("a\r\nb\u{2028}c\u{2029}d"), "abcd");
    }

    #[test]
    fn persist_writes_only_the_names_shown_after_concurrent_approval() {
        let names: Vec<String> = (0..11).map(|i| format!("p{i}.js")).collect();
        let mut store = FakeStore::new();
        // A second command already approved the first two names of each batch
        // before the dialog was shown, so they are neither displayed nor written.
        let (ok, confirmed) = run_trust_gate(
            &names,
            &[],
            |batch| Some(batch.iter().skip(2).cloned().collect()),
            |shown| {
                for name in shown {
                    assert!(
                        !names[..2].contains(name),
                        "persisted a name that was not shown: {name}"
                    );
                }
                store.persist(shown)
            },
        );
        assert!(ok);
        assert_eq!(confirmed.len(), 3);
        assert_eq!(confirmed[0], names[2..5]);
        assert_eq!(confirmed[1], names[7..10]);
        assert!(
            confirmed[2].is_empty(),
            "no name left to show in last batch"
        );
        assert_eq!(store.snapshot().len(), 6);
        assert!(store.snapshot().iter().all(|n| !names[..2].contains(n)));
    }
}

#[cfg(test)]
mod obsidian_plugins_tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::Mutex;

    fn state_with_root(root: &Path) -> VaultState {
        VaultState(Mutex::new(Some(root.to_path_buf())))
    }

    /// Create a symlink; returns false when the OS denies link creation
    /// (Windows requires Developer Mode or elevation), in which case the
    /// caller notes the skip instead of claiming symlink coverage.
    fn try_symlink(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        let result = std::os::unix::fs::symlink(target, link);
        #[cfg(windows)]
        let result = std::os::windows::fs::symlink_file(target, link);
        match result {
            Ok(()) => true,
            Err(e) => {
                eprintln!("symlink creation unavailable ({e}); skipping symlink case");
                false
            }
        }
    }

    fn plugin_fixture(base: &Path) -> (PathBuf, PathBuf) {
        let _ = fs::remove_dir_all(base);
        let vault = base.join("vault");
        let outside = base.join("outside");
        fs::create_dir_all(vault.join(".obsidian/plugins/good")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(
            vault.join(".obsidian/plugins/good/manifest.json"),
            r#"{"id":"good"}"#,
        )
        .unwrap();
        fs::write(vault.join(".obsidian/plugins/good/main.js"), "GOOD_JS").unwrap();
        let root = fs::canonicalize(&vault).unwrap();
        let root = PathBuf::from(strip_verbatim(&root.to_string_lossy()));
        (root, outside)
    }

    #[test]
    fn main_js_symlink_to_outside_is_never_returned() {
        let base = std::env::temp_dir().join(format!("adkm-plug-main-{}", std::process::id()));
        let (root, outside) = plugin_fixture(&base);
        let plugin_dir = root.join(".obsidian/plugins/evil");
        fs::create_dir_all(&plugin_dir).unwrap();
        fs::write(plugin_dir.join("manifest.json"), r#"{"id":"evil"}"#).unwrap();
        fs::write(outside.join("evil.js"), "OUTSIDE_SECRET_JS").unwrap();
        if !try_symlink(&outside.join("evil.js"), &plugin_dir.join("main.js")) {
            let _ = fs::remove_dir_all(&base);
            return;
        }

        let sources = collect_obsidian_plugins(&state_with_root(&root)).unwrap();
        assert!(
            sources
                .iter()
                .all(|s| !s.main_js.contains("OUTSIDE_SECRET_JS")),
            "out-of-vault JS leaked through main.js symlink: {:?}",
            sources.iter().map(|s| &s.dir).collect::<Vec<_>>()
        );
        assert_eq!(
            sources.len(),
            1,
            "linked plugin must be skipped: {:?}",
            sources.iter().map(|s| &s.dir).collect::<Vec<_>>()
        );
        assert_eq!(sources[0].dir, "good");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn all_four_plugin_files_reject_symlinks_to_outside() {
        let base = std::env::temp_dir().join(format!("adkm-plug-files-{}", std::process::id()));
        let (root, outside) = plugin_fixture(&base);
        for (file, secret) in [
            ("manifest.json", "OUTSIDE_MANIFEST"),
            ("main.js", "OUTSIDE_MAIN_JS"),
            ("styles.css", "OUTSIDE_STYLES"),
            ("data.json", "OUTSIDE_DATA"),
        ] {
            let dir_name = format!("link-{}", file.replace('.', "-"));
            let plugin_dir = root.join(".obsidian/plugins").join(&dir_name);
            fs::create_dir_all(&plugin_dir).unwrap();
            for companion in ["manifest.json", "main.js"] {
                if companion != file {
                    fs::write(plugin_dir.join(companion), r#"{"id":"ok"}"#).unwrap();
                }
            }
            fs::write(outside.join(file), secret).unwrap();
            if !try_symlink(&outside.join(file), &plugin_dir.join(file)) {
                let _ = fs::remove_dir_all(&base);
                return;
            }
        }

        let sources = collect_obsidian_plugins(&state_with_root(&root)).unwrap();
        let joined = sources
            .iter()
            .map(|s| {
                format!(
                    "{}|{}|{}|{:?}|{:?}",
                    s.dir, s.manifest_json, s.main_js, s.styles_css, s.data_json
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        for secret in [
            "OUTSIDE_MANIFEST",
            "OUTSIDE_MAIN_JS",
            "OUTSIDE_STYLES",
            "OUTSIDE_DATA",
        ] {
            assert!(!joined.contains(secret), "leaked {secret}: {joined}");
        }
        let by_dir = |name: &str| sources.iter().find(|s| s.dir == name);
        assert!(
            by_dir("link-manifest").is_none(),
            "linked manifest must skip dir"
        );
        assert!(
            by_dir("link-main").is_none(),
            "linked main.js must skip dir"
        );
        for (name, field) in [("link-styles", "styles_css"), ("link-data", "data_json")] {
            if let Some(source) = by_dir(name) {
                match field {
                    "styles_css" => assert_eq!(source.styles_css, None),
                    "data_json" => assert_eq!(source.data_json, None),
                    _ => unreachable!(),
                }
            }
        }
        assert_eq!(by_dir("good").map(|s| s.main_js.as_str()), Some("GOOD_JS"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn config_dir_listing_does_not_follow_symlinks() {
        let base = std::env::temp_dir().join(format!("adkm-cfg-list-{}", std::process::id()));
        let (root, outside) = plugin_fixture(&base);
        let config_dir = root.join(".obsidian");
        fs::write(config_dir.join("app.json"), "{}").unwrap();
        fs::create_dir_all(outside.join("secret-dir")).unwrap();
        if !try_symlink(&outside.join("secret-dir"), &config_dir.join("linked-dir")) {
            let _ = fs::remove_dir_all(&base);
            return;
        }

        let entries = list_config_dir(&state_with_root(&root), "").unwrap();
        assert!(
            entries.iter().all(|e| e.name != "linked-dir"),
            "symlink entry must not be listed: {:?}",
            entries.iter().map(|e| &e.name).collect::<Vec<_>>()
        );
        assert!(entries.iter().any(|e| e.name == "app.json"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn all_four_plugin_files_go_through_the_vault_gate() {
        // Deterministic regression for #389: does not require OS symlink
        // privileges, but fails if any subfile bypasses the vault gate.
        let base = std::env::temp_dir().join(format!("adkm-plug-gate-{}", std::process::id()));
        let (root, _outside) = plugin_fixture(&base);
        let plugin_dir = root.join(".obsidian/plugins/good");
        fs::write(plugin_dir.join("styles.css"), "GOOD_CSS").unwrap();
        fs::write(plugin_dir.join("data.json"), "GOOD_DATA").unwrap();
        let state = state_with_root(&root);
        let calls = Mutex::new(Vec::<String>::new());
        let sources = collect_obsidian_plugins_with(&state, |s, dir, file| {
            calls.lock().unwrap().push(format!("{dir}/{file}"));
            resolve_obsidian_plugin_file(s, dir, file)
        })
        .unwrap();
        let calls = calls.lock().unwrap().clone();
        for file in ["manifest.json", "main.js", "styles.css", "data.json"] {
            assert!(
                calls.contains(&format!("good/{file}")),
                "{file} bypassed the vault gate: {calls:?}"
            );
        }
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].manifest_json, r#"{"id":"good"}"#);
        assert_eq!(sources[0].main_js, "GOOD_JS");
        assert_eq!(sources[0].styles_css.as_deref(), Some("GOOD_CSS"));
        assert_eq!(sources[0].data_json.as_deref(), Some("GOOD_DATA"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn refused_plugin_file_resolution_never_returns_its_content() {
        // A resolver refusal mirrors resolve_under rejecting a symlink; this
        // verifies the collector's behavior for both required and optional files.
        let base = std::env::temp_dir().join(format!("adkm-plug-refuse-{}", std::process::id()));
        let (root, _outside) = plugin_fixture(&base);
        let plugin_dir = root.join(".obsidian/plugins/good");
        fs::write(plugin_dir.join("styles.css"), "SECRET_STYLES").unwrap();
        fs::write(plugin_dir.join("data.json"), "SECRET_DATA").unwrap();
        let state = state_with_root(&root);
        for (blocked, secret, required) in [
            ("manifest.json", r#"{"id":"good"}"#, true),
            ("main.js", "GOOD_JS", true),
            ("styles.css", "SECRET_STYLES", false),
            ("data.json", "SECRET_DATA", false),
        ] {
            let sources = collect_obsidian_plugins_with(&state, |s, dir, file| {
                if file == blocked {
                    return Err(format!(
                        "refusing symlink/junction in vault path: '{dir}/{file}'"
                    ));
                }
                resolve_obsidian_plugin_file(s, dir, file)
            })
            .unwrap();
            let joined = sources
                .iter()
                .map(|s| {
                    format!(
                        "{}|{}|{}|{:?}|{:?}",
                        s.dir, s.manifest_json, s.main_js, s.styles_css, s.data_json
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            assert!(
                !joined.contains(secret),
                "leaked {secret} when {blocked} was refused: {joined}"
            );
            if required {
                assert!(
                    sources.is_empty(),
                    "plugin with refused {blocked} must be skipped"
                );
            } else {
                assert_eq!(sources.len(), 1);
                let field = if blocked == "styles.css" {
                    sources[0].styles_css.as_deref()
                } else {
                    sources[0].data_json.as_deref()
                };
                assert_eq!(field, None, "refused {blocked} must degrade to None");
            }
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn plugin_file_resolution_rejects_escaping_dir_names() {
        let base = std::env::temp_dir().join(format!("adkm-plug-rel-{}", std::process::id()));
        let (root, _outside) = plugin_fixture(&base);
        let state = state_with_root(&root);
        assert_eq!(
            obsidian_plugin_file_rel("x", "main.js"),
            ".obsidian/plugins/x/main.js"
        );
        assert!(resolve_obsidian_plugin_file(&state, "..", "main.js").is_err());
        assert!(resolve_obsidian_plugin_file(&state, "../outside", "main.js").is_err());
        #[cfg(windows)]
        assert!(resolve_obsidian_plugin_file(&state, "C:/Windows", "main.js").is_err());
        assert!(resolve_obsidian_plugin_file(&state, "good", "main.js").is_ok());
        let _ = fs::remove_dir_all(&base);
    }
}
