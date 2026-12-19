//! Read-only inspection commands, plus explicitly requested todo deletion.
//!
//! Only known display fields are projected: `/state` in particular also contains
//! environment variables and plugin configuration, which must never be printed.
use serde_json::Value;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Core(#[from] polytoken_core::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    TodoIdParse(#[from] std::num::ParseIntError),
    #[error("Usage: /pins")]
    PinsUsage,
    #[error("Usage: /fyi [open|close]")]
    FyiUsage,
    #[error("Usage: /lsp [status]")]
    LspUsage,
    #[error("Usage: /plugins")]
    PluginsUsage,
    #[error("Usage: /version")]
    VersionUsage,
    #[error("Unknown inspection command: {0}")]
    UnknownCommand(String),
    #[error("Invalid job handle")]
    InvalidJobHandle,
    #[error("Usage: /jobs [<handle> [result]]")]
    JobsUsage,
    #[error("Todo ID must be a non-negative integer")]
    InvalidTodoId,
    #[error("Usage: /todo [<id> | delete <id>]")]
    TodoUsage,
}

type Result<T> = std::result::Result<T, Error>;

const MAX_ROWS: usize = 50;
const MAX_FIELD: usize = 300;

/// Run a canonical slash command against the attached daemon.
pub async fn run(daemon: &crate::daemon::Daemon, name: &str, args: &str) -> Result<String> {
    let args = args.trim();
    match name {
        "/model-refs" => Ok(model_refs(&daemon.get("/state").await?, args)),
        "/pins" => {
            if !args.is_empty() {
                return Err(Error::PinsUsage);
            }
            Ok(pins(&daemon.get("/state").await?, true)
                .unwrap_or_else(|| "No pinned files.".into()))
        }
        "/todo" => match parse_todo(args)? {
            TodoAction::List => Ok(render_todos(&daemon.get("/state").await?, None)),
            TodoAction::Show(id) => Ok(render_todos(&daemon.get("/state").await?, Some(id))),
            TodoAction::Delete(id) => {
                daemon.delete_todo(id).await?;
                Ok(format!("Deleted todo #{id}."))
            }
        },
        "/fyi" => {
            if !args.is_empty() {
                return Err(Error::FyiUsage);
            }
            Ok(render_fyi(&daemon.get("/state").await?))
        }
        "/lsp" => {
            if !args.is_empty() && !args.eq_ignore_ascii_case("status") {
                return Err(Error::LspUsage);
            }
            Ok(render_lsp(&daemon.get("/lsp/status").await?))
        }
        "/plugins" => {
            if !args.is_empty() {
                return Err(Error::PluginsUsage);
            }
            Ok(render_plugins(&daemon.get("/plugins").await?))
        }
        "/version" => {
            if !args.is_empty() {
                return Err(Error::VersionUsage);
            }
            let value = daemon.get("/version").await?;
            Ok(format!(
                "**Daemon version:** {}\n\nACP adapter version: {}",
                field(&value, "version"),
                env!("CARGO_PKG_VERSION")
            ))
        }
        _ => Err(Error::UnknownCommand(name.to_owned())),
    }
}

pub async fn jobs(daemon: &crate::daemon::Daemon, args: &str) -> Result<crate::slash::Outcome> {
    use crate::slash::Outcome;
    let words: Vec<_> = args.split_whitespace().collect();
    match words.as_slice() {
        [] => Ok(Outcome::Message(render_jobs(&daemon.get("/jobs").await?))),
        [handle] | [handle, "result"] => {
            if *handle == "." || *handle == ".." {
                return Err(Error::InvalidJobHandle);
            }
            let path = format!("/job/{}", encode_segment(handle));
            let mut text = render_job(&daemon.get(&path).await?);
            if words.len() == 2 {
                let result = daemon.get(&format!("{path}/result")).await?;
                text.push_str(&render_result(&result));
                if let Some(block) = crate::tools::image_block(&result["content"]["image"]) {
                    return Ok(Outcome::Image {
                        text,
                        block: serde_json::from_value(block)?,
                    });
                }
            }
            Ok(Outcome::Message(text))
        }
        _ => Err(Error::JobsUsage),
    }
}

#[derive(Debug, PartialEq)]
enum TodoAction {
    List,
    Show(u64),
    Delete(u64),
}

fn parse_todo(args: &str) -> Result<TodoAction> {
    let words: Vec<_> = args.split_whitespace().collect();
    let id = |s: &str| -> Result<u64> {
        // Reject signs, path separators and other syntax, even if a parser
        // would accept them, before constructing a mutation endpoint.
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Error::InvalidTodoId);
        }
        Ok(s.parse()?)
    };
    match words.as_slice() {
        [] => Ok(TodoAction::List),
        ["delete", value] => Ok(TodoAction::Delete(id(value)?)),
        [value] if *value != "delete" => Ok(TodoAction::Show(id(value)?)),
        _ => Err(Error::TodoUsage),
    }
}

// Escape markup and control characters in untrusted display fields, and bound
// by characters rather than bytes to preserve UTF-8.
fn clean(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars();
    for c in chars.by_ref().take(MAX_FIELD) {
        match c {
            '\n' | '\r' | '\t' => out.push(' '),
            c if c.is_control() => {}
            '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '>' | '#' | '|' => {
                out.push('\\');
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    if chars.next().is_some() {
        out.push('…');
    }
    out
}

fn model_refs(state: &Value, filter: &str) -> String {
    let query = filter
        .strip_prefix("@model:")
        .unwrap_or(filter)
        .to_lowercase();
    let mut labels = rows(state, "available_models")
        .iter()
        .filter_map(|entry| entry["label"].as_str())
        .filter(|label| {
            !label.is_empty() && !label.contains('`') && !label.chars().any(char::is_whitespace)
        })
        .filter(|label| label.to_lowercase().contains(&query))
        .collect::<Vec<_>>();
    labels.sort_unstable();
    labels.dedup();
    if labels.is_empty() {
        return "No matching model references. Try `/model-refs` without a filter.".into();
    }
    let mut text = String::from("Model references (copy into a prompt):\n");
    for label in labels.iter().take(MAX_ROWS) {
        text.push_str(&format!("\n- `@model:{label}`"));
    }
    omitted(&mut text, labels.len());
    text
}

fn field(v: &Value, key: &str) -> String {
    match &v[key] {
        Value::String(s) => clean(s),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => "unknown".into(),
    }
}

fn rows<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn omitted(out: &mut String, count: usize) {
    if count > MAX_ROWS {
        out.push_str(&format!("\n… {} more omitted.\n", count - MAX_ROWS));
    }
}

fn render_todos(state: &Value, selected: Option<u64>) -> String {
    let mut todos: Vec<_> = rows(state, "todos")
        .iter()
        .filter(|t| selected.is_none_or(|id| t["id"].as_u64() == Some(id)))
        .collect();
    todos.sort_by_key(|t| t["id"].as_u64().unwrap_or(u64::MAX));
    if todos.is_empty() {
        return selected.map_or_else(|| "No todos.".into(), |id| format!("Todo #{id} not found."));
    }
    let mut out = String::from("## Todos\n");
    for todo in todos.iter().take(MAX_ROWS) {
        out.push_str(&format!(
            "\n- #{} **{}** — {}",
            field(todo, "id"),
            field(todo, "title"),
            field(todo, "status")
        ));
        let deps: Vec<_> = rows(todo, "dependencies")
            .iter()
            .filter_map(Value::as_u64)
            .take(MAX_ROWS)
            .map(|id| format!("#{id}"))
            .collect();
        if !deps.is_empty() {
            out.push_str(&format!(" (after {})", deps.join(", ")));
        }
        if selected.is_some()
            && let Some(description) = todo["description"].as_str().filter(|s| !s.is_empty())
        {
            out.push_str(&format!("\n  {}", clean(description)));
        }
    }
    omitted(&mut out, todos.len());
    out
}

fn job_status(job: &Value) -> String {
    job["status"]
        .as_str()
        .map(clean)
        .unwrap_or_else(|| field(&job["status"], "status"))
}

/// Session references only navigate to children already announced to the client.
/// Keep those links even after the daemon drops their retained job results.
pub fn subagents<'a>(
    session: &str,
    handles: impl Iterator<Item = &'a str>,
    jobs: &'a Value,
    native: bool,
    petal: &crate::petal::Children,
) -> Value {
    use serde_json::json;
    use std::collections::BTreeMap;
    let mut workers = BTreeMap::new();
    for handle in handles {
        workers.insert(handle, (true, &Value::Null));
    }
    for job in jobs
        .as_array()
        .into_iter()
        .flatten()
        .filter(|j| j["kind"] == "subagent")
    {
        if let Some(handle) = job["handle"].as_str() {
            workers.entry(handle).or_insert((false, job)).1 = job;
        }
    }
    let mut rows = workers
        .into_iter()
        .map(|(handle, (known, job))| {
            let name = crate::activity::child_title(handle, job["model"].as_str());
            let status = if job.is_null() {
                "history".into()
            } else {
                job_status(job)
            };
            let target = (native && known).then(|| crate::activity::child_id(session, handle));
            (name, status, target, handle)
        })
        .collect::<Vec<_>>();
    rows.extend(
        petal.entries().map(|(id, name, status)| {
            (name.to_owned(), status.to_owned(), Some(id.to_owned()), "")
        }),
    );
    rows.sort_by_key(|(_, status, _, _)| {
        !matches!(
            status.as_str(),
            "running" | "queued" | "reserved" | "needs_input"
        )
    });
    let mut card = json!({"sessionUpdate":"tool_call","toolCallId":format!("subagents:{}",uuid::Uuid::new_v4()),
        "title":format!("Subagents ({})", rows.len()),"kind":"other","status":"completed","content":[]});
    let mut plain = String::new();
    for (name, status, target, handle) in rows {
        let line = format!("**{}** — {status}", clean(&name));
        if let Some(target) = target {
            card["content"]
                .as_array_mut()
                .unwrap()
                .push(json!({"type":"content","content":{"type":"text","text":line}}));
            crate::activity::link(&mut card, &target);
        } else {
            plain.push_str(&format!("\n- {line} · `/jobs {handle}`"));
        }
    }
    if !card["content"].as_array().unwrap().is_empty() {
        if !plain.is_empty() {
            card["content"]
                .as_array_mut()
                .unwrap()
                .push(json!({"type":"content","content":{"type":"text","text":plain}}));
        }
        return card;
    }
    let text = if plain.is_empty() {
        "No subagents in this session.".into()
    } else {
        format!("## Subagents\n{plain}")
    };
    json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}})
}

fn render_jobs(value: &Value) -> String {
    let Some(jobs) = value.as_array() else {
        return "Jobs are unavailable (unexpected daemon response).".into();
    };
    if jobs.is_empty() {
        return "No retained jobs.".into();
    }
    let mut sorted: Vec<_> = jobs.iter().collect();
    sorted
        .sort_by_key(|job| !matches!(job_status(job).as_str(), "running" | "queued" | "reserved"));
    let mut out = String::from("## Jobs\n");
    for job in sorted.iter().take(MAX_ROWS) {
        out.push_str(&format!(
            "\n- **{}** — {} · {}",
            field(job, "handle"),
            job_status(job),
            field(job, "kind")
        ));
    }
    omitted(&mut out, jobs.len());
    out
}

fn render_job(job: &Value) -> String {
    let mut out = format!(
        "## Job {}\n\n- Status: {}\n- Kind: {}\n- Tool: {}",
        field(job, "handle"),
        job_status(job),
        field(job, "kind"),
        field(job, "tool_name")
    );
    for (key, label) in [
        ("model", "Model"),
        ("subagent_type", "Subagent"),
        ("created_at", "Created"),
        ("updated_at", "Updated"),
        ("ended_at", "Ended"),
    ] {
        if job[key].is_string() {
            out.push_str(&format!("\n- {label}: {}", field(job, key)));
        }
    }
    if let Some(code) = job["status"]["exit_code"].as_i64() {
        out.push_str(&format!("\n- Exit code: {code}"));
    }
    if let Some(progress) = job["subagent_progress"].as_str() {
        out.push_str(&format!("\n\n**Progress:** {}", clean(progress)));
    }
    out
}

fn render_result(result: &Value) -> String {
    // Only /jobs HANDLE result requests the retained output. Do not expand
    // binary images or non-text blocks into the transcript.
    let label = if result["is_error"] == true {
        "error"
    } else {
        "success"
    };
    let mut message = format!("\n\n**Retained result:** {label}");
    let content = &result["content"];
    let text = content["text"]
        .as_str()
        .or_else(|| content["image"]["text_fallback"].as_str());
    if let Some(text) = text {
        let end = text.floor_char_boundary(32 * 1024);
        message.push_str(&format!("\n\n{}", crate::presentation::code(&text[..end])));
        if end < text.len() {
            message.push_str("\n\n[Output truncated]");
        }
    } else {
        message.push_str(" (no plain text available)");
    }
    message
}

pub fn pins(state: &Value, transcript: bool) -> Option<String> {
    let mut out = String::new();
    for entry in rows(state, "flags") {
        let mode = match entry["mode"].as_str() {
            Some("included") => "Included",
            Some("referenced") => "Referenced",
            _ => continue,
        };
        let Some(path) = entry["path"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let label = if transcript {
            crate::presentation::file_link(path)
        } else if path.contains('`') || path.chars().any(char::is_control) {
            clean(path)
        } else {
            format!("`{path}`")
        };
        out.push_str(&format!("\n- {mode}: {label}"));
    }
    (!out.is_empty()).then(|| format!("# Pinned files\n{out}"))
}

fn render_fyi(state: &Value) -> String {
    let updates = rows(state, "conversation_updates");
    if updates.is_empty() {
        return "No conversation updates.".into();
    }
    let mut out = String::from("## Conversation updates\n");
    // Show the newest entries if the history exceeds the display limit.
    if updates.len() > MAX_ROWS {
        out.push_str(&format!(
            "\n… {} older updates omitted.\n",
            updates.len() - MAX_ROWS
        ));
    }
    for update in updates.iter().skip(updates.len().saturating_sub(MAX_ROWS)) {
        out.push_str(&format!(
            "\n- {} — {}",
            field(update, "emitted_at"),
            field(update, "text")
        ));
    }
    out
}

fn render_lsp(value: &Value) -> String {
    let mut out = String::from("## Language servers");
    for (key, label) in [
        ("active", "Active"),
        ("installed", "Installed"),
        ("missing", "Missing"),
    ] {
        let entries = rows(value, key);
        out.push_str(&format!("\n\n### {label}\n"));
        if entries.is_empty() {
            out.push_str("\nNone.\n");
        }
        for entry in entries.iter().take(MAX_ROWS) {
            out.push_str(&format!("\n- {}", field(entry, "server_id")));
            if key == "active" {
                out.push_str(&format!(" — {}", field(entry, "state")));
            }
            let types: Vec<_> = rows(entry, "file_types")
                .iter()
                .filter_map(Value::as_str)
                .take(MAX_ROWS)
                .map(clean)
                .collect();
            if !types.is_empty() {
                out.push_str(&format!(" ({})", types.join(", ")));
            }
        }
        omitted(&mut out, entries.len());
    }
    out
}

fn render_plugins(value: &Value) -> String {
    let plugins = rows(value, "plugins");
    if plugins.is_empty() {
        return "No published plugins.".into();
    }
    let mut out = String::from("## Plugins\n");
    for plugin in plugins.iter().take(MAX_ROWS) {
        out.push_str(&format!(
            "\n- **{}** {} — {} ({} tools, {} skills, {} facets, {} subagents)",
            field(plugin, "name"),
            field(plugin, "version"),
            field(plugin, "state"),
            rows(plugin, "tool_names").len(),
            field(plugin, "skill_count"),
            field(plugin, "facet_count"),
            field(plugin, "subagent_count")
        ));
    }
    omitted(&mut out, plugins.len());
    out
}

fn encode_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn todo_actions_are_explicit_and_ids_are_safe() {
        assert_eq!(parse_todo("").unwrap(), TodoAction::List);
        assert_eq!(parse_todo("12").unwrap(), TodoAction::Show(12));
        assert_eq!(parse_todo("delete 12").unwrap(), TodoAction::Delete(12));
        for invalid in [
            "delete",
            "delete 1 extra",
            "delete ../1",
            "delete -1",
            "delete +1",
            "remove 1",
        ] {
            assert!(parse_todo(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn todos_are_sorted_filtered_and_do_not_expose_state() {
        let state = json!({"env":{"KEY":"secret"},"todos":[
            {"id":2,"title":"Second","status":"done","description":"Details","dependencies":[1]},
            {"id":1,"title":"First","status":"pending","dependencies":[]}]});
        let list = render_todos(&state, None);
        assert!(list.find("#1").unwrap() < list.find("#2").unwrap());
        assert!(list.contains("after #1"));
        assert!(!list.contains("secret"));
        assert!(render_todos(&state, Some(2)).contains("Details"));
        assert!(render_todos(&state, Some(3)).contains("not found"));
    }

    #[test]
    fn subagent_index_orders_and_links_known_children_only() {
        let jobs = json!([
            {"handle":"worker:a","kind":"subagent","status":{"status":"completed"}},
            {"handle":"worker:b","kind":"subagent","status":{"status":"running"},"model":"fast"},
            {"handle":"worker:c","kind":"subagent","status":{"status":"completed"}},
            {"handle":"build","kind":"shell"}
        ]);
        let known = ["worker:a", "worker:b", "worker:old"];
        let card = subagents("s", known.into_iter(), &jobs, true, &Default::default());
        assert_eq!(card["title"], "Subagents (4)");
        let links = card["content"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["sessionId"].as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            links,
            ["worker:b", "worker:a", "worker:old"].map(|h| crate::activity::child_id("s", h))
        );
        let text = subagents("s", known.into_iter(), &jobs, false, &Default::default());
        assert_eq!(text["sessionUpdate"], "agent_message_chunk");
        assert!(
            text["content"]["text"]
                .as_str()
                .unwrap()
                .contains("b · worker · fast")
        );
    }

    #[test]
    fn jobs_sort_and_explicit_result_shows_text_only() {
        let jobs = json!([{"handle":"a","kind":"shell","status":{"status":"completed","exit_code":0}},
                          {"handle":"b","kind":"subagent","status":{"status":"running"}}]);
        let output = render_jobs(&jobs);
        assert!(output.find("**b**").unwrap() < output.find("**a**").unwrap());
        assert!(render_job(&jobs[0]).contains("Exit code: 0"));
        let result = render_result(
            &json!({"is_error":false,"content":{"text":"build passed"},"private":"sensitive-token"}),
        );
        assert!(result.contains("success"));
        assert!(result.contains("build passed"));
        assert!(!result.contains("sensitive-token"));
    }

    #[test]
    fn inspection_projections_are_bounded_and_selected() {
        let updates: Vec<_> = (0..55)
            .map(|i| json!({"text":format!("update {i}"),"emitted_at":"now"}))
            .collect();
        let fyi = render_fyi(&json!({"conversation_updates":updates, "env":{"KEY":"private"}}));
        assert!(fyi.contains("5 older updates omitted"));
        assert!(!fyi.contains("private"));
        assert!(fyi.contains("update 54"));
        assert!(render_lsp(&json!({"active":[{"server_id":"rust","state":"running"}],"installed":[],"missing":[]})).contains("rust — running"));
        let plugins = render_plugins(
            &json!({"plugins":[{"name":"p","version":"1","state":"running","tool_names":["t"],"skill_count":0,"facet_count":0,"subagent_count":0,"package_digest":"private"}]}),
        );
        assert!(plugins.contains("1 tools"));
        assert!(!plugins.contains("private"));
        assert!(clean(&"é".repeat(301)).ends_with('…'));
    }

    #[test]
    fn handles_are_encoded_as_one_segment() {
        assert_eq!(encode_segment("agent:a/b?x#y"), "agent%3Aa%2Fb%3Fx%23y");
        assert_eq!(encode_segment("é"), "%C3%A9");
    }
}
