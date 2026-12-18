use super::{Author, Edit, Error, Result, begin, write};
use rusqlite::{Connection, OptionalExtension};
use rustix::fs::{Mode, OFlags, open, openat};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{BufRead, BufReader},
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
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
    #[serde(default)]
    delta: Value,
    #[serde(default)]
    launch: Value,
}

#[derive(Deserialize)]
struct Call {
    #[serde(rename = "type")]
    kind: String,
    id: Option<String>,
    name: Option<String>,
    #[serde(default)]
    input: Value,
}

struct PendingEdit {
    tool: String,
    input: Value,
    cwd: Option<PathBuf>,
    model: Option<String>,
    timestamp: Option<String>,
}

impl PendingEdit {
    fn target(&self, project: &Path, preview: &Value) -> Option<String> {
        let path = self.input["path"].as_str()?;
        if path.is_empty() || preview["new_path"].as_str()? != path {
            return None;
        }
        let path = Path::new(path);
        if path.components().any(|part| part == Component::ParentDir) {
            return None;
        }
        project.join(path).to_str().map(str::to_owned)
    }

    fn complete_write(&self, preview: &mut Value) {
        if self.tool != "file_write" {
            return;
        }
        let Some(omitted) = preview["omitted_line_count"].as_u64().filter(|n| *n > 0) else {
            return;
        };
        let Some(content) = self.input["content"].as_str() else {
            return;
        };
        let Some(lines) = preview["lines"].as_array_mut() else {
            return;
        };
        let mut written = content.lines();
        if lines.is_empty()
            || !lines.iter().all(|line| {
                line["added"]
                    .as_str()
                    .is_some_and(|text| written.next() == Some(text))
            })
            || written.clone().count() as u64 != omitted
        {
            return;
        }
        lines.extend(written.map(|text| json!({"added": text})));
        preview["omitted_line_count"] = json!(0);
    }
}

#[derive(Deserialize)]
struct Receipt {
    tool_use_id: String,
    #[serde(default)]
    content: Value,
    is_error: Option<bool>,
    write_target: Option<String>,
    live_display: Option<Display>,
}

#[derive(Deserialize)]
struct Display {
    diff_preview: Option<Value>,
}

#[derive(Default)]
struct History {
    edits: Vec<Edit>,
    workers: BTreeMap<String, Worker>,
    previews: Vec<SavedPreview>,
}

pub struct SavedPreview {
    pub call_id: String,
    pub tool: String,
    pub preview: Value,
}

struct Worker {
    model: Option<String>,
    cwd: Option<PathBuf>,
}

fn read(
    dir: &File,
    name: &str,
    project: &Path,
    worker: Option<&Worker>,
    preview_path: Option<&str>,
) -> Result<History> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let file = File::from(openat(dir, name, flags, Mode::empty())?);
    if !file.metadata()?.is_file() {
        return Err(Error::NotSessionLog);
    }
    let mut history = History::default();
    let mut calls = HashMap::new();
    let launch = match worker {
        Some(worker) => worker.cwd.as_deref(),
        None if name == "log.jsonl" => Some(project),
        None => None,
    };
    let mut stack = Vec::new();
    for line in BufReader::new(file).lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        // Legacy parent logs and worker sidecars contain bare messages.
        let (message, model) = match serde_json::from_str::<Record>(&line) {
            Ok(record) => (record.message, record.attribution.and_then(|a| a.model)),
            Err(_) => (serde_json::from_str(&line)?, None),
        };
        match message.kind.as_str() {
            "context_cleared" => stack.clear(),
            "state_update" => match message.delta["type"].as_str() {
                Some("pushd") => stack.push(message.delta["path"].as_str().map(PathBuf::from)),
                Some("popd") => {
                    stack.pop();
                }
                _ => {}
            },
            "assistant" => {
                for call in message.blocks.unwrap_or_default() {
                    if let Some(tool) = call.name
                        && call.kind == "tool_use"
                        && matches!(
                            tool.as_str(),
                            "file_write"
                                | "file_edit_search_replace"
                                | "file_edit_hashline"
                                | "patch_edit"
                                | "shell_exec"
                        )
                        && let Some(id) = call.id
                    {
                        calls.insert(
                            id,
                            PendingEdit {
                                tool,
                                input: call.input,
                                cwd: stack
                                    .last()
                                    .cloned()
                                    .unwrap_or_else(|| launch.map(Path::to_owned)),
                                model: model.clone(),
                                timestamp: message.emitted_at.clone(),
                            },
                        );
                    }
                }
            }
            "tool_result" => {
                for result in message.results.unwrap_or_default() {
                    let Some(call) = calls.remove(&result.tool_use_id) else {
                        continue;
                    };
                    if result.is_error == Some(true) {
                        continue;
                    }
                    let model = call.model.clone().or_else(|| worker?.model.clone());
                    if call.tool == "shell_exec" {
                        let Some(command) = call.input["command"].as_str() else {
                            continue;
                        };
                        let output = result
                            .content
                            .as_str()
                            .or_else(|| result.content["text"].as_str())
                            .and_then(|text| text.strip_prefix("exit_code=0\nstdout:\n"));
                        let Some((_, stderr)) =
                            output.and_then(|text| text.split_once("\nstderr:\n"))
                        else {
                            continue;
                        };
                        if preview_path.is_some() || call.input["background"] == true {
                            continue;
                        }
                        for write in
                            super::shell_writes(project, call.cwd.as_deref(), command, stderr)
                        {
                            history.edits.push(Edit {
                                path: write.path,
                                additions: write.additions,
                                inferred: true,
                                call_id: result.tool_use_id.clone(),
                                model: model.clone(),
                                timestamp: call.timestamp.clone(),
                            });
                        }
                        continue;
                    }
                    let Some(mut preview) = result.live_display.and_then(|d| d.diff_preview) else {
                        continue;
                    };
                    // A worker may have run in an isolated worktree.
                    let Some(path) = result.write_target.or_else(|| {
                        if name != "log.jsonl" {
                            return None;
                        }
                        call.target(project, &preview)
                    }) else {
                        continue;
                    };
                    if !Path::new(&path).is_absolute()
                        || preview_path.is_some_and(|filter| path != filter)
                    {
                        continue;
                    }
                    call.complete_write(&mut preview);
                    if preview_path.is_some() {
                        history.previews.push(SavedPreview {
                            call_id: result.tool_use_id,
                            tool: call.tool,
                            preview,
                        });
                        continue;
                    }
                    let Some(lines) = preview["lines"].as_array() else {
                        continue;
                    };
                    history.edits.push(Edit {
                        path,
                        call_id: result.tool_use_id,
                        model,
                        inferred: false,
                        timestamp: call.timestamp,
                        additions: lines
                            .iter()
                            .filter_map(|line| line["added"].as_str().map(str::to_owned))
                            .collect(),
                    });
                }
            }
            "subagent_spawn" | "subagent_spawn_v0" | "subagent_spawn_v1" | "subagent_spawn_v2" => {
                if let Some(handle) = message.handle {
                    history.workers.insert(
                        handle,
                        Worker {
                            model: message.model,
                            cwd: message.launch["cwd"].as_str().map(PathBuf::from),
                        },
                    );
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
    // Include the projection version so previously skipped edits are rescanned.
    Ok(serde_json::to_string(&(4, title, logs))?)
}

fn session_dir(root: &Path, session: &str) -> Result<(File, PathBuf)> {
    if session.is_empty()
        || !session
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err(Error::InvalidSessionId);
    }
    let mut path = root.join(session);
    if root.ends_with("sessions-v1") && !path.try_exists()? {
        path = root.with_file_name("sessions").join(session);
    }
    let dir = File::from(open(
        &path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW,
        Mode::empty(),
    )?);
    Ok((dir, path))
}

fn worker_log(handle: &str) -> String {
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
    format!("subagent-{safe}.jsonl")
}

/// Read only this file's edit previews; never persist their contents in the index.
pub fn saved_previews(
    root: &Path,
    project: &str,
    session: &str,
    worker: Option<&str>,
    path: &str,
) -> Result<Vec<SavedPreview>> {
    let (dir, _) = session_dir(root, session)?;
    let name = worker.map(worker_log).unwrap_or_else(|| "log.jsonl".into());
    Ok(read(&dir, &name, Path::new(project), None, Some(path))?.previews)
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
    let (dir, path) = session_dir(root, session)?;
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
    let parent = read(&dir, "log.jsonl", Path::new(project), None, None)?;
    let mut workers = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (handle, worker) in &parent.workers {
        let name = worker_log(handle);
        if !seen.insert(name.clone()) {
            return Err(Error::AmbiguousSubagentLog);
        }
        if !path.join(&name).try_exists()? {
            continue;
        }
        let child = read(&dir, &name, Path::new(project), Some(worker), None)?;
        workers.push((Author::Worker(handle.clone()), child.edits));
    }
    let tx = begin(&mut conn)?;
    if version != stamp(&path, title)? {
        return Err(Error::SessionChanged);
    }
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
    fn invalid_session_id_is_rejected() {
        assert!(matches!(
            session_dir(Path::new("/unused"), "../outside"),
            Err(Error::InvalidSessionId)
        ));
    }

    #[test]
    fn legacy_writes_require_matching_paths_and_a_confirmed_prefix() -> Result<()> {
        let root = tempfile::tempdir()?;
        let logs = root.path().join("sessions-v1");
        let legacy = root.path().join("sessions/session");
        fs::create_dir_all(&legacy)?;
        let db = root.path().join("index.sqlite");
        let mut records = Vec::new();
        for (id, target, prefix) in [
            ("created", "created", "first"),
            ("wrong", "other", "first"),
            ("clipped", "clipped", "different"),
            ("../escape", "../escape", "first"),
        ] {
            records.push(
                json!({"type":"assistant","blocks":[{
                    "type":"tool_use","id":id,"name":"file_write",
                    "input":{"path":id,"content":"first\nlast\n"}
                }]})
                .to_string(),
            );
            records.push(
                json!({"type":"tool_result","results":[{
                    "tool_use_id":id,"live_display":{"diff_preview":{
                        "new_path":target,"lines":[{"added":prefix}],"omitted_line_count":1
                    }}
                }]})
                .to_string(),
            );
        }
        fs::write(legacy.join("log.jsonl"), records.join("\n"))?;
        index_saved(&db, &logs, "/project", "session", "Test")?;
        let stats = super::super::manage_index(&db, "/project", false)?;
        assert_eq!(stats.edits, 2);
        assert_eq!(lookup(&db, "/project/created", "last")?.len(), 1);
        assert!(lookup(&db, "/project/clipped", "last")?.is_empty());
        let previews = saved_previews(&logs, "/project", "session", None, "/project/created")?;
        assert_eq!(previews[0].preview["lines"][1]["added"], "last");
        assert_eq!(previews[0].preview["omitted_line_count"], 0);
        Ok(())
    }

    #[test]
    fn clearing_one_project_preserves_other_projects_and_review_anchors() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("session");
        fs::create_dir(&dir)?;
        let db = root.path().join("index.sqlite");
        fs::write(
            dir.join("log.jsonl"),
            concat!(
                r#"{"message":{"type":"assistant","blocks":[{"type":"tool_use","id":"a","name":"file_write"},{"type":"tool_use","id":"b","name":"shell_exec"}]}}"#,
                "\n",
                r#"{"message":{"type":"tool_result","results":[{"tool_use_id":"a","write_target":"/project/a","live_display":{"diff_preview":{"lines":[{"added":"line"}]}}},{"tool_use_id":"b","write_target":"/project/a","live_display":{"diff_preview":{"lines":[{"added":"shell"}]}}}]}}"#,
            ),
        )?;
        for project in ["/project", "/other"] {
            index_saved(&db, root.path(), project, "session", "Test")?;
        }
        crate::comments::save(
            &db,
            "/project",
            "session",
            &[crate::comments::Anchor {
                id: "c_1".into(),
                digest: "hash".into(),
                path: "/project/a".into(),
                quote_start: 0,
                quote_end: 1,
                comment_start: 2,
                comment_end: 3,
                context: None,
                transcript: None,
            }],
        )?;
        let stats = super::super::manage_index(&db, "/project", false)?;
        assert_eq!((stats.sessions, stats.files, stats.edits), (1, 1, 1));
        assert!(lookup(&db, "/project/a", "shell")?.is_empty());
        super::super::manage_index(&db, "/project", true)?;
        let remaining = lookup(&db, "/project/a", "line")?;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].project_path, "/other");
        let anchors =
            crate::comments::load(&db, "/project", "session").expect("read preserved anchors");
        assert_eq!(anchors.len(), 1);
        assert!(index_saved(
            &db,
            root.path(),
            "/project",
            "session",
            "Test"
        )?);
        assert_eq!(lookup(&db, "/project/a", "line")?.len(), 2);
        Ok(())
    }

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
