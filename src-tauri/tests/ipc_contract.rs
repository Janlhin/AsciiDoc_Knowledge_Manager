//! IPC contract lock.
//!
//! Every `#[tauri::command]` in the backend is part of the frontend contract:
//! Tauri derives the invoke key from the function name and the argument names
//! (snake_case becomes camelCase on the JS side). Renaming a command or an
//! argument breaks the renderer without breaking a single unit test, so this
//! test pins them to `contracts/commands.txt`.
//!
//! Types are normalised before comparison (whitespace removed, module paths
//! stripped, `'_` dropped) so moving a function into another module does not
//! show up as a contract change, while an actual type change still does.
//!
//! Regenerate intentionally with:
//!   `$env:UPDATE_CONTRACT=1; cargo test --test ipc_contract`

use std::path::{Path, PathBuf};

/// One command signature: `name(arg:Type,arg:Type)`.
fn parse_commands(src: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut search_from = 0usize;

    while let Some(found) = src[search_from..].find("#[tauri::command") {
        let attr = search_from + found;
        search_from = attr + 1;
        let tail = &src[attr..];
        let Some(fn_pos) = tail.find("fn ") else {
            continue;
        };
        let after_fn = attr + fn_pos + 3;
        let rest = &src[after_fn..];
        let name: String = rest
            .chars()
            .take_while(|c| c.is_alphanumeric() || *c == '_')
            .collect();
        let Some(paren_rel) = rest[name.len()..].find('(') else {
            continue;
        };
        let open = after_fn + name.len() + paren_rel;
        // Walk the parameter list, tracking nesting so `State<'_, T>` does not
        // split on its inner punctuation.
        let mut depth = 0i32;
        let mut end = open;
        for (i, ch) in src[open..].char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = open + i;
                        break;
                    }
                }
                _ => {}
            }
        }
        let params = &src[open + 1..end];
        out.push(format!("{name}({})", normalise_params(params)));
    }
    out
}

fn normalise_params(params: &str) -> String {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut depth = 0i32;
    for ch in params.chars() {
        match ch {
            '<' | '(' | '[' => {
                depth += 1;
                current.push(ch);
            }
            '>' | ')' | ']' => {
                depth -= 1;
                current.push(ch);
            }
            ',' if depth == 0 => {
                out.push(std::mem::take(&mut current));
            }
            _ => current.push(ch),
        }
    }
    if !current.trim().is_empty() {
        out.push(current);
    }
    out.iter()
        .map(|p| normalise_one(p))
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(",")
}

fn normalise_one(param: &str) -> String {
    let param = param.trim();
    let param = param.strip_prefix("mut ").unwrap_or(param);
    let Some((name, ty)) = param.split_once(':') else {
        return param.replace(' ', "");
    };
    format!("{}:{}", name.trim(), normalise_type(ty))
}

/// Reduce a type to its shape: no whitespace, no crate paths, no lifetimes.
/// `tauri::State<'_, WatcherState>` becomes `State<WatcherState>`, which still
/// distinguishes it from `State<VaultState>` while staying stable across
/// renames of the import path.
fn normalise_type(ty: &str) -> String {
    let squashed: String = ty.chars().filter(|c| !c.is_whitespace()).collect();
    let squashed = squashed.replace("'_,", "").replace("'_", "");
    match squashed.split_once('<') {
        None => squashed.rsplit("::").next().unwrap_or_default().to_string(),
        Some((head, rest)) => {
            let inner = rest.strip_suffix('>').unwrap_or(rest);
            let args = split_top_level(inner)
                .iter()
                .map(|arg| normalise_type(arg))
                .collect::<Vec<_>>()
                .join(",");
            let head = head.rsplit("::").next().unwrap_or_default();
            format!("{head}<{args}>")
        }
    }
}

fn split_top_level(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut depth = 0i32;
    for ch in text.chars() {
        match ch {
            '<' | '(' | '[' => {
                depth += 1;
                current.push(ch);
            }
            '>' | ')' | ']' => {
                depth -= 1;
                current.push(ch);
            }
            ',' if depth == 0 => out.push(std::mem::take(&mut current)),
            _ => current.push(ch),
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

fn collect() -> Vec<String> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    walk(&root, &mut files);
    files.sort();
    let mut commands = Vec::new();
    for file in files {
        let src = std::fs::read_to_string(&file).expect("read source");
        commands.extend(parse_commands(&src));
    }
    commands.sort();
    commands
}

#[test]
fn command_names_and_arguments_are_locked() {
    let expected_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("contracts/commands.txt");
    let actual = collect();
    let rendered = format!("{}\n", actual.join("\n"));
    let actual_lines: Vec<&str> = rendered.lines().filter(|l| !l.trim().is_empty()).collect();
    let contract_line_count = if std::env::var("UPDATE_CONTRACT").is_ok() {
        std::fs::write(&expected_path, &rendered).expect("write contract");
        actual_lines.len()
    } else {
        let expected = std::fs::read_to_string(&expected_path)
            .unwrap_or_else(|e| panic!("read {}: {e}", expected_path.display()));
        let expected_lines: Vec<&str> = expected.lines().filter(|l| !l.trim().is_empty()).collect();
        for line in &actual_lines {
            assert!(
                expected_lines.contains(line),
                "command signature not in the contract: {line:?}\n\
                 If this is deliberate, run with UPDATE_CONTRACT=1 and review the diff."
            );
        }
        for line in &expected_lines {
            assert!(
                actual_lines.contains(line),
                "command signature disappeared from the backend: {line:?}"
            );
        }
        expected_lines.len()
    };
    // The count follows the contract file, so UPDATE_CONTRACT can grow the
    // surface without a stale literal failing the same run.
    assert_eq!(
        actual.len(),
        contract_line_count,
        "the backend exposes {} commands but the contract lists {}; review the diff to \
         contracts/commands.txt deliberately.",
        actual.len(),
        contract_line_count
    );
}
