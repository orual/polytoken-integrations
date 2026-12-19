use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

mod matching;
pub use matching::{DiffLine, Fingerprints, LineMatch};
mod saved;
mod shell;
pub use saved::{SavedPreview, index_saved, saved_previews};
pub use shell::{ShellWrite, shell_writes};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error(transparent)]
    DatabaseValue(#[from] rusqlite::types::FromSqlError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Open(#[from] rustix::io::Errno),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error("Invalid attribution fingerprint data")]
    InvalidFingerprint,
    #[error("Not a session log")]
    NotSessionLog,
    #[error("Invalid session ID")]
    InvalidSessionId,
    #[error("Ambiguous subagent log name")]
    AmbiguousSubagentLog,
    #[error("Session changed during indexing")]
    SessionChanged,
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Deserialize)]
#[cfg_attr(
    feature = "ts-rs",
    derive(ts_rs::TS),
    ts(rename = "AttributionEdit", optional_fields)
)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    pub path: String,
    pub call_id: String,
    pub model: Option<String>,
    pub timestamp: Option<String>,
    pub additions: Vec<String>,
    #[serde(default)]
    pub inferred: bool,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS), ts(rename = "AttributionMatch"))]
#[serde(rename_all = "camelCase")]
pub struct Match {
    pub path: String,
    pub project_path: String,
    pub worker: Option<String>,
    #[cfg_attr(feature = "ts-rs", ts(type = "import('../src/identity').SessionId"))]
    pub session_id: String,
    pub title: String,
    pub call_id: String,
    pub model: Option<String>,
    pub timestamp: Option<String>,
    #[serde(skip)]
    pub lines: Vec<usize>,
    pub inferred: bool,
    pub file_only: bool,
}

fn fingerprint(line: &str) -> [u8; 32] {
    Sha256::digest(line.as_bytes()).into()
}

#[derive(Deserialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS), ts(rename = "AttributionAuthor"))]
#[serde(rename_all = "camelCase")]
pub enum Author {
    Parent(Vec<String>),
    Worker(String),
}

/// Replace one author's projection atomically. The parent lists retained
/// workers so a rewind can remove their rows without waiting for a rescan.
/// Daemon revision numbers start over on restart, so they aren't durable keys.
pub fn replace(
    db: &Path,
    project: &str,
    session: &str,
    title: &str,
    author: &Author,
    edits: &[Edit],
) -> Result<()> {
    let mut conn = Connection::open(db)?;
    let tx = begin(&mut conn)?;
    write(&tx, project, session, title, author, edits)?;
    // A live projection supersedes any cached archive scan.
    tx.execute(
        "DELETE FROM saved_attribution WHERE project=? AND session=?",
        (project, session),
    )?;
    tx.commit()?;
    Ok(())
}

fn begin(conn: &mut Connection) -> rusqlite::Result<rusqlite::Transaction<'_>> {
    // Reserve the writer before inspecting the schema. Two deferred transactions
    // upgrading read locks to writes can fail immediately instead of waiting.
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS edits (
           project TEXT NOT NULL, session TEXT NOT NULL, title TEXT NOT NULL,
           path TEXT NOT NULL, call_id TEXT NOT NULL, model TEXT, timestamp TEXT,
           fingerprints BLOB NOT NULL
         );
         CREATE INDEX IF NOT EXISTS by_session ON edits(project, session);
         CREATE INDEX IF NOT EXISTS by_file ON edits(path);
         CREATE TABLE IF NOT EXISTS saved_attribution (
           project TEXT NOT NULL, session TEXT NOT NULL, stamp TEXT NOT NULL,
           PRIMARY KEY (project, session)
         ) WITHOUT ROWID;",
    )?;
    let version = tx.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))?;
    if version < 1 {
        tx.execute_batch("ALTER TABLE edits ADD COLUMN worker TEXT;")?;
    }
    if version < 2 {
        tx.execute_batch("ALTER TABLE edits ADD COLUMN inferred INTEGER NOT NULL DEFAULT 0; PRAGMA user_version=2;")?;
    }
    Ok(tx)
}

fn write(
    tx: &rusqlite::Transaction<'_>,
    project: &str,
    session: &str,
    title: &str,
    author: &Author,
    edits: &[Edit],
) -> Result<()> {
    let worker = match author {
        Author::Parent(handles) => {
            tx.execute(
                "DELETE FROM edits WHERE project=? AND session=? AND
                 (worker IS NULL OR worker NOT IN (SELECT value FROM json_each(?)))",
                params![project, session, serde_json::to_string(handles)?],
            )?;
            tx.execute(
                "UPDATE edits SET title=? WHERE project=? AND session=? AND title<>?",
                (title, project, session, title),
            )?;
            None
        }
        Author::Worker(handle) => {
            tx.execute(
                "DELETE FROM edits WHERE project=? AND session=? AND worker=?",
                (project, session, handle),
            )?;
            Some(handle)
        }
    };
    {
        let mut insert = tx.prepare(
            "INSERT INTO edits (project, session, title, path, call_id, model, timestamp, fingerprints, worker, inferred)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )?;
        for edit in edits {
            let hashes: Vec<_> = edit
                .additions
                .iter()
                .filter(|line| line.chars().any(char::is_alphanumeric))
                .map(|line| fingerprint(line))
                .collect();
            // Only a path-only shell hint has an empty fingerprint blob. A
            // stale line match still has fingerprints and must not become a hint.
            if !hashes.is_empty() || (edit.inferred && edit.additions.is_empty()) {
                insert.execute(params![
                    project,
                    session,
                    title,
                    edit.path,
                    edit.call_id,
                    edit.model,
                    edit.timestamp,
                    hashes.as_flattened(),
                    worker,
                    edit.inferred
                ])?;
            }
        }
    }
    Ok(())
}

#[derive(Default, Serialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS), ts(rename = "AttributionStats"))]
pub struct IndexStats {
    sessions: i64,
    files: i64,
    edits: i64,
}

/// Keep review anchors in the same database untouched.
pub fn manage_index(db: &Path, project: &str, clear: bool) -> Result<IndexStats> {
    if !db.try_exists()? {
        return Ok(IndexStats::default());
    }
    let mut conn = Connection::open(db)?;
    let tx = begin(&mut conn)?;
    let stats = tx.query_row(
        "SELECT count(DISTINCT session), count(DISTINCT path), count(*) FROM edits WHERE project=?",
        [project],
        |row| {
            Ok(IndexStats {
                sessions: row.get(0)?,
                files: row.get(1)?,
                edits: row.get(2)?,
            })
        },
    )?;
    if clear {
        tx.execute("DELETE FROM edits WHERE project=?", [project])?;
        tx.execute("DELETE FROM saved_attribution WHERE project=?", [project])?;
    }
    tx.commit()?;
    Ok(stats)
}

/// Return zero-based editor lines. Repeated text has no reliable position,
/// even if one occurrence still sits at the old line number.
pub fn lookup(db: &Path, path: &str, document: &str) -> Result<Vec<Match>> {
    let (mut edits, fingerprints) = candidates(db, &[path], None)?;
    for (edit, hit) in edits
        .iter_mut()
        .zip(fingerprints.match_lines(document, &[]))
    {
        edit.lines = hit.exact;
    }
    edits.retain(|hit| !hit.lines.is_empty());
    Ok(edits)
}

pub fn candidates(
    db: &Path,
    paths: &[impl AsRef<str>],
    projects: Option<&[String]>,
) -> Result<(Vec<Match>, Fingerprints)> {
    if !db.try_exists()? {
        return Ok(Default::default());
    }
    let conn = Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    // Another window can see the new file before its first transaction commits.
    if !conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='edits')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        return Ok(Default::default());
    }
    let metadata =
        match conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? {
            0 => "NULL, 0",
            1 => "worker, 0",
            _ => "worker, inferred",
        };
    let mut query = conn.prepare(&format!(
        "SELECT project, session, title, call_id, model, timestamp, fingerprints, {metadata}
         FROM edits WHERE path=? ORDER BY timestamp DESC, rowid DESC"
    ))?;
    let mut matches = Vec::new();
    let mut fingerprints = Vec::new();
    for path in paths {
        let path = path.as_ref();
        let mut rows = query.query([path])?;
        while let Some(row) = rows.next()? {
            let project_path = row.get(0)?;
            if projects.is_some_and(|allowed| !allowed.contains(&project_path)) {
                continue;
            }
            let (hashes, remainder) = row.get_ref(6)?.as_blob()?.as_chunks::<32>();
            if !remainder.is_empty() {
                return Err(Error::InvalidFingerprint);
            }
            fingerprints.push(hashes.to_vec());
            matches.push(Match {
                path: path.to_owned(),
                project_path,
                session_id: row.get(1)?,
                title: row.get(2)?,
                call_id: row.get(3)?,
                model: row.get(4)?,
                timestamp: row.get(5)?,
                worker: row.get(7)?,
                inferred: row.get(8)?,
                file_only: hashes.is_empty(),
                lines: Vec::new(),
            });
        }
    }
    Ok((matches, Fingerprints(fingerprints)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrupt_fingerprints_are_reported() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("edits.sqlite");
        replace(&db, "/work", "s", "", &Author::Parent(vec![]), &[])?;
        let conn = Connection::open(&db)?;
        conn.execute(
            "INSERT INTO edits (project, session, title, path, call_id, fingerprints) VALUES (?, ?, ?, ?, ?, ?)",
            params!["/work", "s", "", "/work/a", "call", &[1u8][..]],
        )?;
        assert!(matches!(
            candidates(&db, &["/work/a"], None),
            Err(Error::InvalidFingerprint)
        ));
        Ok(())
    }

    #[test]
    fn simultaneous_windows_keep_each_sessions_edits() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("edits.sqlite");
        let start = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            let db = &db;
            let start = &start;
            for session in ["a", "b", "c", "d"] {
                scope.spawn(move || {
                    start.wait();
                    let edit = Edit {
                        path: "/work/a".into(),
                        call_id: "call".into(),
                        model: None,
                        timestamp: None,
                        additions: vec!["shared line".into()],
                        inferred: false,
                    };
                    replace(db, "/work", session, "", &Author::Parent(vec![]), &[edit])
                        .expect("independent session write");
                });
            }
        });
        assert_eq!(lookup(&db, "/work/a", "shared line")?.len(), 4);
        Ok(())
    }

    #[test]
    fn replay_tracks_unique_lines_and_rewind_only_removes_one_session() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("edits.sqlite");
        let path = "/work/file";
        let _initializing = Connection::open(&db)?;
        assert!(lookup(&db, path, "first")?.is_empty());
        let edits = [Edit {
            path: path.into(),
            call_id: "call".into(),
            model: None,
            timestamp: None,
            additions: vec!["first".into(), "same".into(), "}".into(), "changed".into()],
            inferred: false,
        }];
        for session in ["a", "b", "b"] {
            replace(&db, "/work", session, "", &Author::Parent(vec![]), &edits)?;
        }
        let text = "inserted\r\nfirst\r\nsame\r\nsame\r\n}\r\nchanged!";
        assert!(lookup(&db, "/other/file", text)?.is_empty());
        let hits = lookup(&db, path, text)?;
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|hit| hit.lines == [1]));
        replace(&db, "/work", "b", "", &Author::Parent(vec![]), &[])?;
        let remaining = lookup(&db, path, text)?;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].session_id, "a");
        let worker = Author::Worker("critic:one".into());
        replace(&db, "/work", "a", "", &worker, &edits)?;
        replace(
            &db,
            "/work",
            "a",
            "renamed",
            &Author::Parent(vec!["critic:one".into()]),
            &edits,
        )?;
        let both = lookup(&db, path, text)?;
        assert_eq!(both.len(), 2);
        assert!(
            both.iter()
                .any(|hit| hit.worker.as_deref() == Some("critic:one") && hit.title == "renamed")
        );
        replace(&db, "/work", "a", "", &Author::Parent(vec![]), &edits)?;
        assert!(
            lookup(&db, path, text)?
                .iter()
                .all(|hit| hit.worker.is_none())
        );
        Ok(())
    }
}
