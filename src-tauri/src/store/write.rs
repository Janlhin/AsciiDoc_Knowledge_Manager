//! Write primitives: every "put these bytes on disk" path goes through here.
//!
//! One implementation, two policies: `write_atomic` replaces whatever is at the
//! destination, `write_new` refuses to replace it. Both stage the bytes into a
//! PRIVATE sibling temp file, flush it, check the staged length, and only then
//! publish. A reader therefore sees either the old file or the new one — never
//! a half-written mix — and two writers to the same destination never share a
//! temp, so neither can publish the other's half.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::binary_export::publish_new;
use crate::rules::is_noise_segment;

/// Monotonic sequence for unique temp-file names (R122 review). Combined with the process
/// id it guarantees every writer gets a PRIVATE temp even for the same target path.
pub(crate) static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// A sibling temp path nobody else can pick: `.{name}.{pid}.{seq}.geode-tmp`.
/// Dot-prefixed so the watcher's noise filter (to_vault_relative drops dotfile
/// segments) never surfaces its create/rename events to the frontend, and
/// `.geode-tmp`-suffixed so the vault-open sweep can reclaim orphans.
fn unique_temp(abs: &Path) -> PathBuf {
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut name = std::ffi::OsString::from(".");
    name.push(
        abs.file_name()
            .map(|n| n.to_os_string())
            .unwrap_or_default(),
    );
    name.push(format!(".{}.{}.geode-tmp", std::process::id(), seq));
    abs.with_file_name(name)
}

/// Stage `bytes` next to `abs`, verify what actually landed, then publish.
fn stage_and_publish(abs: &Path, bytes: &[u8], replace: bool) -> std::io::Result<()> {
    let tmp = unique_temp(abs);
    let staged = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        let len = file.metadata()?.len();
        if len != bytes.len() as u64 {
            return Err(std::io::Error::other(format!(
                "short write: {len} of {} bytes",
                bytes.len()
            )));
        }
        drop(file);
        publish(&tmp, abs, replace)
    })();
    if staged.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    staged
}

fn publish(tmp: &Path, abs: &Path, replace: bool) -> std::io::Result<()> {
    if replace {
        // Same-directory rename: atomic on both platforms, replaces the target.
        fs::rename(tmp, abs)
    } else {
        // Never clobber a file that appeared while we were writing.
        publish_new(tmp, abs)
    }
}

/// Atomically write `data` to `abs` (create-or-overwrite). A mid-write crash
/// never truncates the target — only the throwaway temp can be lost — and two
/// concurrent writers to the SAME path each publish their OWN complete file
/// (last-writer-wins), never a torn half-A-half-B mix.
pub(crate) fn write_atomic(abs: &Path, data: &[u8]) -> std::io::Result<()> {
    stage_and_publish(abs, data, true)
}

/// Write `data` to a path that must not exist yet: create-only.
pub(crate) fn write_new(abs: &Path, data: &[u8]) -> std::io::Result<()> {
    stage_and_publish(abs, data, false)
}

/// Best-effort removal of orphaned atomic-write temp files
/// (".{name}.geode-tmp"). Skips the same noise directories as vault_list, but
/// deliberately looks INSIDE dot-prefixed file names (the temps are dotfiles
/// by design so the watcher ignores them). Depth-capped, never fatal.
pub(crate) fn sweep_geode_tmp(dir: &Path, depth: u32) {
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
            if is_noise_segment(&name) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Scratch;

    #[test]
    fn write_atomic_replaces_completely_and_leaves_no_temp() {
        let s = Scratch::new("atomic");
        let target = s.path("note.md");
        fs::write(&target, b"old-and-long").unwrap();
        write_atomic(&target, b"new").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_eq!(fs::read_dir(&s.0).unwrap().count(), 1, "a temp file leaked");
    }

    #[test]
    fn write_atomic_concurrent_same_target_never_mixes() {
        let s = Scratch::new("atomic-race");
        let target = s.path("note.md");
        let a = vec![b'A'; 64 * 1024];
        let b = vec![b'B'; 64 * 1024];
        let handles: Vec<_> = [a.clone(), b.clone()]
            .into_iter()
            .map(|data| {
                let target = target.clone();
                std::thread::spawn(move || write_atomic(&target, &data).unwrap())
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
    fn write_new_refuses_to_replace_an_existing_file() {
        let s = Scratch::new("create");
        let target = s.path("note.md");
        write_new(&target, b"first").unwrap();
        let err = write_new(&target, b"second").unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(
            fs::read(&target).unwrap(),
            b"first",
            "create must never overwrite"
        );
    }

    #[test]
    fn write_new_leaves_only_the_destination() {
        // On non-Windows the create-only publish is a hard link; the staging
        // name must not survive next to the published file.
        let s = Scratch::new("create-clean");
        write_new(&s.path("note.md"), b"body").unwrap();
        assert_eq!(fs::read(s.path("note.md")).unwrap(), b"body");
        assert_eq!(fs::read_dir(&s.0).unwrap().count(), 1, "a temp file leaked");
    }

    #[test]
    fn write_atomic_keeps_the_destination_when_the_write_fails() {
        let s = Scratch::new("atomic-fail");
        // A directory at the destination cannot be replaced by a file, so the
        // publish step fails after staging; the directory must survive intact.
        let target = s.path("occupied");
        fs::create_dir(&target).unwrap();
        assert!(write_atomic(&target, b"new").is_err());
        assert!(target.is_dir(), "a failed write must not remove the target");
        let leftovers: Vec<String> = fs::read_dir(&s.0)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".geode-tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "staged temp left behind: {leftovers:?}"
        );
    }

    #[test]
    fn export_does_not_reuse_a_shared_temp_name() {
        let s = Scratch::new("export-shared-temp");
        let target = s.path("bundle.zip");
        // Bytes another writer staged at the fixed name an earlier build used for
        // every export. A wrong implementation truncates this and publishes it as
        // its own result; the file then belongs to nobody.
        let legacy = s.path("bundle.zip.geode-export.tmp");
        fs::write(&legacy, b"other writer's staged bytes").unwrap();

        write_atomic(&target, b"mine").unwrap();

        assert_eq!(
            fs::read(&legacy).unwrap(),
            b"other writer's staged bytes",
            "the export staged into a shared, predictable temp instead of its own"
        );
        assert_eq!(fs::read(&target).unwrap(), b"mine");
    }

    #[test]
    fn export_writes_to_one_target_never_mix() {
        let s = Scratch::new("export-race");
        let target = s.path("bundle.zip");
        let a = vec![b'A'; 4 * 1024 * 1024];
        let b = vec![b'B'; 4 * 1024 * 1024];
        let writer = |payload: Vec<u8>| {
            let target = target.clone();
            std::thread::spawn(move || {
                for _ in 0..10 {
                    write_atomic(&target, &payload).expect("export write");
                }
            })
        };
        let (t1, t2) = (writer(a.clone()), writer(b.clone()));
        t1.join().unwrap();
        t2.join().unwrap();
        let got = fs::read(&target).unwrap();
        assert!(
            got == a || got == b,
            "two exports to the same target produced a torn file ({} bytes)",
            got.len()
        );
    }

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
