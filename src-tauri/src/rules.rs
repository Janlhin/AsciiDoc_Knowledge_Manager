//! Path rules that more than one command depends on.
//!
//! Each of these used to exist as two or three copy-pasted checks, and the
//! copies had already drifted apart — the delete path refused `././` while the
//! trash path accepted it. One rule, one place, one test.

use std::path::{Component, Path};

/// Directory names that never belong to the visible vault tree: dependency
/// trees and build output. Dot-prefixed names are noise too, but they are
/// handled by the same predicate so the sweep and the tree read cannot disagree.
const NOISE_DIRS: [&str; 2] = ["node_modules", "target"];

/// One path segment that must not appear in a vault-relative path.
pub(crate) fn is_noise_segment(segment: &str) -> bool {
    segment.starts_with('.') || NOISE_DIRS.contains(&segment)
}

/// True when a vault-relative path carries no noise segment at all.
pub(crate) fn is_clean_relative(rel: &str) -> bool {
    !rel.split('/').any(is_noise_segment)
}

/// True when `rel` names the vault root however it is spelled — `""`, `"."`,
/// `"./"`, `"././"`, `".\\"` — i.e. it contains no real path segment. Nothing
/// that resolves to the root may be deleted or trashed wholesale.
pub(crate) fn is_vault_root(rel: &str) -> bool {
    !Path::new(rel)
        .components()
        .any(|c| matches!(c, Component::Normal(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_aliases_are_recognised_however_they_are_spelled() {
        for alias in ["", ".", "./", "././", "./././"] {
            assert!(is_vault_root(alias), "{alias:?} must count as the root");
        }
        if cfg!(windows) {
            for alias in [".\\", ".\\.\\"] {
                assert!(is_vault_root(alias), "{alias:?} must count as the root");
            }
        }
        for real in ["note.md", "./note.md", ".trash", "a/b"] {
            assert!(!is_vault_root(real), "{real:?} is not the root");
        }
    }

    #[test]
    fn noise_segments_are_named_once() {
        for noisy in [".git", ".obsidian", "node_modules", "target"] {
            assert!(is_noise_segment(noisy), "{noisy:?} is noise");
        }
        for clean in ["notes", "note.md", "my-target"] {
            assert!(!is_noise_segment(clean), "{clean:?} is not noise");
        }
        assert!(is_clean_relative("notes/a.md"));
        assert!(!is_clean_relative("notes/node_modules/a.js"));
        assert!(!is_clean_relative(".git/config"));
    }
}
