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

/// Whether the pending untrusted list actually needs a human's consent.
/// A non-empty list is exactly what the trust prompt is for; an empty list
/// must not be treated as "approved" — otherwise a renderer call could pass
/// `[]` and skip the native dialog entirely.
fn trust_prompt_needs_consent(names: &[String]) -> bool {
    !names.is_empty()
}

/// #40: explicit native confirmation before ANY `.geode/plugins/*.js` from a
/// vault is evaluated. The renderer decides which files are untrusted, but a
/// script in the renderer cannot answer the dialog on the user's behalf.
/// Known trade-off (#117): see "Current trust model and known boundaries" in
/// `docs/SECURITY.md` (dialog is not a backend enforcement gate).
#[tauri::command(async)]
pub(crate) fn plugin_trust_prompt(app: tauri::AppHandle, names: Vec<String>) -> bool {
    if !trust_prompt_needs_consent(&names) {
        // Deny rather than approve: there is nothing to run, so the caller has
        // no reason to treat this as a trust grant.
        return false;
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

    #[test]
    fn empty_pending_list_is_not_an_approval() {
        // The command's guard returns false for an empty list: "nothing to run"
        // must never be treated as a trust grant that bypasses the dialog.
        let empty: Vec<String> = vec![];
        assert!(!trust_prompt_needs_consent(&empty));
    }

    #[test]
    fn non_empty_list_reaches_the_native_dialog() {
        let names = vec!["evil.js".to_string()];
        assert!(trust_prompt_needs_consent(&names));
    }
}
