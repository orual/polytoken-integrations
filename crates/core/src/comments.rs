use anyhow::Result;
use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::path::Path;

/// UTF-16 offsets in a submitted prompt, never a second copy of editor text.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Anchor {
    pub id: String,
    pub path: String,
    pub digest: String,
    pub comment_start: u32,
    pub comment_end: u32,
    pub quote_start: u32,
    pub quote_end: u32,
    pub context: Option<String>,
}

fn has_context(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('comment_anchors') WHERE name='context')",
        [],
        |row| row.get(0),
    )
}

pub fn save(db: &Path, project: &str, session: &str, anchors: &[Anchor]) -> Result<()> {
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
    if !has_context(&tx)? {
        tx.execute("ALTER TABLE comment_anchors ADD COLUMN context TEXT", [])?;
    }
    for anchor in anchors {
        tx.execute(
            "INSERT INTO comment_anchors VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
                anchor.context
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
    let context = if has_context(&conn)? {
        "context"
    } else {
        "NULL"
    };
    let mut query = conn.prepare(&format!(
        "SELECT id, path, digest, comment_start, comment_end, quote_start, quote_end, {context}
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
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn remove(db: &Path, project: &str, session: &str, id: &str) -> Result<()> {
    let conn = Connection::open(db)?;
    conn.execute(
        "DELETE FROM comment_anchors WHERE project=? AND session=? AND id=?",
        (project, session, id),
    )?;
    Ok(())
}
