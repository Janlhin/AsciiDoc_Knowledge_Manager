//! Restore sessions: picking the target directory, pre-write conflict probe,
//! the mandatory native confirmation, and the create-only write-back.
//!
//! The renderer never passes an absolute restore target. A session is created
//! only after a native folder pick; every later call names the session token.
//! Existing files are skipped by default: a hit is counted as `skipped`, and
//! the finish command returns a readable written/skipped summary. Since #401 a
//! write may carry `overwrite: true` for a conflict the user explicitly
//! approved after seeing its diff; the replaced original is copied to
//! `<target>/.adkm-restore-undo/<session>/` first, so the overwrite stays
//! reversible. `restore_read_existing` backs the conflict preview and never
//! writes or approves anything.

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

/// Folder inside the restore target that keeps the originals of files replaced
/// after explicit approval (#401), so an overwrite can still be rolled back.
const RESTORE_UNDO_DIR: &str = ".adkm-restore-undo";

/// Renderer-supplied compare reads are clamped to this many bytes; larger
/// targets are reported as "exists, not comparable" instead of being sent.
const RESTORE_READ_MAX_BYTES: u64 = 8 * 1024 * 1024;

static RESTORE_SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) struct RestoreSession {
    root: PathBuf,
    confirmed: bool,
    written: u64,
    skipped: u64,
    overwritten: u64,
    undo_dir: Option<PathBuf>,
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
                overwritten: 0,
                undo_dir: None,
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

/// End-of-restore summary. `overwritten` counts approved replacements; when it
/// is non-zero, `undo_dir` names the folder holding the replaced originals.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreSummary {
    pub(crate) written: u64,
    pub(crate) skipped: u64,
    pub(crate) overwritten: u64,
    pub(crate) undo_dir: Option<String>,
}

/// Target-side state of one archive entry, used by the selective-restore
/// planner (#401) to label it new / conflict / same. `data` carries the current
/// bytes (base64) only for a regular file within the requested cap; `None`
/// means "exists but cannot be compared", which the planner treats as a
/// conflict — never as identical.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreExisting {
    pub(crate) exists: bool,
    pub(crate) size: u64,
    pub(crate) data: Option<String>,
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
/// `overwriting` is the number of existing files the user explicitly approved
/// for replacement (#401); zero keeps the create-only wording.
fn restore_confirm_message(total: usize, dir: &str, overwriting: usize) -> String {
    if overwriting == 0 {
        format!(
            "ADKM is about to restore {total} file(s) into:\n{dir}\n\nExisting files will NOT be overwritten. Allow?"
        )
    } else {
        format!(
            "ADKM is about to restore {total} file(s) into:\n{dir}\n\n{overwriting} existing file(s) WILL be overwritten; originals are kept in {RESTORE_UNDO_DIR}. Allow?"
        )
    }
}

/// Mandatory native confirmation gate: shows the target directory and the
/// entry count, and only then marks the session confirmed.
#[tauri::command(async)]
pub(crate) fn restore_confirm(
    app: tauri::AppHandle,
    state: tauri::State<'_, RestoreSessions>,
    session: String,
    total: usize,
    overwrite_count: Option<usize>,
) -> CmdResult<bool> {
    run_restore_confirm(
        &state,
        &session,
        total,
        overwrite_count.unwrap_or(0),
        |message| native_confirm(&app, "Confirm restore", message),
    )
}

/// Injectable confirmation gate so the lock discipline and session
/// revalidation can be tested without an OS dialog.
fn run_restore_confirm<C>(
    state: &RestoreSessions,
    session: &str,
    total: usize,
    overwriting: usize,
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
    let ok = confirm(&restore_confirm_message(total, &dir, overwriting));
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
/// target is counted as skipped instead of overwritten — unless the user
/// explicitly approved replacing it (`overwrite`), in which case the original
/// is copied to `.adkm-restore-undo/<session>/` first and the entry is
/// replaced atomically. Fresh entries stay create-only.
#[tauri::command(async)]
pub(crate) fn restore_write_file(
    state: tauri::State<'_, RestoreSessions>,
    session: String,
    rel_path: String,
    data: String,
    overwrite: Option<bool>,
) -> CmdResult<RestoreWriteOutcome> {
    state.write_entry(&session, &rel_path, &data, overwrite.unwrap_or(false))
}

/// Read what the restore target currently holds for one archive entry (#401).
/// Used by the conflict preview; it never writes and never approves anything.
#[tauri::command(async)]
pub(crate) fn restore_read_existing(
    state: tauri::State<'_, RestoreSessions>,
    session: String,
    rel_path: String,
    max_bytes: u64,
) -> CmdResult<RestoreExisting> {
    read_existing_in(&state, &session, &rel_path, max_bytes)
}

fn read_existing_in(
    state: &RestoreSessions,
    session: &str,
    rel_path: &str,
    max_bytes: u64,
) -> CmdResult<RestoreExisting> {
    // Resolve the session root and release the lock before touching the disk.
    let root = {
        let mut guard = state.lock()?;
        RestoreSessions::lookup(&mut guard, session)?.root.clone()
    };
    let target = resolve_under(&root, rel_path)?;
    let meta = match fs::symlink_metadata(&target) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(RestoreExisting {
                exists: false,
                size: 0,
                data: None,
            });
        }
        Err(e) => {
            return Err(io_error_message(
                &format!("restore_read_existing {rel_path}"),
                &e,
            ))
        }
    };
    if !meta.file_type().is_file() {
        // A directory (or anything else) where a file would go: exists, but
        // there is nothing to compare — the planner keeps it a conflict.
        return Ok(RestoreExisting {
            exists: true,
            size: meta.len(),
            data: None,
        });
    }
    let cap = max_bytes.min(RESTORE_READ_MAX_BYTES);
    if meta.len() > cap {
        return Ok(RestoreExisting {
            exists: true,
            size: meta.len(),
            data: None,
        });
    }
    let bytes = fs::read(&target)
        .map_err(|e| io_error_message(&format!("restore_read_existing {rel_path}"), &e))?;
    Ok(RestoreExisting {
        exists: true,
        size: bytes.len() as u64,
        data: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
    })
}

/// Close the session and return the written/skipped/overwritten tally.
#[tauri::command(async)]
pub(crate) fn restore_finish(
    state: tauri::State<'_, RestoreSessions>,
    session: String,
) -> CmdResult<RestoreSummary> {
    state.finish_session(&session)
}

impl RestoreSessions {
    fn summary_of(entry: RestoreSession) -> RestoreSummary {
        RestoreSummary {
            written: entry.written,
            skipped: entry.skipped,
            overwritten: entry.overwritten,
            undo_dir: entry.undo_dir.map(|dir| dir.to_string_lossy().into_owned()),
        }
    }

    fn finish_session(&self, session: &str) -> CmdResult<RestoreSummary> {
        let mut guard = self.lock()?;
        let entry = guard
            .remove(session)
            .ok_or_else(|| "unknown or expired restore session".to_string())?;
        Ok(Self::summary_of(entry))
    }

    /// Create-only unless `overwrite` is true; an approved overwrite keeps a
    /// rollback copy of the replaced bytes under `.adkm-restore-undo/<session>/`.
    fn write_entry(
        &self,
        session: &str,
        rel_path: &str,
        data: &str,
        overwrite: bool,
    ) -> CmdResult<RestoreWriteOutcome> {
        let mut guard = self.lock()?;
        let entry = Self::lookup(&mut guard, session)?;
        if !entry.confirmed {
            return Err("restore_write_file: restore session has not been confirmed".into());
        }
        let root = entry.root.clone();
        let target = resolve_under(&root, rel_path)?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|e| format!("restore_write_file: bad base64: {e}"))?;
        if target.exists() {
            if !overwrite {
                entry.skipped += 1;
                return Ok(RestoreWriteOutcome {
                    status: "skipped".into(),
                });
            }
            // Rollback safety (#401): the first copy wins, so a retried write
            // can never replace the original that was set aside.
            let undo_base = root.join(RESTORE_UNDO_DIR).join(session);
            let rel = target.strip_prefix(&root).map_err(|_| {
                format!("restore_write_file: entry escapes the target: '{rel_path}'")
            })?;
            let undo_target = undo_base.join(rel);
            if !undo_target.exists() {
                if let Some(parent) = undo_target.parent() {
                    fs::create_dir_all(parent).map_err(|e| {
                        io_error_message(&format!("restore undo mkdir {rel_path}"), &e)
                    })?;
                }
                fs::copy(&target, &undo_target)
                    .map_err(|e| io_error_message(&format!("restore undo copy {rel_path}"), &e))?;
            }
            write_atomic(&target, &bytes)
                .map_err(|e| io_error_message(&format!("restore_write_file {rel_path}"), &e))?;
            entry.overwritten += 1;
            entry.undo_dir = Some(undo_base);
            return Ok(RestoreWriteOutcome {
                status: "overwritten".into(),
            });
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| io_error_message(&format!("restore mkdir {rel_path}"), &e))?;
        }
        // Create-only: a file that appeared since the probe is never replaced.
        write_new(&target, &bytes)
            .map_err(|e| io_error_message(&format!("restore_write_file {rel_path}"), &e))?;
        entry.written += 1;
        Ok(RestoreWriteOutcome {
            status: "written".into(),
        })
    }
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
            restore_confirm_message(3, "C:/Vaults/Restore", 0),
            "ADKM is about to restore 3 file(s) into:\nC:/Vaults/Restore\n\nExisting files will NOT be overwritten. Allow?"
        );
    }

    #[test]
    fn restore_confirm_message_warns_when_files_will_be_overwritten() {
        assert_eq!(
            restore_confirm_message(2, "C:/Vaults/Restore", 1),
            "ADKM is about to restore 2 file(s) into:\nC:/Vaults/Restore\n\n1 existing file(s) WILL be overwritten; originals are kept in .adkm-restore-undo. Allow?"
        );
    }

    #[test]
    fn confirm_dialog_does_not_hold_session_lock() {
        let s = Scratch::new("restore-lock-free");
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        let ok = run_restore_confirm(&state, &token, 4, 0, |message| {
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
        let result = run_restore_confirm(&state, &token, 2, 0, |_| {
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

    #[test]
    fn approved_overwrite_replaces_file_and_keeps_a_rollback_copy() {
        let s = Scratch::new("restore-overwrite");
        fs::write(s.path("keep.md"), b"original").unwrap();
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();
        state.confirm_for_test(&token, true).unwrap();

        let outcome = state
            .overwrite_for_test(&token, "keep.md", enc("replacement"))
            .unwrap();
        assert_eq!(outcome, "overwritten");
        assert_eq!(fs::read(s.path("keep.md")).unwrap(), b"replacement");

        let undo_dir = s.0.join(RESTORE_UNDO_DIR).join(&token);
        assert_eq!(
            fs::read(undo_dir.join("keep.md")).unwrap(),
            b"original",
            "the replaced original must be kept for rollback"
        );

        let summary = state.finish_for_test(&token).unwrap();
        assert_eq!(summary.written, 0);
        assert_eq!(summary.skipped, 0);
        assert_eq!(summary.overwritten, 1);
        assert_eq!(
            summary.undo_dir,
            Some(undo_dir.to_string_lossy().into_owned())
        );
    }

    #[test]
    fn overwrite_is_refused_before_confirm_and_leaves_the_file_untouched() {
        let s = Scratch::new("restore-overwrite-unconfirmed");
        fs::write(s.path("keep.md"), b"original").unwrap();
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();

        assert!(state
            .overwrite_for_test(&token, "keep.md", enc("x"))
            .is_err());
        assert_eq!(fs::read(s.path("keep.md")).unwrap(), b"original");
        assert!(!s.0.join(RESTORE_UNDO_DIR).exists());
    }

    #[test]
    fn read_existing_reports_missing_content_and_uncomparable_targets() {
        let s = Scratch::new("restore-read-existing");
        fs::write(s.path("keep.md"), b"hi").unwrap();
        fs::write(s.path("big.md"), vec![b'x'; 64]).unwrap();
        fs::create_dir_all(s.path("dir.md")).unwrap();
        let state = RestoreSessions::default();
        let token = state.create(s.0.clone()).unwrap();

        let missing = state
            .read_existing_for_test(&token, "new.md", 1024)
            .unwrap();
        assert!(!missing.exists);
        assert!(missing.data.is_none());

        let present = state
            .read_existing_for_test(&token, "keep.md", 1024)
            .unwrap();
        assert!(present.exists);
        assert_eq!(present.size, 2);
        assert_eq!(present.data.as_deref(), Some(enc("hi").as_str()));

        // Over the caller's cap: exists, but never sent for comparison.
        let capped = state.read_existing_for_test(&token, "big.md", 16).unwrap();
        assert!(capped.exists);
        assert_eq!(capped.size, 64);
        assert!(capped.data.is_none());

        // A directory in the way is not comparable either.
        let blocked = state
            .read_existing_for_test(&token, "dir.md", 1024)
            .unwrap();
        assert!(blocked.exists);
        assert!(blocked.data.is_none());

        // Traversal is refused on the read path too.
        assert!(state
            .read_existing_for_test(&token, "../escape.txt", 1024)
            .is_err());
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
            run_restore_confirm(self, session, 0, 0, |_| ok).map(|_| ())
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
            self.write_entry(session, rel, &data, false)
                .map(|outcome| outcome.status)
        }

        fn overwrite_for_test(&self, session: &str, rel: &str, data: String) -> CmdResult<String> {
            self.write_entry(session, rel, &data, true)
                .map(|outcome| outcome.status)
        }

        fn read_existing_for_test(
            &self,
            session: &str,
            rel: &str,
            max_bytes: u64,
        ) -> CmdResult<RestoreExisting> {
            read_existing_in(self, session, rel, max_bytes)
        }

        fn finish_for_test(&self, session: &str) -> CmdResult<RestoreSummary> {
            self.finish_session(session)
        }
    }
}
