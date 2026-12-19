//! Optional, read-only view of Petal's private journal format. Never run
//! migrations, recover leases or acknowledge delivery. Child monitoring requires
//! a parent binding; explicit archive searches are project-scoped instead.
use rusqlite::{Connection, ErrorCode, OpenFlags, limits::Limit};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};

const PAGE: usize = 64;
const MAX_BYTES: usize = 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("No Petal state")]
    NoState,
    #[error("Empty Petal binding")]
    EmptyBinding,
    #[error("Unknown journal schema")]
    UnknownSchema,
    #[error("Wrong project")]
    WrongProject,
    #[error("Use /project-search TEXT (up to 512 bytes)")]
    InvalidSearch,
    #[error("Wrong parent")]
    WrongParent,
    #[error("Unexpected journal sequence")]
    InvalidSequence,
    #[error("Invalid message")]
    InvalidMessage,
    #[error("Invalid tool event")]
    InvalidToolEvent,
    #[error("Unknown tool status")]
    UnknownToolStatus,
    #[error("Unexpected state data")]
    UnexpectedStateData,
    #[error("Unknown activity")]
    UnknownActivity,
    #[error("Unknown result")]
    UnknownResult,
    #[error("Missing result")]
    MissingResult,
    #[error("Invalid result")]
    InvalidResult,
    #[error("Unrecognized answer")]
    InvalidAnswer,
    #[error("Unexpected result")]
    UnexpectedResult,
    #[error("Petal journal I/O failed")]
    Io(#[from] std::io::Error),
    #[error("Petal journal database operation failed")]
    Database(#[from] rusqlite::Error),
    #[error("Invalid Petal journal database value")]
    DatabaseValue(#[from] rusqlite::types::FromSqlError),
    #[error("Invalid Petal journal JSON")]
    Json(#[from] serde_json::Error),
    #[error("Petal journal sequence is out of range")]
    SequenceRange(#[from] std::num::TryFromIntError),
}

type Result<T> = std::result::Result<T, Error>;

pub enum Read {
    Page(Value),
    Retry,
    Unavailable,
}

fn state_dir() -> Option<PathBuf> {
    let state = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/state"))
        })?;
    Some(state.join("petal"))
}

fn path(cwd: &Path) -> Option<PathBuf> {
    let key = format!("{:x}", Sha256::digest(cwd.as_os_str().as_encoded_bytes()));
    Some(
        state_dir()?
            .join("conversations")
            .join(key)
            .join("index.sqlite"),
    )
}

// In picker mode Petal exposes a stable editor ID. Its first binding line
// names the current route, not the optional handoff or fork history.
pub fn route(cwd: &Path, editor: &str) -> Result<String> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    if !editor.starts_with("petal-") {
        return Ok(editor.to_owned());
    }
    let meta = cwd.metadata()?;
    let key = format!("dir:{}:{}\0{editor}", meta.dev(), meta.ino());
    let file = state_dir()
        .ok_or(Error::NoState)?
        .join("editor-sessions")
        .join(format!("{:x}", Sha256::digest(key.as_bytes())));
    let mut data = String::new();
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(file)?
        .take(8192)
        .read_to_string(&mut data)?;
    let id = data.lines().next().ok_or(Error::EmptyBinding)?;
    serde_json::from_str::<[String; 3]>(id)?;
    Ok(id.to_owned())
}

fn open(file: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::ZERO)?;
    db.set_limit(Limit::SQLITE_LIMIT_LENGTH, MAX_BYTES as i32)?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    Ok(db)
}

fn verify(tx: &Connection, cwd: &Path) -> Result<()> {
    let tables: i64 = tx.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type='table'
         AND name IN ('project_directory','child_bindings','child_activities')",
        [],
        |row| row.get(0),
    )?;
    if tables != 3 {
        return Err(Error::UnknownSchema);
    }
    verify_project(tx, cwd)
}

fn verify_project(tx: &Connection, cwd: &Path) -> Result<()> {
    let project: String =
        tx.query_row("SELECT cwd FROM project_directory WHERE id=1", [], |row| {
            row.get(0)
        })?;
    if Path::new(&project) != cwd {
        return Err(Error::WrongProject);
    }
    Ok(())
}

fn archive<T>(cwd: &Path, read: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let mut db = open(&path(cwd).ok_or(Error::NoState)?)?;
    // Unlike the periodic monitor, interactive reads don't retry on the next tick.
    db.busy_timeout(Duration::from_millis(250))?;
    let tx = db.transaction()?;
    verify_project(&tx, cwd)?;
    read(&tx)
}

/// Called only by an explicit editor search or an opted-in project memory tool.
pub fn search(cwd: &Path, query: &str) -> Result<String> {
    archive(cwd, |db| search_messages(db, query))
}

fn search_messages(db: &Connection, query: &str) -> Result<String> {
    if query.is_empty() || query.len() > 512 {
        return Err(Error::InvalidSearch);
    }
    let mut stmt = db.prepare(
        "SELECT m.rowid, s.title, s.model, m.role, snippet(message_search,0,'','','…',24)
         FROM message_search JOIN messages m ON m.rowid=message_search.rowid
         JOIN sessions s ON s.id=m.session_id
         WHERE message_search MATCH ?1 AND m.role IN ('user','assistant','tool')
         ORDER BY m.rowid DESC LIMIT 20",
    )?;
    let term = format!("\"{}\"", query.replace('"', "\"\""));
    let mut hits = Vec::new();
    for row in stmt.query_map([term], |r| {
        Ok(format!(
            "#{} · {} · {} · {}\n{}",
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?
        ))
    })? {
        let row = row?;
        hits.push(crate::presentation::code(
            &row[..row.floor_char_boundary(1024)],
        ));
    }
    Ok(if hits.is_empty() {
        "No matching Petal messages in this project.".into()
    } else {
        hits.join("\n\n")
    })
}

pub fn passage(cwd: &Path, reference: i64) -> Result<Value> {
    archive(cwd, |db| read_message(db, reference))
}

fn read_message(db: &Connection, reference: i64) -> Result<Value> {
    Ok(db.query_row(
        "SELECT s.title,s.model,m.role,substr(m.body,1,8192),length(m.body)>8192
         FROM messages m JOIN sessions s ON s.id=m.session_id
         WHERE m.rowid=?1 AND m.role IN ('user','assistant','tool')",
        [reference],
        |r| {
            Ok(json!({
                "reference":reference,
                "title":r.get::<_,String>(0)?,
                "model":r.get::<_,String>(1)?,
                "role":r.get::<_,String>(2)?,
                "text":r.get::<_,String>(3)?,
                "truncated":r.get::<_,bool>(4)?
            }))
        },
    )?)
}

/// The outer proxy knows the full route. Match it exactly, including the
/// account and model; never use a native ID alone to discover children.
pub fn discover(
    cwd: &Path,
    parent: &str,
    known: &HashSet<String>,
) -> Result<Vec<(String, String)>> {
    let mut db = open(&path(cwd).ok_or(Error::NoState)?)?;
    let tx = db.transaction()?;
    verify(&tx, cwd)?;
    let mut query =
        tx.prepare("SELECT child_id FROM child_bindings WHERE parent_id=?1 ORDER BY rowid")?;
    let mut tasks = tx.prepare(
        "SELECT substr(body,1,16384) FROM messages WHERE session_id=?1 AND role='user' ORDER BY rowid LIMIT 1")?;
    let mut new = Vec::new();
    for id in query.query_map([&parent], |row| row.get::<_, String>(0))? {
        let id = id?;
        if known.contains(&id) || id.len() > 2048 || id == parent {
            continue;
        }
        if let Ok(task) = tasks.query_row([&id], |row| row.get(0)) {
            new.push((id, task));
        }
        if new.len() == PAGE {
            break;
        }
    }
    Ok(new)
}

#[derive(Clone, Copy)]
pub enum Parent<'a> {
    Native(&'a str),
    Route(&'a str),
}

fn read_for(file: &Path, cwd: &Path, parent: Parent<'_>, child: &str, after: u64) -> Result<Value> {
    let mut db = open(file)?;
    let tx = db.transaction()?;
    verify(&tx, cwd)?;
    let owner: String = tx.query_row(
        "SELECT parent_id FROM child_bindings WHERE child_id=?1",
        [child],
        |row| row.get(0),
    )?;
    match parent {
        Parent::Route(id) if owner != id => return Err(Error::WrongParent),
        Parent::Route(_) => {}
        Parent::Native(id) => {
            let [account, model, native] = serde_json::from_str::<[String; 3]>(&owner)?;
            if account.is_empty() || model.is_empty() || native != id {
                return Err(Error::WrongParent);
            }
        }
    }

    let mut query = tx.prepare(
        "SELECT sequence,kind,data FROM child_activities
         WHERE child_id=?1 AND sequence>?2 ORDER BY sequence LIMIT ?3",
    )?;
    let mut rows = query.query(rusqlite::params![child, i64::try_from(after)?, PAGE as i64])?;
    let mut activities = Vec::new();
    let mut cursor = after;
    let mut bytes = 0;
    while let Some(row) = rows.next()? {
        let sequence = u64::try_from(row.get::<_, i64>(0)?)?;
        if sequence != cursor + 1 {
            return Err(Error::InvalidSequence);
        }
        let kind: String = row.get(1)?;
        let raw = row.get_ref(2)?.as_blob_or_null()?;
        bytes += raw.map_or(0, <[u8]>::len);
        if bytes > MAX_BYTES {
            break;
        }
        let data: Value = match raw {
            Some(bytes) if !bytes.is_empty() => serde_json::from_slice(bytes)?,
            _ => Value::Null,
        };
        match kind.as_str() {
            "agent_message" if !data["text"].is_string() => return Err(Error::InvalidMessage),
            "agent_message" => {}
            "tool_call" | "tool_call_update" | "tool_call_content_chunk" => {
                if !data["toolCallId"].as_str().is_some_and(|s| !s.is_empty())
                    || data["sessionUpdate"] != kind
                {
                    return Err(Error::InvalidToolEvent);
                }
                if !data.get("status").is_none_or(|v| {
                    matches!(
                        v.as_str(),
                        Some("pending" | "in_progress" | "completed" | "failed")
                    )
                }) {
                    return Err(Error::UnknownToolStatus);
                }
            }
            "running" | "needs_input" if !data.is_null() => return Err(Error::UnexpectedStateData),
            "running" | "needs_input" => {}
            _ => return Err(Error::UnknownActivity),
        }
        cursor = sequence;
        activities.push(json!({"sequence":sequence,"kind":kind,"data":data}));
    }
    // Drain prior pages before publishing the terminal answer.
    if activities.len() == PAGE || bytes > MAX_BYTES {
        return Ok(json!({"activities":activities,"nextAfter":cursor}));
    }
    let (status, raw): (Option<String>, Option<Vec<u8>>) = tx.query_row(
        "SELECT result_status,result_data FROM child_bindings WHERE child_id=?1 AND parent_id=?2",
        [child, &owner],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let mut page = json!({"activities":activities,"nextAfter":cursor});
    if let Some(status) = status {
        if !matches!(status.as_str(), "completed" | "failed" | "cancelled") {
            return Err(Error::UnknownResult);
        }
        let data: Value = serde_json::from_slice(raw.as_deref().ok_or(Error::MissingResult)?)?;
        if !data.is_object()
            || !["answer", "error"]
                .iter()
                .all(|key| data.get(key).is_none_or(Value::is_string))
        {
            return Err(Error::InvalidResult);
        }
        if status == "completed" && !data["answer"].is_string() {
            return Err(Error::InvalidAnswer);
        }
        page["result"] = json!({"status":status,"data":data});
    } else {
        if raw.is_some() {
            return Err(Error::UnexpectedResult);
        }
        let status: String = tx.query_row(
            "SELECT coalesce((SELECT kind FROM child_activities WHERE child_id=?1
             AND kind IN ('running','needs_input') ORDER BY sequence DESC LIMIT 1),'running')",
            [child],
            |row| row.get(0),
        )?;
        page["status"] = json!(status);
    }
    Ok(page)
}

pub fn poll(cwd: &Path, parent: Parent<'_>, pending: Vec<(String, u64)>) -> Vec<(String, Read)> {
    let file = path(cwd);
    pending
        .into_iter()
        .map(|(child, after)| {
            let result = file
                .as_deref()
                .ok_or(Error::NoState)
                .and_then(|file| read_for(file, cwd, parent, &child, after));
            let outcome = match result {
                Ok(page) => Read::Page(page),
                Err(Error::Database(e))
                    if matches!(
                        e.sqlite_error_code(),
                        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
                    ) =>
                {
                    Read::Retry
                }
                Err(_) => Read::Unavailable,
            };
            (child, outcome)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(file: &Path, cwd: &Path, parent: &str, child: &str, after: u64) -> Result<Value> {
        read_for(file, cwd, Parent::Native(parent), child, after)
    }

    fn fixture(path: &Path) -> Connection {
        let db = Connection::open(path).unwrap();
        db.execute_batch(r#"
            CREATE TABLE project_directory(id INTEGER PRIMARY KEY, cwd TEXT);
            INSERT INTO project_directory VALUES(1,'/project');
            CREATE TABLE child_bindings(child_id TEXT PRIMARY KEY, parent_id TEXT,
                result_status TEXT, result_data BLOB, result_consumed INTEGER DEFAULT 0);
            INSERT INTO child_bindings(child_id,parent_id) VALUES('worker','["account","model","parent"]');
            CREATE TABLE child_activities(child_id TEXT, sequence INTEGER, kind TEXT, data BLOB);
            INSERT INTO child_activities VALUES('worker',1,'needs_input',NULL);
        "#).unwrap();
        db
    }

    #[test]
    fn archive_filters_roles_even_for_direct_references() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("index.sqlite");
        fixture(&file).execute_batch("
            CREATE TABLE sessions(id TEXT,title TEXT,model TEXT);
            INSERT INTO sessions VALUES('a','First','one'),('b','Second','two');
            CREATE TABLE messages(rowid INTEGER PRIMARY KEY,session_id TEXT,role TEXT,body TEXT);
            INSERT INTO messages VALUES(1,'a','user','orchard violet'),
                (2,'b','assistant','orchard blue'),(3,'a','system','orchard secret');
            CREATE VIRTUAL TABLE message_search USING fts5(body,content='messages',content_rowid='rowid');
            INSERT INTO message_search(message_search) VALUES('rebuild');
        ").unwrap();
        let db = open(&file).unwrap();
        let hits = search_messages(&db, "orchard").unwrap();
        assert!(hits.contains("violet") && hits.contains("blue") && !hits.contains("secret"));
        assert!(
            !search_messages(&db, "violet OR blue")
                .unwrap()
                .contains("orchard")
        );
        assert_eq!(read_message(&db, 2).unwrap()["text"], "orchard blue");
        assert!(read_message(&db, 3).is_err());
    }

    #[test]
    fn observes_permissions_and_completion_without_consuming() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("index.sqlite");
        let db = fixture(&file);
        let page = |cursor| read(&file, Path::new("/project"), "parent", "worker", cursor).unwrap();
        assert_eq!(page(0)["status"], "needs_input");
        db.execute_batch(r#"
            INSERT INTO child_activities VALUES('worker',2,'running',NULL);
            INSERT INTO child_activities VALUES('worker',3,'agent_message',CAST('{"text":"reply"}' AS BLOB));
        "#).unwrap();
        assert_eq!(page(1)["status"], "running");
        db.execute_batch(
            r#"UPDATE child_bindings SET result_status='completed',
            result_data=CAST('{"answer":"reply"}' AS BLOB)"#,
        )
        .unwrap();
        let done = page(2);
        assert_eq!(done["activities"][0]["sequence"], 3);
        assert_eq!(done["result"]["data"]["answer"], "reply");
        assert_eq!(
            db.query_row("SELECT result_consumed FROM child_bindings", [], |row| row
                .get::<_, i64>(
                0
            ))
            .unwrap(),
            0
        );
    }

    #[test]
    fn rejects_missing_mismatched_or_incompatible_journals() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("index.sqlite");
        let check = || read(&file, Path::new("/project"), "parent", "worker", 0);
        assert!(check().is_err());
        assert!(!file.exists());
        let db = fixture(&file);
        assert!(read(&file, Path::new("/wrong"), "parent", "worker", 0).is_err());
        assert!(read(&file, Path::new("/project"), "other", "worker", 0).is_err());
        assert!(read(&file, Path::new("/project"), "parent", "other", 0).is_err());
        db.execute_batch("BEGIN EXCLUSIVE").unwrap();
        let error = check().unwrap_err();
        assert!(matches!(
            error,
            Error::Database(ref source)
                if source.sqlite_error_code() == Some(ErrorCode::DatabaseBusy)
        ));
        db.execute_batch("ROLLBACK").unwrap();
        for mutation in [
            "UPDATE child_activities SET sequence=3",
            "UPDATE child_activities SET kind='unknown'",
            "UPDATE child_activities SET kind='agent_message', data=x'FF'",
            "UPDATE child_bindings SET result_status='completed', result_data=CAST('[]' AS BLOB)",
            "ALTER TABLE child_activities RENAME COLUMN sequence TO changed",
        ] {
            let changed = dir.path().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
            fixture(&changed).execute_batch(mutation).unwrap();
            assert!(
                read(&changed, Path::new("/project"), "parent", "worker", 0).is_err(),
                "{mutation}"
            );
        }
    }
}
