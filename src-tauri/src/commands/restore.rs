//! Restore sessions: picking the target directory, pre-write conflict probe,
//! the mandatory native confirmation, and the create-only write-back.
//!
//! The renderer never passes an absolute restore target. A session is created
//! only after a native folder pick; every later call names the session token.
//! Existing files are never overwritten: a hit is counted as `skipped`, and
//! the finish command returns a readable written/skipped summary.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use tauri_plugin_dialog::DialogExt;

use super::*;

/// How many conflicting names the probe reports back for preview; the full
/// count is still returned separately.
const PROBE_PREVIEW_LIMIT: usize = 20;

/// Idle lifetime of an open restore session. A session older than this is
/// dropped on the next lookup or creation; no timer thread reaps them in the
/// background.
const RESTORE_SESSION_TTL: Duration = Duration::from_secs(30 * 60);

/// Hard cap on live restore sessions. Past this size, the oldest session is
/// evicted when a new one is created, so a stuck flow cannot grow the map
/// without bound.
const MAX_RESTORE_SESSIONS: usize = 32;

static RESTORE_SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) struct RestoreSession {
    root: PathBuf,
    confirmed: bool,
    written: u64,
    skipped: u64,
    created: Instant,
    /// Monotone order used only to pick the oldest session at the cap;
    /// `Instant` resolution is too coarse for that in a tight test loop.
    seq: u64,
}

impl RestoreSession {
    fn is_expired(&self, now: Instant, ttl: Duration) -> bool {
        now.duration_since(self.created) > ttl
    }
}

/// Active restore sessions: opaque token → session state.
#[derive(Default)]
pub(crate) struct RestoreSessions(pub(crate) Mutex<HashMap<String, RestoreSession>>);

impl RestoreSessions {
    fn lock(&self) -> CmdResult<MutexGuard<'_, HashMap<String, RestoreSession>>> {
        self.0
            .lock()
            .map_err(|_| "restore sessions poisoned".to_string())
    }

    fn create(&self, root: PathBuf) -> CmdResult<String> {
        let seq = RESTORE_SEQ.fetch_add(1, Ordering::Relaxed);
        let token = format!(
            "restore-{}-{}-{seq}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_nanos()
        );
        let mut guard = self.lock()?;
        // Sweep already-expired sessions before counting against the cap.
        let now = Instant::now();
        guard.retain(|_, session| !session.is_expired(now, RESTORE_SESSION_TTL));
        if guard.len() >= MAX_RESTORE_SESSIONS {
            let oldest = guard
                .values()
                .min_by_key(|session| session.seq)
                .map(|session| session.seq);
            if let Some(oldest) = oldest {
                guard.retain(|_, session| session.seq != oldest);
            }
        }
        guard.insert(
            token.clone(),
            RestoreSession {
                root,
                confirmed: false,
                written: 0,
                skipped: 0,
                created: Instant::now(),
                seq,
            },
        );
        Ok(token)
    }

    /// Look up a session entry from a held lock guard. Expired sessions are
    /// rejected and removed on the way out.
    fn lookup<'a>(
        guard: &'a mut MutexGuard<'_, HashMap<String, RestoreSession>>,
        session: &str,
    ) -> CmdResult<&'a mut RestoreSession> {
        let expired = guard
            .get(session)
            .map(|entry| entry.is_expired(Instant::now(), RESTORE_SESSION_TTL))
            .unwrap_or(false);
        if expired {
            guard.remove(session);
        }
        guard
            .get_mut(session)
            .ok_or_else(|| "unknown or expired restore session".to_string())
    }
}

/// A granted restore directory: opaque token for later calls, display path for
/// the UI.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreDirGrant {
    pub(crate) token: String,
    pub(crate) dir: String,
}

/// Pre-write conflict probe result.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreProbe {
    /// First up to `PROBE_PREVIEW_LIMIT` conflicting relative paths.
    pub(crate) conflicts: Vec<String>,
    /// Total number of entries that already exist at the target.
    pub(crate) conflict_count: usize,
    /// Entries that would be written fresh.
    pub(crate) new_count: usize,
}

/// Per-file write outcome: `"written"` (fresh) or `"skipped"` (already existed).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreWriteOutcome {
    pub(crate) status: String,
}

/// End-of-restore summary.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreSummary {
    pub(crate) written: u64,
    pub(crate) skipped: u64,
}

/// Native folder picker for the restore target. A script in the renderer can
/// invoke this command, but it cannot choose the directory without the user
/// picking it in the OS dialog. `Ok(None)` means the pick was cancelled.
#[tauri::command(async)]
pub(crate) fn restore_pick_dir(
    app: tauri::AppHandle,
    state: tauri::State<'_, RestoreSessions>,
    current: Option<String>,
) -> CmdResult<Option<RestoreDirGrant>> {
    let mut builder = app.dialog().file().set_title("Restore backup into folder");
    if let Some(current) = current.as_deref() {
        if let Ok(cur) = fs::canonicalize(Path::new(current)) {
            builder = builder.set_directory(cur);
        }
    }
    let Some(picked) = builder.blocking_pick_folder() else {
        return Ok(None);
    };
    let picked = picked.into_path().map_err(|e| {
        eprintln!("[restore] folder dialog invalid path: {e}");
        "folder dialog returned an invalid path".to_string()
    })?;
    let root = fs::canonicalize(&picked).map_err(|e| io_error_message("restore folder", &e))?;
    if !root.is_dir() {
        return Err("restore folder is not a directory".into());
    }
    let root = PathBuf::from(strip_verbatim(&root.to_string_lossy()));
    let token = state.create(root.clone())?;
    Ok(Some(RestoreDirGrant {
        token,
        dir: root.to_string_lossy().into_owned(),
    }))
}

/// Probe which of the candidate entries already exist under the restore target,
/// before anything is written. Traversal and absolute entries are refused.
#[tauri::command(async)]
pub(crate) fn restore_probe(
    state: tauri::State<'_, RestoreSessions>,
    session: String,
    rel_paths: Vec<String>,
) -> CmdResult<RestoreProbe> {
    let mut guard = state.lock()?;
    let entry = RestoreSessions::lookup(&mut guard, &session)?;
    let root = entry.root.clone();
    let mut conflicts = Vec::new();
    let mut conflict_count = 0usize;
    for rel in &rel_paths {
        let target = resolve_under(&root, rel)?;
        if target.exists() {
            conflict_count += 1;
            if conflicts.len() < PROBE_PREVIEW_LIMIT {
                conflicts.push(rel.clone());
            }
        }
    }
    Ok(RestoreProbe {
        conflicts,
        conflict_count,
        new_count: rel_paths.len().saturating_sub(conflict_count),
    })
}

/// Native confirmation text for restoring entries into a target directory.
fn restore_confirm_message(total: usize, dir: &str) -> String {
    format!(
        "ADKM is about to restore {total} file(s) into:\n{dir}\n\nExisting files will NOT be overwritten. Allow?"
    )
}

/// Mandatory native confirmation gate: shows the target directory and the
/// entry count, and only then marks the session confirmed.
#[tauri::command(async)]
pub(crate) fn restore_confirm(
    app: tauri::AppHandle,
    state: tauri::State<'_, RestoreSessions>,
    session: String,
    total: usize,
) -> CmdResult<bool> {
    run_restore_confirm(&state, &session, total, |message| {
        native_confirm(&app, "Confirm restore", message)
    })
}

/// Injectable confirmation gate so the lock discipline and session
/// revalidation can be tested without an OS dialog.
fn run_restore_confirm<C>(
    state: &RestoreSessions,
    session: &str,
    total: usize,
    confirm: C,
) -> CmdResult<bool>
where
    C: FnOnce(&str) -> bool,
{
    // Read the target and release the lock before the OS dialog: dialogs can
    // stay open for seconds, and no lock may cross a user decision.
    let root = {
        let mut guard = state.lock()?;
        RestoreSessions::lookup(&mut guard, session)?.root.clone()
    };
    let dir = root.to_string_lossy();
    let ok = confirm(&restore_confirm_message(total, &dir));
    let mut guard = state.lock()?;
    if ok {
        // Revalidate on the way back: the session may have expired or been
        // removed while the dialog was open.
        RestoreSessions::lookup(&mut guard, session)?.confirmed = true;
    } else {
        // The user declined the native dialog: release the session right away
        // instead of letting it linger until TTL eviction.
        guard.remove(session);
    }
    Ok(ok)
}

/// Restore one entry. Refused before the session is confirmed. An existing
/// target is counted as skipped instead of overwritten; create-only publish
/// still backs the race between probe and write.
#[tauri::command(async)]
pub(crate) fn restore_write_file(
    state: tauri::State<'_, RestoreSessions>,
    session: String,
    rel_path: String,
    data: String,
) -> CmdResult<RestoreWriteOutcome> {
    let mut guard = state.lock()?;
    let entry = RestoreSessions::lookup(&mut guard, &session)?;
    if !entry.confirmed {
        return Err("restore_write_file: restore session has not been confirmed".into());
    }
    let root = entry.root.clone();
    let target = resolve_under(&root, &rel_path)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("restore_write_file: bad base64: {e}"))?;
    if target.exists() {
        entry.skipped += 1;
        return Ok(RestoreWriteOutcome {
            status: "skipped".into(),
        });
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| io_error_message(&format!("restore mkdir {rel_path}"), &e))?;
    }
    // Create-only through the shared staged publish: a private temp per call,
    // synced and length-checked, then published without replacing anything.
    write_new(&target, &bytes)
        .map_err(|e| io_error_message(&format!("restore_write_file {rel_path}"), &e))?;
    entry.written += 1;
    Ok(RestoreWriteOutcome {
        status: "written".into(),
    })
}

/// Close the session and return the written/skipped tally.
#[tauri::command(async)]
pub(crate) fn restore_finish(
    state: tauri::State<'_, RestoreSessions>,
    session: String,
) -> CmdResult<RestoreSummary> {
    let mut guard = state.lock()?;
    let entry = guard
        .remove(&session)
        .ok_or_else(|| "unknown or expired restore session".to_string())?;
    Ok(RestoreSummary {
        written: entry.written,
        skipped: entry.skipped,
    })
}

/// Restore guardrails: writes stay under the chosen directory.
#[cfg(test)]
mod restore_tests {
    use super::*;
    use crate::test_support::Scratch;

    fn enc(text: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(text)
    }

    #[test]
    fn unknown_session_is_rejected_everywhere() {
        let state = RestoreSessions::default();
        assert!(state.probe_for_test("nope", &["a.md"]).is_err());
        assert!(state.write_for_test("nope", "a.md", enc("x")).is_err());
        assert!(state.finish_for_test("nope").is_err());
    }

    #[test]
    fn probe_counts_conflicts_and_fresh_entries() {
        let s = Scratch::new("restore-probe");
        fs::write(s.path("keep.md"), b"original").unwrap();
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        let probe = state
            .probe_for_test(&token, &["keep.md", "notes/a.md"])
            .unwrap();
        assert_eq!(probe.conflict_count, 1);
        assert_eq!(probe.new_count, 1);
        assert_eq!(probe.conflicts, vec!["keep.md"]);
    }

    #[test]
    fn write_before_confirm_is_refused() {
        let s = Scratch::new("restore-guard");
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        assert!(state.write_for_test(&token, "a.md", enc("body")).is_err());
        assert!(!s.path("a.md").exists());
    }

    #[test]
    fn existing_file_is_skipped_and_never_overwritten() {
        let s = Scratch::new("restore-no-clobber");
        fs::write(s.path("keep.md"), b"original").unwrap();
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        state.confirm_for_test(&token, true).unwrap();
        let outcome = state
            .write_for_test(&token, "keep.md", enc("replacement"))
            .unwrap();
        assert_eq!(outcome, "skipped");
        assert_eq!(fs::read(s.path("keep.md")).unwrap(), b"original");
        let summary = state.finish_for_test(&token).unwrap();
        assert_eq!(summary.written, 0);
        assert_eq!(summary.skipped, 1);
    }

    #[test]
    fn fresh_entries_are_written_and_tallied() {
        let s = Scratch::new("restore-write");
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        state.confirm_for_test(&token, true).unwrap();
        let outcome = state
            .write_for_test(&token, "notes/a.md", enc("hello vault"))
            .unwrap();
        assert_eq!(outcome, "written");
        assert_eq!(fs::read(s.path("notes/a.md")).unwrap(), b"hello vault");
        let summary = state.finish_for_test(&token).unwrap();
        assert_eq!(summary.written, 1);
        assert_eq!(summary.skipped, 0);
    }

    #[test]
    fn traversal_and_absolute_paths_are_refused() {
        let s = Scratch::new("restore-traversal");
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        state.confirm_for_test(&token, true).unwrap();
        assert!(state
            .write_for_test(&token, "../escape.txt", enc("x"))
            .is_err());
        assert!(state
            .write_for_test(&token, "C:\\Windows\\x.txt", enc("x"))
            .is_err());
        assert!(!s.path("escape.txt").exists());
    }

    #[test]
    fn sessions_cannot_touch_each_other_targets() {
        let a = Scratch::new("restore-session-a");
        let b = Scratch::new("restore-session-b");
        let state = RestoreSessions::default();
        let ta = state.create(a.0.clone()).unwrap();
        let tb = state.create(b.0.clone()).unwrap();
        state.confirm_for_test(&ta, true).unwrap();
        state.confirm_for_test(&tb, true).unwrap();
        // Session A's token cannot write into B's scratch: the session root
        // belongs to A, so a B-root-relative escape still resolves under A.
        let outcome = state.write_for_test(&ta, "b.md", enc("from a")).unwrap();
        assert_eq!(outcome, "written");
        assert!(a.path("b.md").exists());
        assert!(!b.path("b.md").exists());
        assert!(state.write_for_test(&tb, "../a/b.md", enc("x")).is_err());
    }

    #[test]
    fn over_limit_evicts_oldest_session() {
        let s = Scratch::new("restore-cap");
        let state = RestoreSessions::default();
        let mut tokens: Vec<String> = (0..=MAX_RESTORE_SESSIONS)
            .map(|_| state.create(s.0.clone()).unwrap())
            .collect();
        let oldest = tokens.remove(0);

        // The oldest session was evicted at the cap; the rest still resolve.
        assert!(state.probe_for_test(&oldest, &["a.md"]).is_err());
        for token in &tokens {
            assert!(state.probe_for_test(token, &["a.md"]).is_ok());
        }
    }

    #[test]
    fn expired_session_is_rejected_and_dropped() {
        let s = Scratch::new("restore-expired");
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        state.backdate_created_for_test(&token, RESTORE_SESSION_TTL + Duration::from_secs(1));

        assert!(state.probe_for_test(&token, &["a.md"]).is_err());
        // The rejected entry was removed, so finish fails as well.
        assert!(state.finish_for_test(&token).is_err());
    }

    #[test]
    fn declined_confirm_recycles_session() {
        let s = Scratch::new("restore-declined");
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        state.confirm_for_test(&token, false).unwrap();

        assert!(state.write_for_test(&token, "a.md", enc("x")).is_err());
        assert!(state.finish_for_test(&token).is_err());
        assert!(!s.path("a.md").exists());
    }

    #[test]
    fn restore_confirm_message_uses_real_newlines() {
        assert_eq!(
            restore_confirm_message(3, "C:/Vaults/Restore"),
            "ADKM is about to restore 3 file(s) into:\nC:/Vaults/Restore\n\nExisting files will NOT be overwritten. Allow?"
        );
    }

    #[test]
    fn confirm_dialog_does_not_hold_session_lock() {
        let s = Scratch::new("restore-lock-free");
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        let ok = run_restore_confirm(&state, &token, 4, |message| {
            assert!(state.0.try_lock().is_ok(), "lock must not be held across the OS dialog");
            assert_eq!(
                message,
                format!(
                    "ADKM is about to restore 4 file(s) into:\n{}\n\nExisting files will NOT be overwritten. Allow?",
                    s.0.display()
                )
            );
            true
        })
        .unwrap();
        assert!(ok);
        state.confirm_for_test(&token, true).unwrap();
    }

    #[test]
    fn confirm_revalidates_session_removed_during_dialog() {
        let s = Scratch::new("restore-race");
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        let result = run_restore_confirm(&state, &token, 2, |_| {
            // Simulate the session expiring or being replaced while the dialog is up.
            if let Ok(mut guard) = state.0.try_lock() {
                guard.remove(&token);
            }
            true
        });
        assert!(
            result.is_err(),
            "accepted confirmation for a vanished session must fail"
        );
    }

    // ---- test-only thin wrappers over the locked session map ----

    impl RestoreSessions {
        fn probe_for_test(&self, session: &str, rel: &[&str]) -> CmdResult<RestoreProbe> {
            let mut guard = self.lock()?;
            let _entry = Self::lookup(&mut guard, session)?;
            let root = _entry.root.clone();
            let mut conflicts = Vec::new();
            let mut conflict_count = 0usize;
            for rel in rel {
                let rel = rel.to_string();
                let target = resolve_under(&root, &rel)?;
                if target.exists() {
                    conflict_count += 1;
                    if conflicts.len() < PROBE_PREVIEW_LIMIT {
                        conflicts.push(rel.clone());
                    }
                }
            }
            Ok(RestoreProbe {
                conflicts,
                conflict_count,
                new_count: rel.len().saturating_sub(conflict_count),
            })
        }

        fn confirm_for_test(&self, session: &str, ok: bool) -> CmdResult<()> {
            run_restore_confirm(self, session, 0, |_| ok).map(|_| ())
        }

        /// Move a session's creation time back by `age`, so the expiry path
        /// can be exercised deterministically without sleeping.
        fn backdate_created_for_test(&self, session: &str, age: Duration) {
            let mut guard = self.lock().unwrap();
            if let Some(entry) = guard.get_mut(session) {
                entry.created = Instant::now().checked_sub(age).unwrap_or(entry.created);
            }
        }

        fn write_for_test(&self, session: &str, rel: &str, data: String) -> CmdResult<String> {
            let mut guard = self.lock()?;
            let entry = Self::lookup(&mut guard, session)?;
            if !entry.confirmed {
                return Err("restore session not confirmed".into());
            }
            let root = entry.root.clone();
            let target = resolve_under(&root, rel)?;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(data)
                .map_err(|e| format!("bad base64: {e}"))?;
            if target.exists() {
                entry.skipped += 1;
                return Ok("skipped".into());
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            write_new(&target, &bytes).map_err(|e| format!("{e}"))?;
            entry.written += 1;
            Ok("written".into())
        }

        fn finish_for_test(&self, session: &str) -> CmdResult<RestoreSummary> {
            let mut guard = self.lock()?;
            let entry = guard
                .remove(session)
                .ok_or_else(|| "unknown restore session".to_string())?;
            Ok(RestoreSummary {
                written: entry.written,
                skipped: entry.skipped,
            })
        }
    }
}
