//! Write primitives: every "put these bytes on disk" path goes through here.
//!
//! The invariant all of them share: the destination is either the old bytes or
//! the new bytes, never a mix, and a reader never sees a half-written file.

use std::fs;
use std::path::Path;

/// Monotonic sequence for unique temp-file names (R122 review). Combined with the process
/// id it guarantees every writer gets a PRIVATE temp even for the same target path.
pub(crate) static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Atomically write `data` to `abs` (create-or-overwrite): write a PRIVATE sibling temp then
/// rename it over the target. R16: a mid-write crash never truncates the target — only the
/// throwaway temp can be lost. R122 review fix: the temp name is UNIQUE per writer
/// (`.{name}.{pid}.{seq}.geode-tmp`), so two concurrent writers to the SAME path never share a
/// temp — each renames its OWN complete file (last-writer-wins), never a torn half-A-half-B mix
/// (the shared-temp clobber that was R17's root cause, here on the overwrite path). The temp is
/// dot-prefixed so the watcher's noise filter (to_vault_relative drops dotfile segments) never
/// surfaces its create/rename events to the frontend.
pub(crate) fn atomic_write(abs: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut tmp_name = std::ffi::OsString::from(".");
    tmp_name.push(
        abs.file_name()
            .map(|n| n.to_os_string())
            .unwrap_or_default(),
    );
    tmp_name.push(format!(".{}.{}.geode-tmp", std::process::id(), seq));
    let tmp = abs.with_file_name(tmp_name);
    fs::write(&tmp, data)
        .and_then(|_| fs::rename(&tmp, abs))
        .inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })
}

/// Sibling temp file + rename for user-chosen export targets. Kept separate so
/// the "never truncate the destination" rule has one implementation and a test.
pub(crate) fn write_export_file(abs: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut tmp_name = abs
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    tmp_name.push(".geode-export.tmp");
    let tmp = abs.with_file_name(tmp_name);
    fs::write(&tmp, bytes)
        .and_then(|_| fs::rename(&tmp, abs))
        .inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })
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
            if name.starts_with('.') || name == "node_modules" || name == "target" {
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
    fn atomic_write_replaces_completely_and_leaves_no_temp() {
        let s = Scratch::new("atomic");
        let target = s.path("note.md");
        fs::write(&target, b"old-and-long").unwrap();
        atomic_write(&target, b"new").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_eq!(fs::read_dir(&s.0).unwrap().count(), 1, "a temp file leaked");
    }

    #[test]
    fn atomic_write_concurrent_same_target_never_mixes() {
        let s = Scratch::new("atomic-race");
        let target = s.path("note.md");
        let a = vec![b'A'; 64 * 1024];
        let b = vec![b'B'; 64 * 1024];
        let handles: Vec<_> = [a.clone(), b.clone()]
            .into_iter()
            .map(|data| {
                let target = target.clone();
                std::thread::spawn(move || atomic_write(&target, &data).unwrap())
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
    fn write_export_file_overwrites_and_cleans_up() {
        let s = Scratch::new("export");
        let target = s.path("out.zip");
        fs::write(&target, b"old").unwrap();
        write_export_file(&target, b"new-bytes").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new-bytes");
        let leftovers: Vec<String> = fs::read_dir(&s.0)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp left behind: {leftovers:?}");
    }

    #[test]
    fn write_export_file_keeps_destination_when_the_write_fails() {
        let s = Scratch::new("export-fail");
        let target = s.path("out.bin");
        fs::write(&target, b"keep").unwrap();
        // Occupy the temp name with a directory so writing it must fail.
        fs::create_dir(s.path("out.bin.geode-export.tmp")).unwrap();
        assert!(write_export_file(&target, b"new").is_err());
        assert_eq!(
            fs::read(&target).unwrap(),
            b"keep",
            "a failed export must not truncate the existing file"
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
