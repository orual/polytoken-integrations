use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
}

type Result<T> = std::result::Result<T, Error>;

/// UTF-16 offsets in a submitted prompt, never a second copy of editor text.
#[derive(Serialize, Deserialize)]
#[cfg_attr(
    feature = "ts-rs",
    derive(ts_rs::TS),
    ts(rename = "CommentAnchor", optional_fields)
)]
#[serde(rename_all = "camelCase")]
pub struct Anchor {
    pub id: String,
    pub path: String,
    pub digest: String,
    pub comment_start: u32,
    pub comment_end: u32,
    pub quote_start: u32,
    pub quote_end: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript: Option<String>,
}

fn has_column(conn: &Connection, name: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('comment_anchors') WHERE name=?)",
        [name],
        |row| row.get(0),
    )
}

pub fn save(db: &Path, project: &str, session: &str, anchors: &[Anchor]) -> rusqlite::Result<()> {
    let mut conn = Connection::open(db)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS comment_anchors (
           project TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL,
           path TEXT NOT NULL, digest TEXT NOT NULL,
           comment_start INTEGER NOT NULL, comment_end INTEGER NOT NULL,
           quote_start INTEGER NOT NULL, quote_end INTEGER NOT NULL,
           PRIMARY KEY (project, session, id)
         ) WITHOUT ROWID;",
    )?;
    for column in ["context", "transcript"] {
        if !has_column(&tx, column)? {
            tx.execute(
                &format!("ALTER TABLE comment_anchors ADD COLUMN {column} TEXT"),
                [],
            )?;
        }
    }
    for anchor in anchors {
        tx.execute(
            "INSERT INTO comment_anchors
             (project, session, id, path, digest, comment_start, comment_end,
              quote_start, quote_end, context, transcript)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                project,
                session,
                anchor.id,
                anchor.path,
                anchor.digest,
                anchor.comment_start,
                anchor.comment_end,
                anchor.quote_start,
                anchor.quote_end,
                anchor.context,
                anchor.transcript
            ],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn load(db: &Path, project: &str, session: &str) -> Result<Vec<Anchor>> {
    if !db.try_exists()? {
        return Ok(Vec::new());
    }
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='comment_anchors')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        return Ok(Vec::new());
    }
    let mut columns = String::new();
    for column in ["context", "transcript"] {
        columns.push_str(", ");
        columns.push_str(if has_column(&conn, column)? {
            column
        } else {
            "NULL"
        });
    }
    let mut query = conn.prepare(&format!(
        "SELECT id, path, digest, comment_start, comment_end, quote_start, quote_end{columns}
         FROM comment_anchors WHERE project=? AND session=?",
    ))?;
    let rows = query.query_map((project, session), |row| {
        Ok(Anchor {
            id: row.get(0)?,
            path: row.get(1)?,
            digest: row.get(2)?,
            comment_start: row.get(3)?,
            comment_end: row.get(4)?,
            quote_start: row.get(5)?,
            quote_end: row.get(6)?,
            context: row.get(7)?,
            transcript: row.get(8)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn remove(db: &Path, project: &str, session: &str, id: &str) -> rusqlite::Result<()> {
    let conn = Connection::open(db)?;
    conn.execute(
        "DELETE FROM comment_anchors WHERE project=? AND session=? AND id=?",
        (project, session, id),
    )?;
    Ok(())
}
