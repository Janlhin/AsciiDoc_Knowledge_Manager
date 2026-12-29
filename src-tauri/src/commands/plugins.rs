//! Obsidian compatibility surface: installed plugin bundles and the `.obsidian`
//! config directory the editor reads.

use std::fs;
use std::path::Path;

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

/// Whether the pending untrusted list actually needs a human's consent.
/// A non-empty list is exactly what the trust prompt is for; an empty list
/// must not be treated as "approved" — otherwise a renderer call could pass
/// `[]` and skip the native dialog entirely.
fn trust_prompt_needs_consent(names: &[String]) -> bool {
    !names.is_empty()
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
/// "Yes" click will approve, with no truncation or hidden entries.
fn trust_prompt_message(batch: &[String]) -> String {
    let list = batch
        .iter()
        .map(|n| format!("• {n}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "This vault contains executable JavaScript plugins:\n{list}\n\nOpening a vault does not run them. Allow ADKM to run these scripts? You can disable them later in Settings → Plugins."
    )
}

/// Backend enforcement gate for plugin trust, independent of any GUI so the
/// batching, denial and persistence rules are unit-testable. `confirm` shows
/// one batch at a time; `persist` records that batch and returns false when the
/// write failed. Denial or a failed write stops the loop; earlier confirmed
/// batches remain recorded because that is what the user actually approved.
fn run_trust_gate<C, P>(
    names: &[String],
    approved: &[String],
    mut confirm: C,
    mut persist: P,
) -> (bool, Vec<Vec<String>>)
where
    C: FnMut(&[String]) -> bool,
    P: FnMut(&[String]) -> bool,
{
    if !trust_prompt_needs_consent(names) {
        // Deny rather than approve: there is nothing to run, so the caller has
        // no reason to treat this as a trust grant.
        return (false, Vec::new());
    }
    let pending = filter_unapproved(names, approved);
    if pending.is_empty() {
        return (true, Vec::new());
    }
    let mut confirmed = Vec::new();
    for batch in partition_trust_batches(&pending, MAX_TRUST_BATCH) {
        if !confirm(&batch) {
            return (false, confirmed);
        }
        if !persist(&batch) {
            // A failed write is never an approval; do not show later batches.
            return (false, confirmed);
        }
        confirmed.push(batch);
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
            // Re-read the state file after each dialog: an approval granted by
            // another command is never shown a second time, and the dialog
            // lists only what is still pending right before it is shown.
            let still_pending = match load_security_state(&app) {
                Ok(current) => filter_unapproved(batch, &current.approved_plugins),
                Err(e) => {
                    eprintln!("[plugin trust] load security state: {e}");
                    return false;
                }
            };
            if still_pending.is_empty() {
                return true;
            }
            native_confirm(
                &app,
                "Untrusted vault plugins",
                &trust_prompt_message(&still_pending),
            )
        },
        |batch| {
            // Single RMW lock across load+edit+save; never held across a dialog.
            update_security_state(&app, |saved| {
                for name in batch {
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
    let abs = state.resolve_config(&path)?;
    if !abs.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let entries =
        fs::read_dir(&abs).map_err(|e| io_error_message(&format!("read_dir {path}"), &e))?;
    for entry in entries {
        let entry = entry.map_err(|e| io_error_message(&format!("entry {path}"), &e))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_dir = entry.metadata().map(|m| m.is_dir()).unwrap_or(false);
        out.push(ConfigDirEntry { name, is_dir });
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
            |_| {
                confirm_calls += 1;
                true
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
            |_| {
                confirm_calls += 1;
                true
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
                true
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
            |_| {
                confirm_calls += 1;
                true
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
                true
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
                shown_batches.len() != 2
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
                true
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
            |_| {
                shown += 1;
                true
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
        let (ok, confirmed) = run_trust_gate(
            &names,
            &["__proto__".to_string()],
            |_| true,
            |batch| store.persist(batch),
        );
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
}
