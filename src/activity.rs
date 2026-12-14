//! Translation of daemon activity into ACP session notification parameters.
//!
//! Parent message text and questions are deliberately handled by the caller.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

use crate::config::{DisplayOptions, StatusDisplay, SubagentDisplay};
use serde_json::{Value, json};

#[derive(Default)]
pub struct Activity {
    pub display: DisplayOptions,
    pub petal: crate::petal::Children,
    children: HashMap<(String, String), Child>,
    tools: HashMap<(String, String, String), crate::tools::Tool>,
    root: PathBuf,
    cwd: PathBuf,
    session_dir: Option<PathBuf>,
    progress: HashMap<(String, String, String), String>,
}

#[derive(Default)]
struct Child {
    transcript: String,
    started: bool,
}

// Length-prefix the parent: neither daemon handles nor session IDs need
// obey a delimiter convention. Child IDs must be unique across parent sessions.
fn scoped(prefix: &str, parent: &str, id: &str) -> String {
    format!("{prefix}:{}:{parent}:{id}", parent.len())
}

pub(crate) fn child_id(parent: &str, handle: &str) -> String {
    scoped("polytoken-child", parent, handle)
}

// Polytoken assigns a unique type:name handle, even for unnamed workers.
pub(crate) fn child_title(handle: &str, model: Option<&str>) -> String {
    let mut title = match handle.rsplit_once(':') {
        Some((role, name)) if !name.is_empty() => format!("{name} · {role}"),
        _ => handle.to_owned(),
    };
    if let Some(model) = model.filter(|m| !m.is_empty()) {
        title.push_str(&format!(" · {model}"));
    }
    title
}

pub(crate) fn link(update: &mut Value, child: &str) {
    if !update["content"].is_array() {
        update["content"] = json!([]);
    }
    update["content"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"session","sessionId":child}));
}

pub(crate) fn delegation_messages(parent: &str, child: &str, prompt: &str) -> [Value; 2] {
    session_messages(parent, child, prompt, "spawn")
}

fn session_messages(parent: &str, child: &str, prompt: &str, key: &str) -> [Value; 2] {
    let sent = format!("sent:{key}:{child}");
    let received = format!("received:{key}:{child}");
    let mut outgoing = json!({
        "sessionUpdate":"session_message","messageId":sent,"recipientMessageId":received,
        "senderSessionId":parent,"recipientSessionId":child,
        "content":[{"type":"text","text":prompt}]
    });
    let parent_view = params(parent, outgoing.clone());
    outgoing
        .as_object_mut()
        .unwrap()
        .remove("recipientMessageId");
    outgoing["messageId"] = json!(received);
    outgoing["senderMessageId"] = json!(sent);
    [parent_view, params(child, outgoing)]
}

pub(crate) fn params(session: &str, update: Value) -> Value {
    json!({ "sessionId": session, "update": update })
}

fn content(text: &str) -> Value {
    json!([{"type": "content", "content": {"type": "text", "text": text}}])
}

/// Keep the update visible even when the editor collapses tool details.
pub(crate) fn tool_title(name: &str, input: &Value) -> String {
    if name == "conversation_update"
        && let Some(text) = input["text"].as_str()
    {
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        if (1..=240).contains(&text.chars().count()) {
            return format!("Status: {text}");
        }
    }
    name.to_owned()
}

fn append_bounded(target: &mut String, text: &str) {
    const LIMIT: usize = 16 * 1024;
    if target.len() >= LIMIT {
        return;
    }
    let mut end = text.len().min(LIMIT - target.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    target.push_str(&text[..end]);
}

fn progress(input: &Value) -> String {
    let mut lines = Vec::new();
    for (key, label) in [
        ("objective", "Objective"),
        ("phase", "Phase"),
        ("next_action", "Next action"),
    ] {
        if let Some(value) = input[key].as_str().filter(|s| !s.trim().is_empty()) {
            lines.push(format!("{label}: {value}"));
        }
    }
    for (key, label) in [
        ("completed", "Completed"),
        ("remaining", "Remaining"),
        ("blockers", "Blockers"),
    ] {
        if let Some(items) = input[key].as_array() {
            for item in items.iter().filter_map(Value::as_str) {
                lines.push(format!("{label}: {item}"));
            }
        }
    }
    if let Some(findings) = input["findings"].as_array() {
        for finding in findings {
            if let (Some(subject), Some(summary)) =
                (finding["subject"].as_str(), finding["summary"].as_str())
            {
                lines.push(format!("Finding: {subject}: {summary}"));
                if let Some(evidence) = finding["evidence"].as_array() {
                    for item in evidence.iter().filter_map(Value::as_str) {
                        lines.push(format!("Evidence: {item}"));
                    }
                }
            }
        }
    }
    let mut result = String::new();
    append_bounded(&mut result, &lines.join("\n"));
    result
}

impl Activity {
    pub fn handles(&self, session: &str) -> impl Iterator<Item = &str> {
        self.children
            .keys()
            .filter(move |(parent, _)| parent == session)
            .map(|(_, handle)| handle.as_str())
    }

    pub fn seed_children(&mut self, session: &str, handles: Vec<String>) {
        for handle in handles {
            self.children
                .entry((session.to_owned(), handle))
                .or_default();
        }
    }

    pub fn new(root: &Path) -> Self {
        Self {
            root: root.into(),
            cwd: root.into(),
            ..Self::default()
        }
    }

    pub fn update_cwd(&mut self, state: &Value) {
        self.session_dir = state["session_dir"].as_str().map(PathBuf::from);
        self.cwd = state["cwd"]
            .as_str()
            .map(|p| self.root.join(p))
            .unwrap_or_else(|| self.root.clone());
    }

    // Cancellation can suppress tool_result. Only close cards belonging
    // to the interrupted session, not tools still running in its children.
    fn interrupt(&mut self, session: &str, handle: &str, reason: &str) -> Vec<Value> {
        let owner = if handle.is_empty() {
            session.to_owned()
        } else {
            child_id(session, handle)
        };
        let mut updates = Vec::new();
        self.tools.retain(|(parent,worker,call),_| {
            if parent!=session || worker!=handle {return true}
            updates.push(params(&owner,json!({
                "sessionUpdate":"tool_call_update","toolCallId":scoped("polytoken-tool",&owner,call),
                "status":"failed","title":reason
            })));
            false
        });
        self.progress
            .retain(|(parent, worker, _), _| parent != session || worker != handle);
        updates
    }

    pub fn updates(&mut self, session: &str, native_children: bool, event: &Value) -> Vec<Value> {
        let Some(kind) = event["type"].as_str() else {
            return vec![];
        };
        let handle = event["subagent_handle"].as_str().filter(|s| !s.is_empty());
        // A client may connect after a child started. Do not discard that
        // child's subsequent activity just because we missed the first event.
        if native_children
            && let Some(worker) = handle.or_else(|| event["handle"].as_str())
            && !worker.is_empty()
            && kind != "subagent_started"
            && !self
                .children
                .contains_key(&(session.to_owned(), worker.to_owned()))
            && matches!(
                kind,
                "tool_call"
                    | "tool_result"
                    | "content_block_delta"
                    | "subagent_messaged"
                    | "subagent_completed"
                    | "subagent_model_failover"
                    | "compaction_started"
                    | "compaction_retry"
                    | "compaction_cancelled"
                    | "compaction_failed"
                    | "compaction_complete"
                    | "subagent_compaction_notice"
            )
        {
            self.children
                .insert((session.to_owned(), worker.to_owned()), Child::default());
            let mut updates = vec![params(
                session,
                json!({"sessionUpdate":"subagent_update","sessionId":child_id(session,worker),"title":child_title(worker,None)}),
            )];
            updates.extend(self.updates(session, native_children, event));
            return updates;
        }
        match kind {
            "turn_cancelled" => {
                self.interrupt(session, handle.unwrap_or_default(), "Tool cancelled")
            }
            "turn_outcome_v1" if event["outcome"] != "completed" => {
                self.interrupt(session, handle.unwrap_or_default(), "Tool interrupted")
            }
            "subagent_started" => {
                let Some(handle) = event["handle"].as_str().filter(|s| !s.is_empty()) else {
                    return vec![];
                };
                let key = (session.to_owned(), handle.to_owned());
                let child = self.children.entry(key).or_default();
                if child.started {
                    return vec![];
                }
                child.started = true;
                let title = child_title(handle, event["model"].as_str());
                let id = child_id(session, handle);
                if native_children {
                    vec![params(
                        session,
                        json!({
                            "sessionUpdate": "subagent_update", "sessionId": id,
                            "title": title, "state": {"state": "running"}
                        }),
                    )]
                } else {
                    vec![params(
                        session,
                        json!({
                            "sessionUpdate": "tool_call", "toolCallId": id,
                            "title": format!("Subagent: {title}"), "kind": "other",
                            "status": "in_progress"
                        }),
                    )]
                }
            }
            "subagent_model_failover" => {
                let (Some(handle), Some(model)) =
                    (event["handle"].as_str(), event["to_selector"].as_str())
                else {
                    return vec![];
                };
                if !self
                    .children
                    .contains_key(&(session.to_owned(), handle.to_owned()))
                {
                    return vec![];
                }
                let id = child_id(session, handle);
                let title = child_title(handle, Some(model));
                if native_children {
                    vec![params(
                        session,
                        json!({"sessionUpdate":"subagent_update","sessionId":id,"title":title}),
                    )]
                } else {
                    vec![params(
                        session,
                        json!({"sessionUpdate":"tool_call_update","toolCallId":id,"title":title}),
                    )]
                }
            }
            "subagent_completed" | "subagent_messaged" => {
                let Some(handle) = event["handle"].as_str() else {
                    return vec![];
                };
                let mut updates = if kind == "subagent_completed" {
                    self.interrupt(session, handle, "Subagent stopped before tool completion")
                } else {
                    Vec::new()
                };
                let key = (session.to_owned(), handle.to_owned());
                let Some(child) = self.children.get_mut(&key) else {
                    return vec![];
                };
                let id = child_id(session, handle);
                if kind == "subagent_completed" {
                    let outcome = event["outcome"]["kind"].as_str();
                    if native_children {
                        let state = match outcome {
                            Some("success" | "salvaged") => {
                                json!({"state":"idle","stopReason":"end_turn"})
                            }
                            Some("cancelled") => json!({"state":"idle","stopReason":"cancelled"}),
                            _ => json!({"state":"idle","stopReason":"error","error":{
                                "code":-32000,"message":event["outcome"]["message"].as_str().unwrap_or("Subagent failed")
                            }}),
                        };
                        if let Some(summary) =
                            event["result_summary"].as_str().filter(|s| !s.is_empty())
                        {
                            updates.push(params(
                                &id,
                                json!({
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": {"type": "text", "text": format!("\n{summary}\n")}
                                }),
                            ));
                        }
                        updates.push(params(
                            session,
                            json!({
                                "sessionUpdate": "subagent_update", "sessionId": id, "state": state
                            }),
                        ));
                        if self.display.subagent_display != SubagentDisplay::Native {
                            let summary = event["result_summary"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .or(outcome)
                                .unwrap_or("finished");
                            let mut text: String =
                                summary.split_whitespace().collect::<Vec<_>>().join(" ");
                            if text.len() > 320 {
                                text.truncate(text.floor_char_boundary(320));
                                text.push('…');
                            }
                            updates.push(params(session, json!({"sessionUpdate":"agent_message_chunk",
                                "content":{"type":"text","text":format!("\n\n**{}:** {text}\n\n",child_title(handle,None))}})));
                        }
                        updates
                    } else {
                        let status = match outcome {
                            Some("success" | "salvaged") => "completed",
                            _ => "failed",
                        };
                        if let Some(summary) =
                            event["result_summary"].as_str().filter(|s| !s.is_empty())
                        {
                            append_bounded(&mut child.transcript, &format!("\n{summary}\n"));
                        }
                        vec![params(
                            session,
                            json!({
                                "sessionUpdate": "tool_call_update", "toolCallId": id,
                                "status": status, "content": content(&child.transcript)
                            }),
                        )]
                    }
                } else {
                    let Some(text) = event["message_preview"].as_str() else {
                        return vec![];
                    };
                    if native_children {
                        let key = event["emitted_at"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                        let preview = if text.chars().count() == 200 {
                            format!("{text}…")
                        } else {
                            text.to_owned()
                        };
                        let mut updates = vec![params(
                            session,
                            json!({
                                "sessionUpdate": "subagent_update", "sessionId": id,
                                "state": {"state": "running"}
                            }),
                        )];
                        updates.extend(session_messages(session, &id, &preview, &key));
                        updates
                    } else {
                        append_bounded(&mut child.transcript, &format!("\nMessage: {text}\n"));
                        vec![params(
                            session,
                            json!({
                                "sessionUpdate": "tool_call_update", "toolCallId": id,
                                "content": content(&child.transcript)
                            }),
                        )]
                    }
                }
            }
            "content_block_delta" => {
                let Some(handle) = handle else { return vec![] };
                let Some(child) = self
                    .children
                    .get_mut(&(session.to_owned(), handle.to_owned()))
                else {
                    return vec![];
                };
                if event["delta"]["type"] != "text" {
                    return vec![];
                }
                let Some(text) = event["delta"]["text"].as_str() else {
                    return vec![];
                };
                let id = child_id(session, handle);
                if native_children {
                    vec![params(
                        &id,
                        json!({
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": text}
                        }),
                    )]
                } else {
                    append_bounded(&mut child.transcript, text);
                    vec![params(
                        session,
                        json!({
                            "sessionUpdate": "tool_call_update", "toolCallId": id,
                            "content": content(&child.transcript)
                        }),
                    )]
                }
            }
            "tool_call" | "tool_result" => {
                let Some(call_id) = event["call_id"].as_str().filter(|s| !s.is_empty()) else {
                    return vec![];
                };
                let child_id = if let Some(handle) = handle {
                    if !self
                        .children
                        .contains_key(&(session.to_owned(), handle.to_owned()))
                    {
                        return vec![];
                    }
                    Some(child_id(session, handle))
                } else {
                    None
                };
                let owner = child_id.as_deref().unwrap_or(session);
                let key = (
                    session.to_owned(),
                    handle.unwrap_or("").to_owned(),
                    call_id.to_owned(),
                );
                if kind == "tool_call" && event["name"] == "progress_update" {
                    self.progress.insert(key, progress(&event["input"]));
                    return vec![];
                }
                if kind == "tool_result"
                    && let Some(mut text) = self.progress.remove(&key)
                {
                    let failed = event["is_error"] == true;
                    if failed {
                        text = "Polytoken rejected the progress update.".into();
                    } else if text.is_empty() {
                        return vec![];
                    }
                    if let Some(handle) = handle {
                        let child = self
                            .children
                            .get_mut(&(session.to_owned(), handle.to_owned()))
                            .unwrap();
                        if native_children {
                            return vec![params(
                                owner,
                                json!({
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": {"type": "text", "text": format!("\n{text}\n")}
                                }),
                            )];
                        }
                        append_bounded(&mut child.transcript, &format!("\n{text}\n"));
                        return vec![params(
                            session,
                            json!({
                                "sessionUpdate": "tool_call_update", "toolCallId": child_id,
                                "content": content(&child.transcript)
                            }),
                        )];
                    }
                    // For parent progress use an ordinary tool card.
                    let id = scoped("polytoken-tool", owner, call_id);
                    let status = if failed { "failed" } else { "completed" };
                    return vec![params(
                        session,
                        json!({
                            "sessionUpdate": "tool_call", "toolCallId": id, "title": "Progress",
                            "kind": "other", "status": status, "content": content(&text)
                        }),
                    )];
                }
                if kind == "tool_call" {
                    let Some(name) = event["name"].as_str().filter(|s| !s.is_empty()) else {
                        return vec![];
                    };
                    // Fallback clients see child activity on the child's card, not
                    // separate indistinguishable parent tool calls.
                    if child_id.is_some() && !native_children {
                        let child = self
                            .children
                            .get_mut(&(session.to_owned(), handle.unwrap().to_owned()))
                            .unwrap();
                        append_bounded(&mut child.transcript, &format!("\nTool: {name}\n"));
                        return vec![params(
                            session,
                            json!({
                                "sessionUpdate": "tool_call_update", "toolCallId": child_id,
                                "content": content(&child.transcript)
                            }),
                        )];
                    }
                    let id = scoped("polytoken-tool", owner, call_id);
                    let cwd = if name == "patch_edit" {
                        &self.root
                    } else {
                        &self.cwd
                    };
                    if let Some(tool) = self.tools.get_mut(&key) {
                        return tool
                            .revise(&id, name, &event["input"])
                            .into_iter()
                            .map(|update| params(owner, update))
                            .collect();
                    }
                    if name == "conversation_update"
                        && self.display.status_display == StatusDisplay::Title
                    {
                        return vec![];
                    }
                    let (tool, update) = crate::tools::Tool::start(
                        &id,
                        name,
                        &event["input"],
                        cwd,
                        Some(&self.root),
                        self.display,
                    );
                    self.tools.insert(key, tool);
                    vec![params(owner, update)]
                } else {
                    let Some(tool) = self.tools.remove(&key) else {
                        return vec![];
                    };
                    let id = scoped("polytoken-tool", owner, call_id);
                    let native_parent = native_children && handle.is_none();
                    let delegation = native_parent.then(|| tool.delegation(event)).flatten();
                    let job = tool.job().filter(|_| native_parent).map(str::to_owned);
                    let (mut result, message, petal) =
                        tool.finish(&id, event, self.session_dir.as_deref());
                    let mut updates = Vec::new();
                    if native_parent && let Some(event) = petal {
                        updates.extend(self.petal.observe(
                            session,
                            event,
                            &mut result,
                            self.display.subagent_display,
                        ));
                    }
                    if let Some((prompt, handles)) = delegation {
                        for handle in handles {
                            let child = crate::activity::child_id(session, &handle);
                            // The spawn result often precedes the worker's start event.
                            // ACP requires a known session before a link can target it.
                            if let std::collections::hash_map::Entry::Vacant(entry) =
                                self.children.entry((session.to_owned(), handle.clone()))
                            {
                                entry.insert(Child::default());
                                updates.push(params(session,json!({"sessionUpdate":"subagent_update","sessionId":child,"title":child_title(&handle,None)})));
                            }
                            link(&mut result, &child);
                            let [sent, mut received] =
                                delegation_messages(session, &child, &prompt);
                            if self.display.subagent_display == SubagentDisplay::Compact {
                                received["update"]
                                    .as_object_mut()
                                    .unwrap()
                                    .remove("senderMessageId");
                            } else {
                                updates.push(sent);
                            }
                            updates.push(received);
                        }
                    } else if let Some(job) = job
                        && self
                            .children
                            .contains_key(&(session.to_owned(), job.clone()))
                    {
                        link(&mut result, &crate::activity::child_id(session, &job));
                    }
                    updates.push(params(owner, result));
                    updates.extend(message.map(|update| params(owner, update)));
                    updates
                }
            }
            _ => vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_only_omits_status_card_and_its_result() {
        let mut a = Activity::default();
        a.display.status_display = StatusDisplay::Title;
        let call = json!({"type":"tool_call","name":"conversation_update","call_id":"1","input":{"text":"Checking"}});
        assert!(a.updates("p", true, &call).is_empty());
        a.display.status_display = StatusDisplay::Both;
        assert!(
            a.updates("p", true, &json!({"type":"tool_result","call_id":"1"}))
                .is_empty()
        );
    }

    #[test]
    fn compact_delegation_keeps_the_child_link_and_shows_a_summary() {
        let mut a = Activity::default();
        a.display.subagent_display = SubagentDisplay::Compact;
        a.updates("p", true, &json!({"type":"tool_call","name":"subagent","call_id":"1","input":{"prompt":"Review"}}));
        let updates = a.updates("p", true, &json!({"type":"tool_result","call_id":"1","content":{"text":r#"{"handles":["critic:one"]}"#}}));
        assert!(updates.iter().any(|u| {
            u["update"]["content"]
                .as_array()
                .is_some_and(|items| items.iter().any(|c| c["type"] == "session"))
        }));
        assert!(!updates.iter().any(|u| u["sessionId"]=="p" && u["update"]["sessionUpdate"]=="session_message"));
        let end = a.updates("p", true, &json!({"type":"subagent_completed","handle":"critic:one","outcome":{"kind":"success"},"result_summary":"Looks good"}));
        assert!(end.iter().any(|u| {
            u["sessionId"] == "p"
                && u["update"]["content"]["text"]
                    .as_str()
                    .is_some_and(|s| s.contains("Looks good"))
        }));
    }

    #[test]
    fn revisions_and_cancellation_keep_the_original_tool_id() {
        let mut a = Activity::default();
        let mut call =
            json!({"type":"tool_call","call_id":"x","name":"grep","input":{"pattern":"a"}});
        let start = a.updates("parent", true, &call);
        call["input"]["pattern"] = json!("abc");
        let changed = a.updates("parent", true, &call);
        assert_eq!(changed[0]["update"]["sessionUpdate"], "tool_call_update");
        assert_eq!(changed[0]["update"]["title"], "grep: abc");
        assert!(a.updates("parent", true, &call).is_empty());
        let end = a.updates("parent", true, &json!({"type":"turn_cancelled"}));
        assert_eq!(end[0]["update"]["status"], "failed");
        for updates in [changed, end] {
            assert_eq!(
                updates[0]["update"]["toolCallId"],
                start[0]["update"]["toolCallId"]
            );
        }
    }

    #[test]
    fn native_children_route_after_announcement() {
        let mut a = Activity::default();
        let start = a.updates(
            "parent",
            true,
            &json!({"type":"subagent_started","handle":"h","subagent_type":"worker","model":"m"}),
        );
        let id = start[0]["update"]["sessionId"].as_str().unwrap();
        assert_eq!(start[0]["sessionId"], "parent");
        assert_eq!(start[0]["update"]["state"]["state"], "running");
        let delta = a.updates("parent", true, &json!({"type":"content_block_delta","subagent_handle":"h","delta":{"type":"text","text":"hello"}}));
        assert_eq!(delta[0]["sessionId"], id);
        assert_eq!(delta[0]["update"]["content"]["text"], "hello");
        let message = a.updates(
            "parent",
            true,
            &json!({"type":"subagent_messaged","handle":"h","message_preview":"continue"}),
        );
        assert_eq!(message[1]["update"]["sessionUpdate"], "session_message");
        assert_eq!(message[2]["sessionId"], id);
        assert_eq!(
            message[1]["update"]["recipientMessageId"],
            message[2]["update"]["messageId"]
        );
        assert_eq!(message[2]["update"]["content"][0]["text"], "continue");
        let end = a.updates(
            "parent",
            true,
            &json!({"type":"subagent_completed","handle":"h","outcome":{"kind":"cancelled"}}),
        );
        assert_eq!(
            end[0]["update"]["state"],
            json!({"state":"idle","stopReason":"cancelled"})
        );
        for params in start.iter().chain(&delta).chain(&message).chain(&end) {
            let notification: agent_client_protocol::v1::schema::SessionNotification =
                serde_json::from_value(params.clone()).unwrap();
            let wire = serde_json::to_value(notification).unwrap();
            assert_eq!(wire["update"]["state"], params["update"]["state"]);
        }
    }

    #[test]
    fn fallback_updates_card_and_never_emits_child_session() {
        let mut a = Activity::default();
        let start = a.updates(
            "p",
            false,
            &json!({"type":"subagent_started","handle":"h","subagent_type":"worker"}),
        );
        let id = start[0]["update"]["toolCallId"].clone();
        let delta = a.updates("p", false, &json!({"type":"content_block_delta","subagent_handle":"h","delta":{"type":"text","text":"hello"}}));
        assert_eq!(delta[0]["sessionId"], "p");
        assert_eq!(delta[0]["update"]["toolCallId"], id);
        assert_eq!(delta[0]["update"]["content"][0]["content"]["text"], "hello");
        let end = a.updates(
            "p",
            false,
            &json!({"type":"subagent_completed","handle":"h","outcome":{"kind":"failure"}}),
        );
        assert_eq!(end[0]["update"]["status"], "failed");
    }

    #[test]
    fn conversation_status_is_visible_in_the_collapsed_title() {
        let mut activity = Activity::default();
        let updates = activity.updates(
            "p",
            true,
            &json!({
                "type":"tool_call", "name":"conversation_update", "call_id":"c",
                "input":{"text":" Checking\n the build. ", "private":"secret"}
            }),
        );
        assert_eq!(updates[0]["update"]["title"], "Status: Checking the build.");
        assert!(!updates[0].to_string().contains("secret"));
        assert_eq!(tool_title("write", &json!({"text":"secret"})), "write");
    }

    #[test]
    fn tool_details_preserve_results_and_mask_sensitive_fields() {
        let mut a = Activity::default();
        let call = a.updates(
            "p",
            false,
            &json!({"type":"tool_call","call_id":"1","name":"shell","input":{"password":"secret"}}),
        );
        let result = a.updates(
            "p",
            false,
            &json!({"type":"tool_result","call_id":"1","is_error":true,"content":"command failed"}),
        );
        assert_eq!(
            call[0]["update"]["toolCallId"],
            result[0]["update"]["toolCallId"]
        );
        assert_eq!(result[0]["update"]["status"], "failed");
        assert!(
            call[0]["update"]["content"]
                .to_string()
                .contains("[redacted]")
        );
        assert!(
            result[0]["update"]["content"]
                .to_string()
                .contains("command failed")
        );
        assert!(
            a.updates("p", false, &json!({"type":"tool_result","call_id":"1"}))
                .is_empty()
        );
        a.updates("p", false, &json!({"type":"tool_call","call_id":"2","name":"progress_update","input":{"phase":"verifying","remaining":["tests"],"password":"secret"}}));
        let progress = a.updates(
            "p",
            false,
            &json!({"type":"tool_result","call_id":"2","is_error":false}),
        );
        let text = progress[0].to_string();
        assert!(text.contains("verifying") && text.contains("tests"));
        assert!(!text.contains("secret"));
        assert!(
            a.updates("p", false, &json!({"type":"tool_result","call_id":"2"}))
                .is_empty()
        );
    }

    #[test]
    fn recover_late_child_and_keep_ids_scoped() {
        let mut a = Activity::default();
        assert!(
            a.updates(
                "p",
                true,
                &json!({"type":"content_block_delta","delta":{"type":"text","text":"parent"}})
            )
            .is_empty()
        );
        let late = a.updates(
            "p",
            true,
            &json!({"type":"tool_call","subagent_handle":"missing","call_id":"1","name":"read"}),
        );
        assert_eq!(late[0]["update"]["sessionUpdate"], "subagent_update");
        assert_eq!(late[1]["sessionId"], late[0]["update"]["sessionId"]);
        assert_ne!(scoped("x", "a:b", "c"), scoped("x", "a", "b:c"));
        assert_ne!(
            scoped("polytoken-child", "p", "h"),
            scoped("polytoken-tool", "p", "h")
        );
    }
}
