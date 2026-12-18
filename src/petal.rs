//! Project Petal's MCP observations without consuming the parent's result delivery.
use crate::activity::{delegation_messages, link, params};
use crate::config::SubagentDisplay;
use crate::presentation::{fields, first_line, readable};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Cannot run polytoken models")]
    RunModels(#[source] std::io::Error),
    #[error("Could not list Polytoken models")]
    ModelsFailed,
    #[error("Cannot find adapter executable")]
    CurrentExecutable(#[source] std::io::Error),
    #[error("Adapter path is not UTF-8")]
    NonUtf8AdapterPath,
    #[error("Invalid adapter path")]
    InvalidAdapterPath,
    #[error("Missing model catalog")]
    MissingCatalog,
    #[error("Missing model name")]
    MissingModelName,
    #[error("Invalid model name")]
    InvalidModelName,
    #[error("Cannot parse or encode model configuration")]
    Json(#[from] serde_json::Error),
    #[error("Cannot format model configuration")]
    Format(#[from] std::fmt::Error),
}

/// Petal discovers built-in providers, but custom accounts require a static
/// route per model. Use registry names, not labels or effort variants.
pub async fn print_config() -> Result<(), Error> {
    let report = polytoken_core::cli_command()
        .args(["models", "--format", "json"])
        .output()
        .await
        .map_err(Error::RunModels)?;
    if !report.status.success() {
        return Err(Error::ModelsFailed);
    }
    let exe = std::env::current_exe().map_err(Error::CurrentExecutable)?;
    let path = exe.to_str().ok_or(Error::NonUtf8AdapterPath)?;
    print!(
        "{}",
        account_config(&serde_json::from_slice(&report.stdout)?, path)?
    );
    Ok(())
}

fn account_config(report: &Value, path: &str) -> Result<String, Error> {
    use std::fmt::Write;
    let models = report["models"].as_array().ok_or(Error::MissingCatalog)?;
    if path.chars().any(char::is_control) {
        return Err(Error::InvalidAdapterPath);
    }
    let exe = serde_json::to_string(path)?;
    let mut config = format!(
        "[[accounts]]\nname = \"polytoken\"\n\n[[accounts.models]]\nid = \"polytoken/default\"\ncommand = [{exe}]\n"
    );
    let mut names = std::collections::BTreeSet::new();
    for model in models {
        let name = model["name"].as_str().ok_or(Error::MissingModelName)?;
        if name.is_empty() || name.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(Error::InvalidModelName);
        }
        if name != "default" {
            names.insert(name);
        }
    }
    for name in names {
        let route = serde_json::to_string(&format!("polytoken/{name}"))?;
        let selector = serde_json::to_string(name)?;
        writeln!(
            config,
            "\n[[accounts.models]]\nid = {route}\ncommand = [{exe}, \"--model\", {selector}]"
        )?;
    }
    Ok(config)
}

pub fn tool_name(name: &str) -> Option<&str> {
    name.strip_prefix("mcp__petal__")
        .or_else(|| name.strip_prefix("mcp__acp__petal_"))
}

pub struct Observation {
    id: String,
    task: Option<String>,
    page: Value,
}

impl Observation {
    pub fn new(name: &str, input: &Value, output: Value) -> Option<Self> {
        let (id, task) = match tool_name(name)? {
            "delegate" => (
                output["childId"].as_str()?,
                Some(input["task"].as_str()?.to_owned()),
            ),
            "activity" | "wait" if output["status"].is_string() => {
                (input["child_id"].as_str()?, None)
            }
            _ => return None,
        };
        if id.is_empty() || id.len() > 2048 || id.chars().any(char::is_control) {
            return None;
        }
        Some(Self {
            id: id.to_owned(),
            task,
            page: output,
        })
    }
}

#[derive(Default)]
pub struct Children(BTreeMap<String, Child>);

struct Child {
    session: String,
    title: String,
    status: String,
    seen: HashSet<u64>,
    last_message: Option<String>,
    terminal: bool,
    journal_cursor: Option<u64>,
    tools: HashSet<String>,
    nested: crate::nested::Nested,
}

impl Children {
    pub fn session_for(&self, id: &str) -> Option<&str> {
        self.0.get(id).map(|c| c.session.as_str())
    }

    pub fn discover(&mut self, parent: &str, id: String, task: String) -> Vec<Value> {
        let mut updates = Vec::new();
        self.register(
            parent,
            id,
            Some(task),
            SubagentDisplay::Native,
            &mut updates,
        );
        updates
    }

    pub fn monitoring(&self) -> bool {
        self.0
            .values()
            .any(|child| child.journal_cursor.is_some() && !child.terminal)
    }

    pub fn pending(&self) -> Vec<(String, u64)> {
        self.0
            .iter()
            .filter(|(_, child)| !child.terminal)
            .filter_map(|(id, child)| Some((id.clone(), child.journal_cursor?)))
            .collect()
    }

    pub fn stop_monitoring(&mut self) {
        for child in self.0.values_mut() {
            child.journal_cursor = None;
        }
    }

    pub fn apply_journal(
        &mut self,
        parent: &str,
        batch: Vec<(String, crate::petal_journal::Read)>,
        display: SubagentDisplay,
    ) -> Vec<Value> {
        use crate::petal_journal::Read;
        let mut updates = Vec::new();
        for (id, result) in batch {
            let Some(child) = self.0.get_mut(&id) else {
                continue;
            };
            if child.terminal {
                continue;
            }
            match result {
                Read::Retry => {}
                Read::Unavailable => {
                    child.journal_cursor = None;
                    eprintln!(
                        "Petal child journal unavailable or incompatible; using MCP updates only."
                    );
                }
                Read::Page(page) => {
                    child.journal_cursor = page["nextAfter"].as_u64();
                    child.apply_page(parent, &page, display, &mut updates);
                }
            }
        }
        updates
    }

    pub fn entries(&self) -> impl Iterator<Item = (&str, &str, &str)> {
        self.0.values().flat_map(|c| {
            std::iter::once((c.session.as_str(), c.title.as_str(), c.status.as_str()))
                .chain(c.nested.entries())
        })
    }

    // Called only for successful MCP results, both live and during replay.
    // Never treat the upstream session ID as a Polytoken job or routable ACP ID.
    pub fn observe(
        &mut self,
        parent: &str,
        event: Observation,
        card: &mut Value,
        display: SubagentDisplay,
    ) -> Vec<Value> {
        let Observation { id, task, page } = event;
        let mut updates = vec![];
        let child = self.register(parent, id, task, display, &mut updates);
        link(card, &child.session);
        child.apply_page(parent, &page, display, &mut updates);
        updates
    }

    fn register(
        &mut self,
        parent: &str,
        id: String,
        task: Option<String>,
        display: SubagentDisplay,
        updates: &mut Vec<Value>,
    ) -> &mut Child {
        self.0.entry(id.clone()).or_insert_with(|| {
            let session = format!("petal-child:{}:{parent}:{id}", parent.len());
            let title = format!("Petal · {}", child_label(&id).0);
            updates.push(params(
                parent,
                json!({"sessionUpdate":"subagent_update","sessionId":session,"title":title,
                "state":{"state":"running"}}),
            ));
            let journal_cursor = task.is_some().then_some(0);
            if let Some(task) = task {
                let [sent, mut received] = delegation_messages(parent, &session, &task);
                if display != SubagentDisplay::Compact {
                    updates.push(sent);
                } else {
                    received["update"]
                        .as_object_mut()
                        .unwrap()
                        .remove("senderMessageId");
                }
                updates.push(received);
            }
            Child {
                session,
                title,
                status: "running".into(),
                seen: HashSet::new(),
                last_message: None,
                terminal: false,
                journal_cursor,
                tools: HashSet::new(),
                nested: crate::nested::Nested::default(),
            }
        })
    }
}

impl Child {
    fn apply_page(
        &mut self,
        parent: &str,
        page: &Value,
        display: SubagentDisplay,
        updates: &mut Vec<Value>,
    ) {
        let child = self;
        let result = &page["result"];
        let answer = result["data"]["answer"].as_str();
        for event in page["activities"].as_array().into_iter().flatten() {
            let Some(seq) = event["sequence"].as_u64() else {
                continue;
            };
            if !child.seen.insert(seq) {
                continue;
            }
            let data = &event["data"];
            // Only project display fields. Never dispatch nested ACP requests.
            let text = match event["kind"].as_str() {
                Some("agent_message") => {
                    let text = data["text"].as_str();
                    if text == answer {
                        continue;
                    }
                    child.last_message = text.map(str::to_owned);
                    child.last_message.clone()
                }
                Some("tool_call" | "tool_call_update") => {
                    let label = data["title"].as_str().or_else(|| data["name"].as_str());
                    if let Some(id) = data["toolCallId"].as_str().filter(|s| !s.is_empty()) {
                        let new = child.tools.insert(id.to_owned());
                        let mut update = json!({"sessionUpdate":if new {"tool_call"} else {"tool_call_update"},
                            "toolCallId":format!("petal:{id}")});
                        if new || label.is_some() {
                            update["title"] = json!(label.unwrap_or("Tool"));
                        }
                        if let Some(status @ ("pending" | "in_progress" | "completed" | "failed")) =
                            data["status"].as_str()
                        {
                            update["status"] = json!(status);
                        }
                        child
                            .nested
                            .project(&child.session, data, &mut update, updates);
                        updates.push(params(&child.session, update));
                        continue;
                    }
                    Some(format!(
                        "**{}** · {}",
                        label.unwrap_or("Tool"),
                        data["status"].as_str().unwrap_or("started")
                    ))
                }
                _ => None,
            };
            if let Some(text) = text {
                updates.push(message(&child.session, &text));
            }
        }
        // A terminal result may be on every page, including pages with
        // hasMore=true. Still import unseen events, but never finish twice.
        if child.terminal {
            return;
        }
        let Some(status) = result["status"]
            .as_str()
            .or_else(|| page["status"].as_str())
        else {
            return;
        };
        let state = match status {
            "completed" => json!({"state":"idle","stopReason":"end_turn"}),
            "cancelled" | "canceled" => json!({"state":"idle","stopReason":"cancelled"}),
            "failed" | "error" => {
                json!({"state":"idle","stopReason":"error","error":{"code":-32000,"message":"Petal child failed"}})
            }
            "needs_input" => json!({"state":"requires_action"}),
            "running" => json!({"state":"running"}),
            _ => json!({"state":"unknown"}),
        };
        child.terminal = state["state"] == "idle";
        if child.terminal {
            child.nested.finish(&child.session, updates);
            let summary = answer
                .or_else(|| result["data"]["error"].as_str())
                .filter(|s| !s.is_empty());
            if let Some(text) = summary
                && child.last_message.as_deref() != Some(text)
            {
                updates.push(message(&child.session, text));
            }
            child.last_message = None;
            if display != SubagentDisplay::Native {
                updates.push(message(
                    parent,
                    &format!(
                        "**{}:** {}",
                        child.title,
                        first_line(summary.unwrap_or(status), 320)
                    ),
                ));
            }
        }
        if child.status != status {
            child.status = status.into();
            updates.push(params(
                parent,
                json!({"sessionUpdate":"subagent_update","sessionId":child.session,"state":state}),
            ));
        }
    }
}

fn message(session: &str, text: &str) -> Value {
    params(
        session,
        json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":format!("\n\n{text}\n\n")}}),
    )
}

fn child_label(raw: &str) -> (String, String) {
    // Petal encodes [provider, model, session] as a JSON string.
    if let Ok([provider, model, id]) = serde_json::from_str::<[String; 3]>(raw) {
        (
            format!(
                "{model} · {provider} · {}",
                id.chars().take(8).collect::<String>()
            ),
            format!("**Child:** {provider} · {model}\n\n**Session:** `{id}`"),
        )
    } else {
        (first_line(raw, 72), format!("**Child:** `{raw}`"))
    }
}

fn count(rows: &[Value], noun: &str) -> String {
    let suffix = match (rows.len(), noun) {
        (1, _) => "",
        (_, "match") => "es",
        _ => "s",
    };
    format!("{} {noun}{suffix}", rows.len())
}

fn section(parts: &mut Vec<String>, label: &str, text: &str) {
    if !text.is_empty() {
        parts.push(format!("**{label}**\n\n{text}"));
    }
}

pub(super) fn card(tool: &str, input: &Value, output: &Value) -> Option<(String, String)> {
    let mut parts = Vec::new();
    let mut title = match tool {
        "delegate" => {
            let model = output["model"]
                .as_str()
                .or_else(|| input["model"].as_str())
                .unwrap_or("child");
            let task = input["task"].as_str().unwrap_or_default();
            section(&mut parts, "Task", task);
            parts.push(fields(input, &["task"]));
            let mut title = format!("Delegate to {model}");
            if let Some(id) = output["childId"].as_str() {
                let (label, detail) = child_label(id);
                title = format!("Delegated to {label}");
                parts.push(detail);
            }
            if !task.is_empty() {
                title.push_str(&format!(" · {}", first_line(task, 70)));
            }
            parts.push(fields(output, &["childId", "model"]));
            title
        }
        "activity" | "wait" => {
            let action = if tool == "wait" {
                "Wait for"
            } else {
                "Activity"
            };
            let data = &output["result"]["data"];
            let answer = data["answer"].as_str();
            if let Some(answer) = answer {
                section(&mut parts, "Final answer", answer);
                parts.push(fields(data, &["answer"]));
            } else {
                parts.push(readable(data));
            }
            let (child, detail) = child_label(input["child_id"].as_str().unwrap_or("child"));
            parts.push(detail);
            let status = output["status"]
                .as_str()
                .or_else(|| output["result"]["status"].as_str());
            let mut title = format!("{action} · {child}");
            if let Some(status) = status {
                title.push_str(&format!(" · {}", status.replace('_', " ")));
            }
            parts.push(fields(input, &["child_id"]));
            if let Some(events) = output["activities"].as_array() {
                title.push_str(&format!(" · {}", count(events, "event")));
                for event in events {
                    let kind = event["kind"]
                        .as_str()
                        .unwrap_or("Activity")
                        .replace('_', " ");
                    let data = if let Some(text) = event["data"]["text"].as_str() {
                        if Some(text) == answer {
                            continue;
                        }
                        text.to_owned()
                    } else {
                        readable(&event["data"])
                    };
                    parts.push(if data.is_empty() {
                        kind
                    } else {
                        format!("**{kind}:** {data}")
                    });
                }
            }
            parts.push(fields(
                output,
                &["activities", "result", "nextAfter", "hasMore", "next"],
            ));
            if let Some(cursor) = output["nextAfter"].as_i64() {
                parts.push(format!("**Next cursor:** {cursor}"));
            }
            if answer.is_none() || output["hasMore"] == true {
                parts.push(readable(&output["next"]));
            }
            title
        }
        "models" | "search" | "recall" => {
            let (action, key, noun) = match tool {
                "models" => ("Models", "models", "model"),
                "recall" => ("Recall", "hits", "match"),
                _ => ("Search history", "hits", "match"),
            };
            let mut title = action.to_owned();
            if let Some(query) = input["query"].as_str().or_else(|| input["search"].as_str()) {
                title.push_str(&format!(": {}", first_line(query, 64)));
            }
            parts.push(fields(input, &[]));
            if let Some(rows) = output[key].as_array() {
                title.push_str(&format!(" · {}", count(rows, noun)));
                for row in rows {
                    if let Some(id) = row["id"].as_str() {
                        let providers = row["providers"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(", ");
                        let mut line = format!("- `{id}`");
                        if let Some(label) = row["label"].as_str().filter(|s| *s != id) {
                            line.push_str(&format!(" — {label}"));
                        }
                        if !providers.is_empty() {
                            line.push_str(&format!(" ({providers})"));
                        }
                        parts.push(line);
                    } else if let Some(snippet) = row["snippet"].as_str() {
                        let role = row["role"].as_str().unwrap_or("message");
                        let source = row["session"]
                            .as_str()
                            .map(|s| format!(" · {s}"))
                            .unwrap_or_default();
                        parts.push(format!(
                            "**#{} · {role}{source}**\n\n{snippet}",
                            row["reference"]
                        ));
                    } else {
                        parts.push(readable(row));
                    }
                }
            }
            parts.push(fields(output, &[key]));
            title
        }
        "open" => {
            let reference = output["reference"]
                .as_i64()
                .or_else(|| input["reference"].as_i64());
            parts.push(fields(input, &[]));
            parts.push(readable(output));
            reference.map_or_else(
                || "Open latest message".into(),
                |id| format!("Open message #{id}"),
            )
        }
        _ => return None,
    };
    title = first_line(&format!("Petal · {title}"), 160);
    parts.retain(|part| !part.is_empty());
    Some((title, parts.join("\n\n")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn petal_routes_use_base_names_and_preserve_default() {
        let config = account_config(
            &json!({"models":[
                {"name":"z/model","selectable":["z/model(high)"]},
                {"name":"a/model"},{"name":"a/model"},{"name":"default"}
            ]}),
            "/opt/local bin/adapter",
        )
        .unwrap();
        assert_eq!(config.matches("[[accounts.models]]").count(), 3);
        assert!(
            config.contains("id = \"polytoken/default\"\ncommand = [\"/opt/local bin/adapter\"]")
        );
        assert!(config.contains("id = \"polytoken/a/model\"\ncommand = [\"/opt/local bin/adapter\", \"--model\", \"a/model\"]"));
        assert!(!config.contains("(high)"));
        assert!(account_config(&json!({"models":[{"name":"bad\nname"}]}), "/bin/adapter").is_err());
    }
    use serde_json::json;

    #[test]
    fn broken_journal_leaves_mcp_delivery_intact() {
        use crate::petal_journal::Read;
        let mut children = Children::default();
        let mut card = json!({});
        let delegate = Observation::new(
            "mcp__petal__delegate",
            &json!({"task":"test"}),
            json!({"childId":"worker"}),
        )
        .unwrap();
        children.observe("p", delegate, &mut card, SubagentDisplay::Native);
        assert_eq!(children.pending(), [("worker".to_owned(), 0)]);
        children.apply_journal(
            "p",
            vec![("worker".into(), Read::Retry)],
            SubagentDisplay::Native,
        );
        assert!(children.monitoring());
        children.apply_journal(
            "p",
            vec![("worker".into(), Read::Unavailable)],
            SubagentDisplay::Native,
        );
        assert!(!children.monitoring());
        let wait = Observation::new(
            "mcp__petal__wait",
            &json!({"child_id":"worker"}),
            json!({"status":"completed","result":{"status":"completed","data":{"answer":"done"}}}),
        )
        .unwrap();
        let updates = children.observe("p", wait, &mut card, SubagentDisplay::Native);
        assert_eq!(
            updates[0]["update"]["content"]["text"]
                .as_str()
                .unwrap()
                .trim(),
            "done"
        );
        assert_eq!(updates[1]["update"]["state"]["state"], "idle");
    }

    #[test]
    fn lists_show_counts_and_keep_references() {
        let (title, text) = card(
            "models",
            &json!({"search":"gemini"}),
            &json!({"models":[{"id":"gemini-4","providers":["antigravity"]}]}),
        )
        .unwrap();
        assert_eq!(title, "Petal · Models: gemini · 1 model");
        assert!(text.contains("`gemini-4` (antigravity)"));
        let (title, text) = card(
            "recall",
            &json!({"query":"roadmap"}),
            &json!({"hits":[{"role":"user","reference":7,"snippet":"next release"}]}),
        )
        .unwrap();
        assert!(title.ends_with("roadmap · 1 match"));
        assert!(text.contains("#7 · user") && text.contains("next release"));
        assert!(
            card("search", &json!({}), &json!({"hits":[]}))
                .unwrap()
                .0
                .ends_with("0 matches")
        );
        assert!(
            card("activity", &json!({}), &json!("unknown child"))
                .unwrap()
                .1
                .contains("unknown child")
        );
    }
}
