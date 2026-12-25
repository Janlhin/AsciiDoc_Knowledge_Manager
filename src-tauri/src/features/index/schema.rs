//! SQLite schema for the persistent search index.
//!
//! Split from the command layer so the migration logic can be tested against an
//! in-memory database — the part that actually needs proving is the **derived
//! data invalidation**, not the Tauri plumbing.
//!
//! Design note (the one thing worth reading twice): `PRAGMA user_version` holds
//! the version of the **parsing rules** that produced this data, not the schema
//! version. Incremental sync skips notes whose mtime/size are unchanged, so a
//! change to how tags/links/titles are parsed would otherwise leave every
//! untouched note carrying results produced by the old rules — silently, with
//! no error to notice. Bumping `PARSE_RULES_VERSION` therefore drops the whole
//! derived store and the next backfill re-parses the vault once.

use rusqlite::{Connection, ErrorCode};
use std::path::{Path, PathBuf};

/// Bump whenever the frontend's extraction of title/tags/links changes meaning.
/// Every stored derivation becomes suspect at that moment, so the store is
/// rebuilt rather than patched (see the module note).
///
/// A4 (2 -> 3): the Tier 1 scan now records explicit anchors, condition
/// directives, body attribute lines / unset traces and preserved include macro
/// attributes. The SQLite store keeps the whole `meta_json` as JSON, so the new
/// optional fields need no column migration; on the next open `migrate()` sees a
/// mismatched `user_version`, DROPs the derived tables and the first sync
/// re-parses the vault once. Consumers must read the new fields with an
/// `?? []` / `?? {}` fallback: hydrated rows written before A4 omit them.
pub const PARSE_RULES_VERSION: i64 = 3;

const CREATE_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS notes (
  path  TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  mtime INTEGER NOT NULL DEFAULT 0,
  size  INTEGER NOT NULL DEFAULT 0,
  -- Full NoteMetadata as JSON. Keeping only title/body/tags/links would still
  -- force a warm start to read every file (reads are ~69% of boot cost on a
  -- 415-file vault), so the parsed result is stored whole.
  meta_json TEXT NOT NULL DEFAULT ''
);
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  path UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS outlinks (
  source TEXT NOT NULL,
  target TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outlinks_target ON outlinks(target);
CREATE TABLE IF NOT EXISTS note_tags (
  path TEXT NOT NULL,
  tag  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag);
"#;

const DROP_SQL: &str = r#"
DROP TABLE IF EXISTS notes_fts;
DROP TABLE IF EXISTS notes;
DROP TABLE IF EXISTS outlinks;
DROP TABLE IF EXISTS note_tags;
"#;

/// Open (creating if needed) the index database at `path`, then bring it to
/// `PARSE_RULES_VERSION`. A database written by different parsing rules is
/// discarded, not migrated — the rows cannot be repaired without re-parsing.
///
/// Corruption recovery: the index is **derived data** (a parse cache over
/// notes/titles/tags/links), so if the on-disk file is corrupt or is not a
/// SQLite database at all, there is nothing worth salvaging. The broken file
/// plus its `-wal` / `-shm` siblings are removed and the connection is opened
/// once more; the next sync refills the index from scratch. Errors unrelated to
/// corruption (permissions, I/O, ...) are returned as-is and **no file is
/// deleted**.
pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    match open_and_migrate(path) {
        Ok(conn) => Ok(conn),
        Err(err) => {
            if !is_corruption(&err) {
                return Err(err);
            }
            // The failed connection has already been dropped by the closure, so
            // it is safe to remove the on-disk files before the retry.
            remove_db_files(path);
            open_and_migrate(path)
        }
    }
}

/// Open a fresh connection, apply the connection pragmas and run migration.
/// Split out so the recovery path can retry the whole sequence.
fn open_and_migrate(path: &Path) -> rusqlite::Result<Connection> {
    let mut conn = Connection::open(path)?;
    // WAL keeps readers (search) from blocking the writer (watch-driven upserts).
    // busy_timeout: a second concurrent writer waits up to 5s for the lock
    // instead of failing immediately with "database is locked".
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;",
    )?;
    migrate(&mut conn)?;
    Ok(conn)
}

/// Does this error mean the database file itself is corrupt / not a database?
///
/// The typed code covers the normal paths; the English message fallback catches
/// cases where a malformed file surfaces without a typed SQLite error code.
fn is_corruption(err: &rusqlite::Error) -> bool {
    match err.sqlite_error_code() {
        Some(ErrorCode::DatabaseCorrupt) | Some(ErrorCode::NotADatabase) => true,
        _ => {
            let msg = err.to_string().to_lowercase();
            msg.contains("database disk image is malformed")
                || msg.contains("file is not a database")
        }
    }
}

/// Remove the database file and its WAL/SHM siblings. Missing files are ignored;
/// any other I/O failure is ignored here too — the retry reports what it finds.
fn remove_db_files(path: &Path) {
    for sibling in [path, &wal_path(path), &shm_path(path)] {
        let _ = std::fs::remove_file(sibling);
    }
}

/// `<path>-wal`, built by appending to the raw path (no extension swapping).
fn wal_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

/// `<path>-shm`, built by appending to the raw path (no extension swapping).
fn shm_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push("-shm");
    PathBuf::from(os)
}

/// Bring an open connection to the current parsing rules. Public for tests.
pub fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    let stored = stored_rules_version(conn)?;
    if stored != PARSE_RULES_VERSION && table_exists(conn, "notes") {
        let tx = conn.transaction()?;
        tx.execute_batch(DROP_SQL)?;
        tx.commit()?;
    }
    conn.execute_batch(CREATE_SQL)?;
    if stored != PARSE_RULES_VERSION {
        conn.pragma_update(None, "user_version", PARSE_RULES_VERSION)?;
    }
    Ok(())
}

pub fn stored_rules_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?1",
        [name],
        |_| Ok(()),
    )
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A per-test temp directory, cleaned up when the test ends.
    fn temp_dir(tag: &str) -> PathBuf {
        let tmp = std::env::temp_dir().join(format!("adkm-index-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("tempdir");
        tmp
    }

    fn fresh() -> Connection {
        let mut conn = Connection::open_in_memory().expect("mem db");
        migrate(&mut conn).expect("migrate");
        conn
    }

    #[test]
    fn fresh_database_is_empty_and_stamped() {
        let conn = fresh();
        let notes: i64 = conn
            .query_row("SELECT count(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(notes, 0);
        assert_eq!(
            stored_rules_version(&conn).unwrap(),
            PARSE_RULES_VERSION,
            "a new index must record which rules produced it"
        );
    }

    #[test]
    fn opened_connection_has_busy_timeout() {
        let tmp = temp_dir("busy");
        let db = tmp.join("index.sqlite");
        let conn = open(&db).expect("open");
        let timeout: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            timeout, 5000,
            "concurrent writers must wait instead of locking out"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn re_migrating_the_same_version_is_a_no_op() {
        let mut conn = fresh();
        conn.execute("INSERT INTO notes (path, title) VALUES ('a.md', 'A')", [])
            .unwrap();
        migrate(&mut conn).unwrap(); // same version → must not wipe
        let notes: i64 = conn
            .query_row("SELECT count(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(notes, 1, "same-version migrate must keep the data");
    }

    #[test]
    fn newer_parse_rules_discard_every_derivation() {
        let mut conn = fresh();
        conn.execute_batch(
            "INSERT INTO notes (path, title) VALUES ('a.md', 'A');
             INSERT INTO notes_fts (path, title, body) VALUES ('a.md', 'A', 'body');
             INSERT INTO outlinks (source, target) VALUES ('a.md', 'b.md');
             INSERT INTO note_tags (path, tag) VALUES ('a.md', 'x');",
        )
        .unwrap();

        // Simulate a database written by earlier parsing rules.
        conn.pragma_update(None, "user_version", PARSE_RULES_VERSION - 1)
            .unwrap();
        migrate(&mut conn).unwrap();

        for table in ["notes", "notes_fts", "outlinks", "note_tags"] {
            let n: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{table} must be empty after a rules bump");
        }
        assert_eq!(stored_rules_version(&conn).unwrap(), PARSE_RULES_VERSION);
    }

    #[test]
    fn truncated_database_is_rebuilt_from_scratch() {
        let tmp = temp_dir("corrupt");
        let db = tmp.join("index.sqlite");

        {
            let conn = open(&db).expect("open first");
            conn.execute("INSERT INTO notes (path, title) VALUES ('a.md', 'A')", [])
                .unwrap();
            drop(conn);
        }

        // Corrupt the SQLite header: overwrite the first bytes with a garbage
        // pattern so the file no longer looks like a SQLite database.
        let mut bytes = std::fs::read(&db).expect("read db");
        let garbage_len = bytes.len().min(64);
        bytes[..garbage_len].fill(0x55);
        std::fs::write(&db, &bytes).expect("truncate/corrupt");

        let conn = open(&db).expect("reopen after corruption");
        assert_eq!(stored_rules_version(&conn).unwrap(), PARSE_RULES_VERSION);
        let notes: i64 = conn
            .query_row("SELECT count(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(notes, 0, "rebuilt index must be empty");
        conn.execute("INSERT INTO notes (path, title) VALUES ('b.md', 'B')", [])
            .unwrap();
        let one: i64 = conn
            .query_row("SELECT count(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(one, 1, "freshly rebuilt index must be writable");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn missing_wal_file_reopens_cleanly() {
        let tmp = temp_dir("wal");
        let db = tmp.join("index.sqlite");

        // Keep the writer connection open so SQLite cannot checkpoint on close.
        // First checkpoint 'base.md' into the main DB, then write 'a.md' which
        // lives only in the WAL until a checkpoint or clean close.
        let conn = open(&db).expect("open first");
        conn.execute(
            "INSERT INTO notes (path, title) VALUES ('base.md', 'Base')",
            [],
        )
        .unwrap();
        let checkpoint: i64 = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))
            .unwrap();
        assert_eq!(checkpoint, 0, "checkpoint must succeed");
        conn.execute("INSERT INTO notes (path, title) VALUES ('a.md', 'A')", [])
            .unwrap();
        assert!(
            std::fs::metadata(wal_path(&db))
                .map(|m| m.len() > 0)
                .unwrap_or(false),
            "'a.md' must be in the uncheckpointed WAL"
        );

        // Simulate a crash that lost the WAL: copy only the main DB file, which
        // is consistent at the last checkpoint, with no WAL/SHM siblings.
        let recovered = tmp.join("lost-wal.sqlite");
        std::fs::copy(&db, &recovered).expect("copy main db without WAL");
        assert!(!wal_path(&recovered).exists());
        assert!(!shm_path(&recovered).exists());
        drop(conn);

        let conn = open(&recovered).expect("reopen without WAL");
        assert_eq!(
            stored_rules_version(&conn).unwrap(),
            PARSE_RULES_VERSION,
            "reopened index must be stamped with the current rules"
        );
        let paths: Vec<String> = conn
            .prepare("SELECT path FROM notes ORDER BY path")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            paths,
            vec!["base.md"],
            "'a.md' lived only in the lost WAL, while the checkpointed row must survive"
        );

        conn.execute("INSERT INTO notes (path, title) VALUES ('b.md', 'B')", [])
            .unwrap();
        let paths: Vec<String> = conn
            .prepare("SELECT path FROM notes ORDER BY path")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            paths,
            vec!["b.md", "base.md"],
            "reopened index must be writable without resurrecting 'a.md'"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn non_corruption_error_does_not_delete_files() {
        let tmp = temp_dir("dir");
        // Point the "database" path at an existing directory: open fails with an
        // I/O / cannot-open error, which must NOT be treated as corruption.
        let dir = tmp.join("not-a-db");
        std::fs::create_dir_all(&dir).unwrap();

        let result = open(&dir);
        assert!(result.is_err(), "opening a directory must fail");
        assert!(
            dir.is_dir(),
            "non-corrupt errors must not delete the target"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
