//! Read-only cloud-drive placeholder probe for the open vault.
//!
//! Checks the vault root and its immediate children for Windows offline /
//! recall-on-demand / reparse-point markers that indicate a folder held by a
//! cloud sync drive (e.g. OneDrive online-only placeholders).
//!
//! Strictly read-only: metadata is read via `symlink_metadata` (never
//! followed) and directory names via `read_dir`; no file content is opened
//! and no attribute is ever changed.

use serde::Serialize;
use std::fs;
use std::path::Path;

#[cfg(windows)]
use std::os::windows::fs::MetadataExt;

// winnt.h attribute bits. Plain constants so the classify routine compiles
// on every platform; metadata extraction itself is Windows-only.
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;

/// Placeholder/cloud markers observed for the vault. `flagged` is the only
/// field the frontend acts on; the rest describe which marker fired.
#[derive(Serialize, Clone, Copy, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatus {
    pub flagged: bool,
    pub offline: bool,
    pub recall_on_data_access: bool,
    pub recall_on_open: bool,
    pub reparse_point: bool,
    /// Immediate children whose metadata was inspected.
    pub scanned: usize,
}

/// Pure bit classification. Split out so the decision logic is unit-testable
/// without touching a real filesystem.
fn classify(attrs: u32) -> CloudStatus {
    let offline = attrs & FILE_ATTRIBUTE_OFFLINE != 0;
    let recall_on_data_access = attrs & FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS != 0;
    let recall_on_open = attrs & FILE_ATTRIBUTE_RECALL_ON_OPEN != 0;
    let reparse_point = attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    CloudStatus {
        flagged: offline || recall_on_data_access || recall_on_open || reparse_point,
        offline,
        recall_on_data_access,
        recall_on_open,
        reparse_point,
        scanned: 0,
    }
}

#[cfg(windows)]
fn attributes_of(path: &Path) -> Option<u32> {
    fs::symlink_metadata(path).ok().map(|m| m.file_attributes())
}

#[cfg(not(windows))]
fn attributes_of(_path: &Path) -> Option<u32> {
    None
}

/// Inspect the vault root and its immediate children. Any metadata or
/// directory-read error is skipped silently: an unreadable entry must not
/// produce a warning or log noise.
pub fn inspect(root: &Path) -> CloudStatus {
    let mut status = attributes_of(root).map(classify).unwrap_or_default();
    let mut scanned = 0usize;
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            scanned += 1;
            if let Some(attrs) = attributes_of(&entry.path()) {
                let child = classify(attrs);
                status.offline |= child.offline;
                status.recall_on_data_access |= child.recall_on_data_access;
                status.recall_on_open |= child.recall_on_open;
                status.reparse_point |= child.reparse_point;
            }
        }
    }
    status.scanned = scanned;
    status.flagged = status.offline
        || status.recall_on_data_access
        || status.recall_on_open
        || status.reparse_point;
    status
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    #[test]
    fn clean_attributes_are_not_flagged() {
        let s = classify(0x20); // plain archive-ish bit, no marker
        assert!(!s.flagged);
        assert!(!s.offline);
        assert!(!s.reparse_point);
    }

    #[test]
    fn offline_marker_flags() {
        let s = classify(FILE_ATTRIBUTE_OFFLINE);
        assert!(s.flagged && s.offline);
    }

    #[test]
    fn recall_markers_flag() {
        let s = classify(FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS);
        assert!(s.flagged && s.recall_on_data_access);
        let s = classify(FILE_ATTRIBUTE_RECALL_ON_OPEN);
        assert!(s.flagged && s.recall_on_open);
    }

    #[test]
    fn reparse_point_flags() {
        let s = classify(FILE_ATTRIBUTE_REPARSE_POINT);
        assert!(s.flagged && s.reparse_point);
    }

    #[test]
    fn inspect_a_plain_temp_dir_is_clean() {
        let dir = std::env::temp_dir().join(format!(
            "adkm-cloud-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("notes")).unwrap();
        fs::write(dir.join("note.md"), b"# hi").unwrap();
        let s = inspect(&dir);
        assert!(!s.flagged);
        assert_eq!(s.scanned, 2);
        let _ = fs::remove_dir_all(&dir);
    }
}
