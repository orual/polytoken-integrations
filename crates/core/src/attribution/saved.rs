use super::{Author, Edit, begin, write};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension};
use rustix::fs::{Mode, OFlags, open, openat};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{BufRead, BufReader},
    os::unix::fs::MetadataExt,
    path::Path,
};

// The public projection used by search omits write_target and live_display.
// Decode only the fields needed to match successful calls to their results.
#[derive(Deserialize)]
struct Record {
    message: Message,
    attribution: Option<Attribution>,
}

#[derive(Deserialize)]
struct Attribution {
    model: Option<String>,
}

#[derive(Deserialize)]
struct Message {
    #[serde(rename = "type")]
    kind: String,
    emitted_at: Option<String>,
    handle: Option<String>,
    model: Option<String>,
    blocks: Option<Vec<Call>>,
    results: Option<Vec<Receipt>>,
}

#[derive(Deserialize)]
struct Call {
    #[serde(rename = "type")]
    kind: String,
    id: Option<String>,
    name: Option<String>,
}

#[derive(Deserialize)]
struct Receipt {
    tool_use_id: String,
    is_error: Option<bool>,
    write_target: Option<String>,
    live_display: Option<Display>,
}

#[derive(Deserialize)]
struct Display {
    diff_preview: Option<Preview>,
}

#[derive(Deserialize)]
struct Preview {
    lines: Vec<Line>,
}

#[derive(Deserialize)]
struct Line {
    added: Option<String>,
}

#[derive(Default)]
struct History {
    edits: Vec<Edit>,
    workers: BTreeMap<String, Option<String>>,
}

fn read(dir: &File, name: &str, worker_model: Option<&str>) -> Result<History> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let file = File::from(openat(dir, name, flags, Mode::empty())?);
    ensure!(file.metadata()?.is_file(), "Not a session log");
    let mut history = History::default();
    let mut calls = HashMap::new();
    for line in BufReader::new(file).lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        // Worker sidecars may contain bare messages rather than v1 envelopes.
        let (message, model) = match serde_json::from_str::<Record>(&line) {
            Ok(record) => (record.message, record.attribution.and_then(|a| a.model)),
            Err(_) if name != "log.jsonl" => (serde_json::from_str(&line)?, None),
            Err(error) => return Err(error.into()),
        };
        match message.kind.as_str() {
            "assistant" => {
                for call in message.blocks.unwrap_or_default() {
                    if call.kind == "tool_use"
                        && matches!(
                            call.name.as_deref(),
                            Some(
                                "file_write"
                                    | "file_edit_search_replace"
                                    | "file_edit_hashline"
                                    | "patch_edit"
                            )
                        )
                        && let Some(id) = call.id
                    {
                        calls.insert(id, (model.clone(), message.emitted_at.clone()));
                    }
                }
            }
            "tool_result" => {
                for result in message.results.unwrap_or_default() {
                    let Some((model, timestamp)) = calls.remove(&result.tool_use_id) else {
                        continue;
                    };
                    let Some(path) = result.write_target else {
                        continue;
                    };
                    if result.is_error == Some(true) || !Path::new(&path).is_absolute() {
                        continue;
                    }
                    let Some(preview) = result.live_display.and_then(|d| d.diff_preview) else {
                        continue;
                    };
                    history.edits.push(Edit {
                        path,
                        call_id: result.tool_use_id,
                        model: model.or_else(|| worker_model.map(str::to_owned)),
                        timestamp,
                        additions: preview
                            .lines
                            .into_iter()
                            .filter_map(|line| line.added)
                            .collect(),
                    });
                }
            }
            "subagent_spawn" | "subagent_spawn_v0" | "subagent_spawn_v1" | "subagent_spawn_v2" => {
                if let Some(handle) = message.handle {
                    history.workers.insert(handle, message.model);
                }
            }
            _ => {}
        }
    }
    Ok(history)
}

fn stamp(dir: &Path, title: &str) -> Result<String> {
    let mut logs = BTreeMap::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name == "log.jsonl" || name.starts_with("subagent-") && name.ends_with(".jsonl") {
            let m = entry.metadata()?;
            logs.insert(
                name.to_owned(),
                (m.ino(), m.len(), m.mtime(), m.mtime_nsec()),
            );
        }
    }
    Ok(serde_json::to_string(&(title, logs))?)
}

/// Refresh one workspace session without attaching to its daemon. Read logs
/// outside the writer lock and never commit a partial or changing snapshot.
pub fn index_saved(
    db: &Path,
    root: &Path,
    project: &str,
    session: &str,
    title: &str,
) -> Result<bool> {
    ensure!(
        !session.is_empty()
            && session
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')),
        "Invalid session ID"
    );
    let path = root.join(session);
    let dir = File::from(open(
        &path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW,
        Mode::empty(),
    )?);
    let version = stamp(&path, title)?;
    let mut conn = Connection::open(db)?;
    if conn.table_exists(None, "saved_attribution")?
        && conn
            .query_row(
                "SELECT 1 FROM saved_attribution WHERE project=? AND session=? AND stamp=?",
                (project, session, &version),
                |_| Ok(()),
            )
            .optional()?
            .is_some()
    {
        return Ok(false);
    }
    let parent = read(&dir, "log.jsonl", None)?;
    let mut workers = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (handle, model) in &parent.workers {
        let safe: String = handle
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let name = format!("subagent-{safe}.jsonl");
        ensure!(seen.insert(name.clone()), "Ambiguous subagent log name");
        if !path.join(&name).try_exists()? {
            continue;
        }
        let child = read(&dir, &name, model.as_deref())?;
        workers.push((Author::Worker(handle.clone()), child.edits));
    }
    let tx = begin(&mut conn)?;
    ensure!(
        version == stamp(&path, title)?,
        "Session changed during indexing"
    );
    write(
        &tx,
        project,
        session,
        title,
        &Author::Parent(Vec::new()),
        &parent.edits,
    )?;
    for (author, edits) in workers {
        write(&tx, project, session, title, &author, &edits)?;
    }
    tx.execute(
        "INSERT OR REPLACE INTO saved_attribution VALUES (?, ?, ?)",
        (project, session, version),
    )?;
    tx.commit()?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attribution::lookup;
    use std::os::unix::fs::symlink;

    #[test]
    fn incomplete_or_redirected_history_does_not_replace_valid_attribution() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("session");
        fs::create_dir(&dir)?;
        let db = root.path().join("index.sqlite");
        let log = dir.join("log.jsonl");
        let scan = || index_saved(&db, root.path(), "/project", "session", "Example");
        let history = concat!(
            r#"{"attribution":{"model":"writer"},"message":{"type":"assistant","blocks":[{"type":"tool_use","id":"a","name":"file_write","input":{"content":"private input"}}]}}"#,
            "\n",
            r#"{"message":{"type":"tool_result","results":[{"tool_use_id":"a","write_target":"/project/a","live_display":{"diff_preview":{"lines":[{"added":"unique result"}]}}}]}}"#,
            "\n"
        );
        fs::write(&log, history)?;
        assert!(scan()?);
        let hits = || lookup(&db, "/project/a", "unique result");
        assert_eq!(hits()?[0].model.as_deref(), Some("writer"));
        let stored = fs::read(&db)?;
        for text in ["private input", "unique result"] {
            assert!(
                !stored
                    .windows(text.len())
                    .any(|part| part == text.as_bytes())
            );
        }
        fs::write(&log, "{\"message\":")?;
        assert!(scan().is_err());
        assert_eq!(hits()?.len(), 1);
        fs::remove_file(&log)?;
        symlink("/dev/null", &log)?;
        assert!(scan().is_err());
        assert_eq!(hits()?.len(), 1);
        fs::remove_file(&log)?;
        fs::write(
            &log,
            history.replace("\"write_target\"", "\"is_error\":true,\"write_target\""),
        )?;
        assert!(scan()?);
        assert!(hits()?.is_empty());
        Ok(())
    }
}
