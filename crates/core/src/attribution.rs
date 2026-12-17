use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    pub path: String,
    pub call_id: String,
    pub model: Option<String>,
    pub timestamp: Option<String>,
    pub additions: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Match {
    pub project_path: String,
    pub session_id: String,
    pub title: String,
    pub call_id: String,
    pub model: Option<String>,
    pub timestamp: Option<String>,
    pub lines: Vec<usize>,
}

fn fingerprint(line: &str) -> [u8; 32] {
    Sha256::digest(line.as_bytes()).into()
}

/// Replace one session's projection atomically, including after a rewind.
/// Daemon revision numbers start over on restart, so they aren't durable keys.
pub fn replace(db: &Path, project: &str, session: &str, title: &str, edits: &[Edit]) -> Result<()> {
    let mut conn = Connection::open(db)?;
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
         CREATE INDEX IF NOT EXISTS by_file ON edits(path);",
    )?;
    tx.execute(
        "DELETE FROM edits WHERE project=? AND session=?",
        (project, session),
    )?;
    {
        let mut insert = tx.prepare("INSERT INTO edits VALUES (?, ?, ?, ?, ?, ?, ?, ?)")?;
        for edit in edits {
            let hashes: Vec<_> = edit
                .additions
                .iter()
                .filter(|line| line.chars().any(char::is_alphanumeric))
                .map(|line| fingerprint(line))
                .collect();
            if !hashes.is_empty() {
                insert.execute(params![
                    project,
                    session,
                    title,
                    edit.path,
                    edit.call_id,
                    edit.model,
                    edit.timestamp,
                    hashes.as_flattened()
                ])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

/// Return zero-based editor lines. Repeated text has no reliable position,
/// even if one occurrence still sits at the old line number.
pub fn lookup(db: &Path, path: &str, document: &str) -> Result<Vec<Match>> {
    if !db.try_exists()? {
        return Ok(Vec::new());
    }
    let conn = Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    // Another window can see the new file before its first transaction commits.
    if !conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='edits')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        return Ok(Vec::new());
    }
    let mut query = conn.prepare(
        "SELECT project, session, title, call_id, model, timestamp, fingerprints
         FROM edits WHERE path=? ORDER BY timestamp DESC, rowid DESC",
    )?;
    let mut rows = query.query([path])?;
    let mut matches = Vec::new();
    let mut positions = HashMap::new();
    while let Some(row) = rows.next()? {
        if positions.is_empty() {
            for (i, line) in document.lines().enumerate() {
                positions
                    .entry(fingerprint(line))
                    .and_modify(|pos| *pos = None)
                    .or_insert(Some(i));
            }
        }
        let hashes = row.get_ref(6)?.as_blob()?;
        ensure!(
            hashes.len() % 32 == 0,
            "Invalid attribution fingerprint data"
        );
        let mut lines: Vec<_> = hashes
            .chunks_exact(32)
            .filter_map(|hash| positions.get(hash).copied().flatten())
            .collect();
        lines.sort_unstable();
        lines.dedup();
        if !lines.is_empty() {
            matches.push(Match {
                project_path: row.get(0)?,
                session_id: row.get(1)?,
                title: row.get(2)?,
                call_id: row.get(3)?,
                model: row.get(4)?,
                timestamp: row.get(5)?,
                lines,
            });
        }
    }
    Ok(matches)
}

#[cfg(test)]
mod tests {
    use super::*;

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
                    };
                    replace(db, "/work", session, "", &[edit]).expect("independent session write");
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
        }];
        for session in ["a", "b", "b"] {
            replace(&db, "/work", session, "", &edits)?;
        }
        let text = "inserted\r\nfirst\r\nsame\r\nsame\r\n}\r\nchanged!";
        assert!(lookup(&db, "/other/file", text)?.is_empty());
        let hits = lookup(&db, path, text)?;
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|hit| hit.lines == [1]));
        replace(&db, "/work", "b", "", &[])?;
        let remaining = lookup(&db, path, text)?;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].session_id, "a");
        Ok(())
    }
}
