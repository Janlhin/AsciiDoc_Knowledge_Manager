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

/// Byte length of a Rust string / raw-string / char literal beginning at
/// `start`, or `None` when the position does not start a literal. Keeping
/// literals intact while blanking the rest lets `"//"` inside a string survive
/// comment stripping and `"}"` inside a string survive brace matching.
fn literal_len(src: &str, start: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let raw_at = if bytes[start..].starts_with(b"br") {
        Some(start + 2)
    } else if bytes[start] == b'r' {
        Some(start + 1)
    } else {
        None
    };
    if let Some(p) = raw_at {
        let mut hashes = 0usize;
        while bytes.get(p + hashes) == Some(&b'#') {
            hashes += 1;
        }
        if bytes.get(p + hashes) != Some(&b'"') {
            return None; // identifier such as `read`, not a raw string
        }
        let mut q = p + hashes + 1;
        while q < bytes.len() {
            if bytes[q] == b'"' {
                let mut closing = 0usize;
                while closing < hashes && bytes.get(q + 1 + closing) == Some(&b'#') {
                    closing += 1;
                }
                if closing == hashes {
                    return Some(q + 1 + hashes - start);
                }
            }
            q += 1;
        }
        return None;
    }
    let quote = if bytes[start] == b'b' && bytes.get(start + 1) == Some(&b'"') {
        start + 1
    } else if bytes[start] == b'"' {
        start
    } else {
        // Char literal only: lifetimes like `'a` / `'static` are not literals.
        if bytes[start] == b'\'' {
            let mut p = start + 1;
            if bytes.get(p) == Some(&b'\\') {
                p += 2;
            } else if p < bytes.len() {
                p += src[p..].chars().next().map_or(0, char::len_utf8);
            }
            if bytes.get(p) == Some(&b'\'') {
                return Some(p + 1 - start);
            }
        }
        return None;
    };
    let mut p = quote + 1;
    while p < bytes.len() {
        match bytes[p] {
            b'\\' => p += 2,
            b'"' => return Some(p + 1 - start),
            _ => p += 1,
        }
    }
    None
}

/// Matching close delimiter for an opening `(` or `{`, skipping literals.
fn matching_close(code: &str, open: usize, opening: u8, closing: u8) -> usize {
    let bytes = code.as_bytes();
    let mut depth = 0i32;
    let mut i = open;
    while i < bytes.len() {
        if matches!(bytes[i], b'r' | b'b' | b'"' | b'\'') {
            if let Some(len) = literal_len(code, i) {
                i += len;
                continue;
            }
        }
        if bytes[i] == opening {
            depth += 1;
        } else if bytes[i] == closing {
            depth -= 1;
            if depth == 0 {
                return i + 1;
            }
        }
        i += 1;
    }
    code.len()
}

/// Blank `out[start..end]` with spaces at character boundaries so multi-byte
/// UTF-8 characters are never split mid-sequence. Each character's bytes are
/// replaced by the same number of spaces, preserving offsets and byte layout.
fn blank_range(code: &str, out: &mut [u8], start: usize, end: usize) {
    let mut i = start;
    while i < end {
        let len = code[i..].chars().next().map_or(0, |ch| ch.len_utf8());
        if len == 0 {
            break;
        }
        out[i..i + len].fill(b' ');
        i += len;
    }
}

/// Replace comments with spaces, preserving byte layout and string literals.
fn blank_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = bytes.to_vec();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"//") {
            let mut end = i + 2;
            while end < bytes.len() && bytes[end] != b'\n' {
                end += 1;
            }
            blank_range(src, &mut out, i, end);
            i = end;
            continue;
        }
        if bytes[i..].starts_with(b"/*") {
            let mut depth = 1usize;
            let mut end = i + 2;
            while end < bytes.len() && depth > 0 {
                if bytes[end..].starts_with(b"/*") {
                    depth += 1;
                    end += 2;
                } else if bytes[end..].starts_with(b"*/") {
                    depth -= 1;
                    end += 2;
                } else {
                    end += 1;
                }
            }
            blank_range(src, &mut out, i, end);
            i = end;
            continue;
        }
        if matches!(bytes[i], b'r' | b'b' | b'"' | b'\'') {
            if let Some(len) = literal_len(src, i) {
                i += len;
                continue;
            }
        }
        i += 1;
    }
    String::from_utf8(out).expect("blanking comments keeps UTF-8 valid")
}

/// Blank `#[cfg(test)]` items so unit-test assertions cannot stand in for real
/// backend error strings.
fn blank_cfg_test(code: &str) -> String {
    let bytes = code.as_bytes();
    let mut out = bytes.to_vec();
    let mut from = 0usize;
    while let Some(rel) = code[from..].find("#[cfg(") {
        let attr_start = from + rel;
        let Some(attr_end_rel) = code[attr_start..].find(']') else {
            break;
        };
        let attr_end = attr_start + attr_end_rel + 1;
        if code[attr_start..attr_end].contains("test") {
            let mut p = attr_end;
            loop {
                while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                    p += 1;
                }
                if code[p..].starts_with("#[") {
                    p += code[p..].find(']').map_or(1, |d| d + 1);
                    continue;
                }
                break;
            }
            let end = if let Some(brace_rel) = code[p..].find('{') {
                matching_close(code, p + brace_rel, b'{', b'}')
            } else if let Some(semi_rel) = code[p..].find(';') {
                p + semi_rel + 1
            } else {
                attr_end
            };
            blank_range(code, &mut out, attr_start, end);
            from = end;
        } else {
            from = attr_end;
        }
    }
    String::from_utf8(out).expect("blanking test items keeps UTF-8 valid")
}

/// Blank local-only logging macros (`eprintln!`, `log::info!`, ...) so log text
/// cannot be mistaken for an IPC error message.
fn blank_logging_macros(code: &str) -> String {
    const LOG_MACROS: &[&str] = &[
        "eprintln", "eprint", "println", "print", "dbg", "trace", "debug", "info", "warn", "error",
    ];
    let mut out = code.as_bytes().to_vec();
    let mut from = 0usize;
    while let Some(rel) = code[from..].find("!(") {
        let bang = from + rel;
        let mut start = bang;
        while start > 0 {
            let b = code.as_bytes()[start - 1];
            if b.is_ascii_alphanumeric() || b == b'_' || b == b':' {
                start -= 1;
            } else {
                break;
            }
        }
        let path = &code[start..bang];
        let name = path.rsplit("::").next().unwrap_or_default();
        if path.contains("log::")
            || path.contains("tracing::")
            || LOG_MACROS.contains(&name)
        {
            let end = matching_close(code, bang + 1, b'(', b')');
            blank_range(code, &mut out, start, end);
            from = end;
        } else {
            from = bang + 1;
        }
    }
    String::from_utf8(out).expect("blanking log macros keeps UTF-8 valid")
}

/// String literals from real error-construction sites only: `Err(...)`,
/// `.map_err(...)`, `io_error_message(...)`, `anyhow!/bail!`, `const ERR_*`
/// prefixes and helpers returning `&'static str` (e.g. `io_error_category`).
/// Comments, logs and `#[cfg(test)]` code are excluded (#466).
fn error_literals(src: &str) -> Vec<String> {
    let code = blank_logging_macros(&blank_cfg_test(&blank_comments(src)));
    let mut regions: Vec<(usize, usize)> = Vec::new();
    for anchor in [
        "Err(",
        "map_err(",
        "io_error_message(",
        "anyhow!(",
        "bail!(",
    ] {
        let mut from = 0usize;
        while let Some(rel) = code[from..].find(anchor) {
            let start = from + rel;
            let open = start + anchor.len() - 1;
            let end = matching_close(&code, open, b'(', b')');
            regions.push((start, end));
            from = open + 1;
        }
    }
    let mut from = 0usize;
    while let Some(rel) = code[from..].find("const ERR_") {
        let start = from + rel;
        let end = code[start..]
            .find(';')
            .map_or(code.len(), |d| start + d + 1);
        regions.push((start, end));
        from = start + 1;
    }
    for (start, _) in code.match_indices("fn ") {
        let Some(body_rel) = code[start..].find('{') else {
            continue;
        };
        let body = start + body_rel;
        let header = &code[start..body];
        if header.contains("->")
            && (header.contains("&'static str") || header.contains("&str"))
        {
            let end = matching_close(&code, body, b'{', b'}');
            regions.push((body, end));
        }
    }
    regions.sort_by_key(|(start, _)| *start);
    let mut literals = Vec::new();
    let mut cursor = 0usize;
    let bytes = code.as_bytes();
    for (start, end) in regions {
        if end <= cursor {
            continue;
        }
        let mut i = start.max(cursor);
        while i < end {
            if matches!(bytes[i], b'r' | b'b' | b'"') {
                if let Some(len) = literal_len(&code, i) {
                    if i + len <= end {
                        literals.push(code[i..i + len].to_string());
                    }
                    i += len;
                    continue;
                }
            }
            i += 1;
        }
        cursor = end;
    }
    literals
}

#[test]
fn error_literals_ignore_comments_logs_and_tests() {
    let src = r#"
        // no vault is open
        /// read <path>: invalid UTF-8
        /* permission denied */
        fn f() -> Result<(), String> {
            eprintln!("[security state] app data dir: {e}");
            Err("some other failure".into())
        }
        #[cfg(test)]
        mod tests {
            #[test]
            fn t() {
                assert_eq!(msg, "cannot trash the vault root");
            }
        }
    "#;
    let literals = error_literals(src).join("\n");
    for decoy in [
        "no vault is open",
        "invalid UTF-8",
        "permission denied",
        "security state",
        "app data dir",
        "cannot trash the vault root",
    ] {
        assert!(
            !literals.contains(decoy),
            "non-error text {decoy:?} must not satisfy the prefix guard"
        );
    }
    assert!(literals.contains("some other failure"));
}

#[test]
fn blank_helpers_keep_non_ascii_text_valid_utf8() {
    let line_comment = "// 中文注释：no vault is open\nfn f() -> Result<(), String> { Ok(()) }\n";
    let blanked = blank_comments(line_comment);
    assert!(String::from_utf8(blanked.into_bytes()).is_ok());
    assert!(!blanked.contains("中文注释"));

    let cfg_test = "#[cfg(test)]\nmod tests {\n    // 中文用例\n    fn t() {}\n}\n";
    let blanked = blank_cfg_test(cfg_test);
    assert!(String::from_utf8(blanked.into_bytes()).is_ok());

    let logs = "fn h() { eprintln!(\"日志：{e}\"); }\n";
    let blanked = blank_logging_macros(logs);
    assert!(String::from_utf8(blanked.into_bytes()).is_ok());
}

#[test]
fn error_literals_collect_real_error_constructions() {
    let src = r#"
        const ERR_NO_VAULT_OPEN: &str = "no vault is open";
        fn category() -> &'static str { "not found" }
        fn f() -> Result<(), String> {
            io_error_message("read security state", &e);
            println!("read security state: log only");
            something().map_err(|e| format!("read {path}: invalid UTF-8"))?;
            something().map_err(|e| {
                eprintln!("app data dir: {e}");
                "app data dir: unavailable".to_string()
            })?;
            Err("cannot delete the vault root".into())
        }
    "#;
    let literals = error_literals(src).join("\n");
    for real in [
        "no vault is open",
        "not found",
        "read security state",
        "invalid UTF-8",
        "app data dir: unavailable",
        "cannot delete the vault root",
    ] {
        assert!(
            literals.contains(real),
            "missing real error literal {real:?}"
        );
    }
}

/// #118 (方案 B): the renderer may only depend on prefixes catalogued in
/// `docs/IPC-ERROR-CONTRACT.adoc`. Pin the load-bearing prefixes here so a
/// backend wording change cannot silently break a documented contract.
#[test]
fn error_prefix_dictionary_covers_contractual_prefixes() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let doc = std::fs::read_to_string(root.join("../docs/IPC-ERROR-CONTRACT.adoc"))
        .expect("read docs/IPC-ERROR-CONTRACT.adoc");
    let mut files = Vec::new();
    walk(&root.join("src"), &mut files);
    let mut backend = Vec::new();
    for file in files {
        let src = std::fs::read_to_string(&file).expect("read Rust source");
        backend.extend(error_literals(&src));
    }
    let backend = backend.join("\n");

    let prefixes = [
        "no vault is open",
        "vault state poisoned",
        "security state",
        "read security state",
        "write security state",
        "app data dir",
        "mkdir app data",
        "not found",
        "permission denied",
        "already exists",
        "invalid input",
        "invalid UTF-8",
        "vault folder not found or not accessible",
        "vault is not in the trusted vault list",
        "cannot delete the vault root",
        "cannot trash the vault root",
        "export destination already exists",
    ];
    for prefix in prefixes {
        assert!(
            doc.contains(prefix),
            "contractual prefix {prefix:?} is missing from docs/IPC-ERROR-CONTRACT.adoc"
        );
        assert!(
            backend.contains(prefix),
            "documented prefix {prefix:?} no longer exists in a Rust backend error construction"
        );
    }
}

/// #118: `vault_boot` and `vault_current` must report state corruption as an
/// explicit `CmdResult<Option<String>>` error, never as `Ok(None)`.
#[test]
fn vault_boot_and_current_have_explicit_error_signatures() {
    let src = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/commands/vault_open.rs"),
    )
    .expect("read vault_open.rs");
    assert!(
        src.contains("pub(crate) fn vault_boot("),
        "vault_boot moved; review this contract test"
    );
    assert!(
        src.contains("pub(crate) fn vault_current(state: tauri::State<'_, VaultState>) -> CmdResult<Option<String>>"),
        "vault_current must return CmdResult<Option<String>>"
    );
    assert!(
        !src.contains(".ok()?"),
        "vault_open.rs must not silently swallow lock errors via `.ok()?`"
    );
    assert!(
        !src.contains("load_security_state(&app).ok()"),
        "vault_boot must not swallow a corrupt trusted-vault file"
    );
}

/// #417: `Option<()>` serializes both `Some(())` and `None` as JSON `null`,
/// so a successful desktop save is indistinguishable from a dismissed dialog.
/// `export_save_text` must return `CmdResult<Option<String>>` (saved path vs
/// `None` on cancel).
#[test]
fn export_save_text_distinguishes_saved_path_from_cancel() {
    let src = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/commands/export.rs"),
    )
    .expect("read export.rs");
    assert!(
        src.contains("pub(crate) fn export_save_text("),
        "export_save_text moved; review this contract test"
    );
    assert!(
        src.contains(") -> CmdResult<Option<String>> {"),
        "export_save_text must return CmdResult<Option<String>> so success is not JSON null"
    );
    assert!(
        !src.contains("CmdResult<Option<()>>"),
        "Option<()> serializes success and cancel identically as null"
    );
}
