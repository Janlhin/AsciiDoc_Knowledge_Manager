//! T-064 — git transport for the "three remote" backup channel
//! (GitHub / GitLab / Hugging Face datasets).
//!
//! This module owns ONLY the machine-level parts: find the system `git`
//! executable, keep the repository OUTSIDE the vault, and run one bounded git
//! command. URL parsing, the private-repository gate, the fast-forward decision
//! and all user-facing copy live in `src/core/gitBackup.ts`.
//!
//! Safety envelope (added in the same spirit as `security.rs`):
//!   * the git directory must resolve under `<app data>/repos`,
//!   * the work tree must be an existing absolute directory,
//!   * argv is allow-listed (subcommand + no `-c` / `--exec-path` / `-C` …).
//!
//! Together these mean the commands can never become a generic "run git
//! anywhere" primitive.

use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

type CmdResult<T> = Result<T, String>;

/// Keep IPC payloads small even if git is chatty (progress output is unbounded).
const OUTPUT_LIMIT: usize = 64 * 1024;

/// Written into `<git-dir>/info/exclude`. Mirrors the ZIP archive's file rule
/// (`src/core/backup.ts::isBackedUpPath`): `.trash` and dot-path machine state
/// stay out, while `.obsidian` is force-added by the caller after `add -A`.
const EXCLUDE_BODY: &str = "/.trash/\n.*\n";

const ALLOWED_SUBCOMMANDS: &[&str] = &[
    "add",
    "commit",
    "config",
    "diff",
    "fetch",
    "init",
    "ls-files",
    "ls-remote",
    "ls-tree",
    "merge-base",
    "push",
    "rev-parse",
    "status",
];

/// Options that could redirect git away from the prepared repository or run a
/// program of the caller's choosing.
const FORBIDDEN_ARGS: &[&str] = &[
    "-c",
    "-C",
    "--config-env",
    "--git-dir",
    "--work-tree",
    "--exec-path",
    "--namespace",
    "--upload-pack",
    "--receive-pack",
    "--super-prefix",
];

const MAX_LARGE_ENTRIES: usize = 200;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitProbe {
    found: bool,
    path: String,
    version: Option<String>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedRepo {
    git_dir: String,
    work_tree: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitExecResult {
    code: i32,
    stdout: String,
    stderr: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeFile {
    path: String,
    size: u64,
}

struct RawRun {
    code: i32,
    stdout: String,
    stderr: String,
}

fn clip(text: String) -> String {
    if text.len() <= OUTPUT_LIMIT {
        return text;
    }
    let mut cut = OUTPUT_LIMIT;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}…[truncated]", &text[..cut])
}

/// Candidate `git` executables, most specific first. An explicit path from the
/// user wins and is the ONLY candidate (a typo must be reported, not papered
/// over by a fallback).
fn git_candidates(explicit: Option<&str>) -> Vec<String> {
    if let Some(path) = explicit {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            return vec![trimmed.to_string()];
        }
    }
    let mut out = vec!["git".to_string()];
    if cfg!(windows) {
        for var in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Ok(base) = std::env::var(var) {
                let suffix = if var == "LOCALAPPDATA" {
                    "\\Programs\\Git\\cmd\\git.exe"
                } else {
                    "\\Git\\cmd\\git.exe"
                };
                out.push(format!("{base}{suffix}"));
            }
        }
    } else {
        out.push("/usr/bin/git".to_string());
        out.push("/usr/local/bin/git".to_string());
        out.push("/opt/homebrew/bin/git".to_string());
    }
    out
}

/// Run one git invocation, draining stdout/stderr on their own threads so a
/// chatty push can never dead-lock on a full pipe. Killed (hard) at `timeout`.
fn run_capture(bin: &str, args: &[String], timeout: Duration) -> CmdResult<RawRun> {
    let mut child = Command::new(bin)
        .args(args)
        // Never block on an interactive credential prompt: a backup that hangs
        // forever is worse than one that fails with "authentication required".
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS", "")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("launch {bin}: {e}"))?;

    let mut stdout_pipe = child.stdout.take().ok_or("git: no stdout pipe")?;
    let mut stderr_pipe = child.stderr.take().ok_or("git: no stderr pipe")?;
    let out_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buf);
        buf
    });
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buf);
        buf
    });

    let start = Instant::now();
    let status = loop {
        match child.try_wait().map_err(|e| format!("git wait: {e}"))? {
            Some(status) => break status,
            None => {
                if start.elapsed() > timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("git timed out after {}s", timeout.as_secs().max(1)));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    };

    let stdout = out_thread.join().unwrap_or_default();
    let stderr = err_thread.join().unwrap_or_default();
    Ok(RawRun {
        code: status.code().unwrap_or(-1),
        stdout: clip(String::from_utf8_lossy(&stdout).into_owned()),
        stderr: clip(String::from_utf8_lossy(&stderr).into_owned()),
    })
}

fn resolve_git(explicit: Option<&str>) -> CmdResult<String> {
    let mut last_error = String::new();
    for bin in git_candidates(explicit) {
        match run_capture(&bin, &["--version".to_string()], Duration::from_secs(20)) {
            Ok(run) if run.code == 0 => return Ok(bin),
            Ok(run) => last_error = format!("{bin}: exit {}", run.code),
            Err(e) => last_error = e,
        }
    }
    Err(if last_error.is_empty() {
        "git was not found".to_string()
    } else {
        last_error
    })
}

fn validate_remote_id(id: &str) -> CmdResult<()> {
    if id.is_empty() || id.len() > 48 {
        return Err("remote id must be 1–48 characters".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(format!(
            "remote id '{id}' may only contain a-z, 0-9 and '-'"
        ));
    }
    Ok(())
}

fn repos_root(app: &tauri::AppHandle) -> CmdResult<PathBuf> {
    use tauri::Manager;
    let data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let root = data.join("repos");
    fs::create_dir_all(&root).map_err(|e| format!("mkdir {}: {e}", root.display()))?;
    Ok(root)
}

fn absolute_existing_dir(raw: &str, what: &str) -> CmdResult<PathBuf> {
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(format!("{what} must be absolute, got '{raw}'"));
    }
    if !path.is_dir() {
        return Err(format!("{what} is not a directory: {raw}"));
    }
    fs::canonicalize(&path).map_err(|e| format!("resolve {what} {raw}: {e}"))
}

fn validate_args(args: &[String]) -> CmdResult<()> {
    let Some(subcommand) = args.first() else {
        return Err("git argv is empty".into());
    };
    if !ALLOWED_SUBCOMMANDS.contains(&subcommand.as_str()) {
        return Err(format!("git subcommand not allowed: '{subcommand}'"));
    }
    for arg in args {
        let lower = arg.to_ascii_lowercase();
        for bad in FORBIDDEN_ARGS {
            if lower == *bad || lower.starts_with(&format!("{bad}=")) {
                return Err(format!("git argument not allowed: '{arg}'"));
            }
        }
        if arg == ".." || arg.contains("/../") || arg.starts_with("../") || arg.contains("\\..\\") {
            return Err(format!(
                "git argument may not escape the work tree: '{arg}'"
            ));
        }
    }
    Ok(())
}

/// Locate (and if needed create) the repository that mirrors `work_tree`.
/// The repository lives under `<app data>/repos/<id>`; the vault itself only
/// ever has `core.worktree` pointing at it — not a single file is written there.
#[tauri::command(async)]
pub fn git_backup_prepare(
    app: tauri::AppHandle,
    remote_id: String,
    work_tree: String,
    git_path: Option<String>,
) -> CmdResult<PreparedRepo> {
    validate_remote_id(&remote_id)?;
    let tree = absolute_existing_dir(&work_tree, "work tree")?;
    let root = repos_root(&app)?;
    let repo_dir = root.join(&remote_id);
    fs::create_dir_all(&repo_dir).map_err(|e| format!("mkdir {}: {e}", repo_dir.display()))?;
    let git_dir = repo_dir.join(".git");
    let bin = resolve_git(git_path.as_deref())?;

    if !git_dir.is_dir() {
        let init = run_capture(
            &bin,
            &["init".to_string(), repo_dir.to_string_lossy().into_owned()],
            Duration::from_secs(60),
        )?;
        if init.code != 0 {
            let _ = fs::remove_dir_all(&repo_dir);
            return Err(format!("git init failed: {}", init.stderr.trim()));
        }
    }

    let tree_str = tree.to_string_lossy().into_owned();
    let settings = [
        ("core.bare", "false".to_string()),
        ("core.worktree", tree_str.clone()),
        ("core.autocrlf", "false".to_string()),
        ("core.fileMode", "false".to_string()),
        ("core.quotepath", "false".to_string()),
    ];
    for (key, value) in settings {
        let run = run_capture(
            &bin,
            &["config".to_string(), key.to_string(), value],
            Duration::from_secs(30),
        )?;
        if run.code != 0 {
            return Err(format!("git config {key} failed: {}", run.stderr.trim()));
        }
    }

    let info = git_dir.join("info");
    fs::create_dir_all(&info).map_err(|e| format!("mkdir {}: {e}", info.display()))?;
    let exclude = info.join("exclude");
    let current = fs::read_to_string(&exclude).unwrap_or_default();
    if current != EXCLUDE_BODY {
        fs::write(&exclude, EXCLUDE_BODY).map_err(|e| format!("write exclude: {e}"))?;
    }

    Ok(PreparedRepo {
        git_dir: git_dir.to_string_lossy().into_owned(),
        work_tree: tree_str,
    })
}

/// One git invocation against the prepared repository. `auth_header` is passed
/// as `-c http.extraHeader=Authorization: …` so the token lives in the process
/// environment only — never in the remote URL, never in `.git/config`.
#[tauri::command(async)]
pub fn git_backup_exec(
    app: tauri::AppHandle,
    git_path: Option<String>,
    git_dir: String,
    work_tree: String,
    args: Vec<String>,
    auth_header: Option<String>,
    timeout_secs: Option<u64>,
) -> CmdResult<GitExecResult> {
    validate_args(&args)?;
    let tree = absolute_existing_dir(&work_tree, "work tree")?;
    let root = repos_root(&app)?;
    let root_real = fs::canonicalize(&root).unwrap_or(root);
    let git_dir_path = PathBuf::from(&git_dir);
    let git_dir_real = fs::canonicalize(&git_dir_path)
        .map_err(|e| format!("resolve git dir '{}': {e}", git_dir_path.display()))?;
    if !git_dir_real.starts_with(&root_real) {
        return Err("git dir is not inside the app-data repos directory".into());
    }
    if !git_dir_real.join("HEAD").is_file() {
        return Err("git dir is not an initialized repository".into());
    }

    let bin = resolve_git(git_path.as_deref())?;
    let tree_str = tree.to_string_lossy().into_owned();
    let mut argv: Vec<String> = vec![
        "--git-dir".into(),
        git_dir_real.to_string_lossy().into_owned(),
        "--work-tree".into(),
        tree_str.clone(),
    ];
    let overrides: Vec<(String, String)> = vec![
        ("core.quotepath".into(), "false".into()),
        // Scoped to this single invocation: the repository is one we created.
        ("safe.directory".into(), "*".into()),
        // Never let a credential helper persist a token on disk.
        ("credential.helper".into(), String::new()),
        ("user.name".into(), "ADKM Backup".into()),
        ("user.email".into(), "adkm-backup@localhost".into()),
    ];
    for (key, value) in overrides {
        argv.push("-c".into());
        argv.push(format!("{key}={value}"));
    }
    if let Some(header) = auth_header
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
    {
        if header.contains('\n') || header.contains('\r') {
            return Err("auth header must not contain line breaks".into());
        }
        argv.push("-c".into());
        argv.push(format!("http.extraHeader=Authorization: {header}"));
    }
    argv.extend(args);

    let timeout = Duration::from_secs(timeout_secs.unwrap_or(300).clamp(10, 1800));
    let run = run_capture(&bin, &argv, timeout)?;
    Ok(GitExecResult {
        code: run.code,
        stdout: run.stdout,
        stderr: run.stderr,
    })
}

/// Files at or above `threshold_bytes` in the work tree — what the UI lists
/// before the first push. Mirrors the backup file rule: `.trash` and dot-path
/// machine state are skipped, `.obsidian` is included.
#[tauri::command(async)]
pub fn git_backup_scan_large(work_tree: String, threshold_bytes: u64) -> CmdResult<Vec<LargeFile>> {
    let root = absolute_existing_dir(&work_tree, "work tree")?;
    let mut out: Vec<LargeFile> = Vec::new();
    let mut stack: Vec<PathBuf> = vec![root.clone()];

    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            // file_type() does not follow symlinks: a link loop cannot hang us.
            let file_type = match entry.file_type() {
                Ok(kind) => kind,
                Err(_) => continue,
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                if name.starts_with('.') && name != ".obsidian" {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let size = match entry.metadata() {
                Ok(meta) => meta.len(),
                Err(_) => continue,
            };
            if size < threshold_bytes {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(&root) {
                out.push(LargeFile {
                    path: rel.to_string_lossy().replace('\\', "/"),
                    size,
                });
            }
            if out.len() >= MAX_LARGE_ENTRIES {
                break;
            }
        }
    }

    out.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.path.cmp(&b.path)));
    Ok(out)
}

/// Does a usable `git` exist? Never an error: "not installed" is a normal
/// answer the UI turns into "install Git / point at git.exe".
#[tauri::command(async)]
pub fn git_backup_probe(git_path: Option<String>) -> GitProbe {
    let explicit = git_path.as_deref();
    let mut last_error: Option<String> = None;
    for bin in git_candidates(explicit) {
        match run_capture(&bin, &["--version".to_string()], Duration::from_secs(20)) {
            Ok(run) if run.code == 0 => {
                return GitProbe {
                    found: true,
                    path: bin,
                    version: Some(run.stdout.trim().to_string()),
                    error: None,
                };
            }
            Ok(run) => last_error = Some(format!("{bin}: exit {}", run.code)),
            Err(e) => last_error = Some(e),
        }
    }
    GitProbe {
        found: false,
        path: String::new(),
        version: None,
        error: last_error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strs(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn argv_allow_list_blocks_redirects() {
        assert!(validate_args(&strs(&["push", "https://x/y.git", "HEAD:refs/heads/main"])).is_ok());
        assert!(validate_args(&strs(&["add", "-A"])).is_ok());
        assert!(validate_args(&strs(&["-c", "core.pager=calc.exe", "push"])).is_err());
        assert!(validate_args(&strs(&["status", "--exec-path=/tmp"])).is_err());
        assert!(validate_args(&strs(&["--work-tree=/etc", "add"])).is_err());
        assert!(validate_args(&strs(&["daemon"])).is_err());
        assert!(validate_args(&strs(&["add", "../outside"])).is_err());
        assert!(validate_args(&[]).is_err());
    }

    #[test]
    fn remote_ids_are_constrained() {
        assert!(validate_remote_id("github").is_ok());
        assert!(validate_remote_id("huggingface").is_ok());
        assert!(validate_remote_id("").is_err());
        assert!(validate_remote_id("../../etc").is_err());
        assert!(validate_remote_id("GitHub").is_err());
        assert!(validate_remote_id("a/b").is_err());
    }

    #[test]
    fn exclude_file_keeps_dot_state_out_but_adds_config_by_force() {
        assert!(EXCLUDE_BODY.contains("/.trash/"));
        assert!(EXCLUDE_BODY.contains(".*"));
        // `.obsidian` is not excluded by name here on purpose: it is force-added.
        assert!(!EXCLUDE_BODY.contains("!.obsidian"));
    }

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "adkm-git-scan-{}-{}-{}",
                tag,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            fs::create_dir_all(&path).expect("fresh fixture");
            Fixture(path)
        }

        fn file(&self, rel: &str, bytes: usize) {
            let path = self.0.join(rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(path, vec![b'x'; bytes]).unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn scan_reports_big_files_and_skips_dot_state() {
        let fixture = Fixture::new("scan");
        fixture.file("notes/big.adoc", 2048);
        fixture.file("notes/small.adoc", 8);
        fixture.file(".obsidian/plugins/heavy/main.js", 4096);
        fixture.file(".trash/old.adoc", 4096);
        fixture.file(".hidden/cache.bin", 4096);

        let found =
            git_backup_scan_large(fixture.0.to_string_lossy().into_owned(), 1024).expect("scan");
        let paths: Vec<&str> = found.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"notes/big.adoc"));
        assert!(paths.contains(&".obsidian/plugins/heavy/main.js"));
        assert!(!paths.contains(&"notes/small.adoc"));
        assert!(!paths.iter().any(|p| p.starts_with(".trash/")));
        assert!(!paths.iter().any(|p| p.starts_with(".hidden/")));
        // Biggest first.
        assert_eq!(found[0].size, 4096);
    }

    #[test]
    fn scan_requires_an_absolute_directory() {
        assert!(git_backup_scan_large("relative/path".into(), 1).is_err());
    }
}
