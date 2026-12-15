//! Replay the daemon's projected transcript, without executing historical calls.

use std::collections::{HashMap, HashSet};

use crate::config::{DisplayOptions, StatusDisplay, SubagentDisplay};
use agent_client_protocol::{
    Client,
    v1::{ConnectionTo, schema::SessionNotification},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

#[derive(Default, Clone, Copy)]
struct ReplayOptions {
    native_children: bool,
    compactions: bool,
    display: DisplayOptions,
}

#[path = "history_images.rs"]
mod history_images;

const PAGE_SIZE: usize = 128;
// Raw child history has no revision or total and each request rereads its log.
// Bound both requests and memory, even for a continuously growing session.
const CHILD_PAGE_SIZE: usize = 256;
const CHILD_MAX_ITEMS: usize = 4096;
// Each location can cause the editor to load a buffer. Share this limit
// across the entire session/load, not per page or per child.
const REPLAY_SEARCH_LOCATIONS: usize = 50;

#[derive(Default)]
pub struct Children {
    pub native: Vec<String>,
    pub petal: crate::petal::Children,
}

/// Replay a consistent snapshot of a running native session to an ACP client.
pub async fn replay(
    daemon: &crate::daemon::Daemon,
    id: &str,
    client: &ConnectionTo<Client>,
    capabilities: &agent_client_protocol::v1::schema::ClientCapabilities,
) -> Result<Children> {
    let native_children = capabilities.subagents.is_some();
    let compactions = capabilities
        .session
        .as_ref()
        .is_some_and(|s| s.compaction.is_some());
    let pages = snapshot_pages(daemon, id).await?;
    let options = ReplayOptions {
        native_children,
        compactions,
        display: *daemon.display.borrow(),
    };
    let items = pages.items;
    let session_dir = daemon
        .get("/state")
        .await
        .ok()
        .and_then(|state| state["session_dir"].as_str().map(std::path::PathBuf::from));
    let images = history_images::rehydrate(daemon, id, pages.revision, pages.total, &items).await;
    // Fetch and validate every page before sending anything: a changing history
    // must not leave the client with a silently incomplete replay.
    let mut remaining = REPLAY_SEARCH_LOCATIONS;
    let (notifications, children) = replay_updates_with_images(
        id,
        &items,
        &daemon.root,
        options,
        &images,
        session_dir.as_deref(),
        &mut remaining,
    )?;
    for notification in notifications {
        crate::send_activity(client, notification)?;
    }
    for handle in &children.native {
        // A missing, invalid or concurrently changing child log must not prevent
        // the parent session from loading.
        if let Ok(items) = child_history(daemon, handle).await {
            let child = crate::activity::child_id(id, handle);
            let (notifications, _) = replay_updates_with_images(
                &child,
                &items,
                &daemon.root,
                ReplayOptions {
                    native_children: false,
                    ..options
                },
                &HashMap::new(),
                session_dir.as_deref(),
                &mut remaining,
            )?;
            for notification in notifications {
                crate::send_activity(client, notification)?;
            }
        }
    }
    Ok(children)
}

pub async fn snapshot(daemon: &crate::daemon::Daemon, id: &str) -> Result<Vec<Value>> {
    Ok(snapshot_pages(daemon, id).await?.items)
}

// Polytoken reports both manual disables and dead stdio transports as
// "disabled". Only the former have durable switch records. The ordinary
// transcript projection omits those records, so use a public checkpoint.
pub async fn disabled_mcp(daemon: &crate::daemon::Daemon) -> Result<HashSet<String>> {
    let mut choices = HashMap::new();
    let mut token = "fresh".to_owned();
    let mut checkpoint = None;
    let mut remaining = None;
    for _ in 0..256 {
        let page = daemon.get(&format!("/history?checkpoint={token}")).await?;
        let id = page["checkpoint_id"]
            .as_str()
            .context("Missing checkpoint")?;
        ensure!(
            checkpoint.get_or_insert_with(|| id.to_owned()) == id,
            "Changed checkpoint"
        );
        let count = page["total_items"].as_u64().context("Missing count")?;
        let items = page["items"].as_array().context("Missing items")?;
        let left = remaining
            .unwrap_or(count)
            .checked_sub(items.len() as u64)
            .context("Invalid count")?;
        remaining = Some(left);
        for item in items {
            let body = &item["body"];
            if body["type"] != "mcp_server_switch" {
                continue;
            }
            let name = body["server_name"].as_str().context("Missing MCP server")?;
            let seq = body["action_seq"]
                .as_u64()
                .context("Missing MCP sequence")?;
            let enabled = body["enabled"].as_bool().context("Missing MCP choice")?;
            let entry = choices.entry(name.to_owned()).or_insert((seq, enabled));
            if seq > entry.0 {
                *entry = (seq, enabled);
            }
        }
        if page["next_page"].is_null() {
            ensure!(left == 0, "Incomplete MCP switch history");
            return Ok(choices
                .into_iter()
                .filter_map(|(name, (_, enabled))| (!enabled).then_some(name))
                .collect());
        }
        token = page["next_page"]
            .as_str()
            .filter(|s| history_images::safe_page_token(s))
            .context("Invalid history cursor")?
            .to_owned();
    }
    anyhow::bail!("MCP switch history too large")
}

async fn snapshot_pages(daemon: &crate::daemon::Daemon, id: &str) -> Result<HistoryPages> {
    let mut pages = HistoryPages::default();
    loop {
        let path = format!("/history?offset={}&limit={PAGE_SIZE}", pages.items.len());
        let page = daemon.get(&path).await?;
        if pages.push(id, page)? {
            return Ok(pages);
        }
    }
}

fn child_path(handle: &str, offset: usize) -> Option<String> {
    // Native handles use route-safe ASCII (including `:`); reject anything
    // that could alter the path or query instead of interpolating arbitrary data.
    if handle.is_empty()
        || !handle
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b':' | b'_' | b'-' | b'.'))
        || handle == "."
        || handle == ".."
    {
        return None;
    }
    Some(format!(
        "/subagent/{handle}/history?offset={offset}&limit={CHILD_PAGE_SIZE}"
    ))
}

async fn child_history(daemon: &crate::daemon::Daemon, handle: &str) -> Result<Vec<Value>> {
    let mut items = Vec::new();
    while items.len() < CHILD_MAX_ITEMS {
        let path = child_path(handle, items.len()).context("Invalid child handle")?;
        let page = daemon.get(&path).await?;
        let page = page.as_array().context("Invalid child history")?;
        ensure!(page.len() <= CHILD_PAGE_SIZE, "Invalid child page size");
        let done = page.len() < CHILD_PAGE_SIZE;
        items.extend(page.iter().cloned());
        if done {
            break;
        }
    }
    Ok(items)
}

#[derive(Default)]
struct HistoryPages {
    revision: Option<u64>,
    total: Option<u64>,
    items: Vec<Value>,
}

impl HistoryPages {
    fn push(&mut self, id: &str, page: Value) -> Result<bool> {
        ensure!(page["session_id"] == id, "History session ID mismatch");
        let revision = page["history_revision"]
            .as_u64()
            .context("Missing history revision")?;
        let total = page["total_projected_items"]
            .as_u64()
            .context("Missing history total")?;
        ensure!(
            page["offset"].as_u64() == Some(self.items.len() as u64),
            "Unexpected history offset"
        );
        ensure!(
            self.revision.is_none_or(|r| r == revision) && self.total.is_none_or(|t| t == total),
            "History changed during replay"
        );
        let items = page["items"].as_array().context("Missing history items")?;
        ensure!(items.len() <= PAGE_SIZE, "Invalid history page size");
        let end = (self.items.len() as u64)
            .checked_add(items.len() as u64)
            .context("History length overflow")?;
        ensure!(
            end <= total && (end == total || !items.is_empty()),
            "Incomplete history page"
        );
        self.revision = Some(revision);
        self.total = Some(total);
        self.items.extend(items.iter().cloned());
        Ok(end == total)
    }
}

#[cfg(test)]
fn updates(
    session: &str,
    items: &[Value],
    root: &std::path::Path,
) -> Result<Vec<SessionNotification>> {
    Ok(replay_updates(session, items, root, false)?.0)
}

#[cfg(test)]
fn replay_updates(
    session: &str,
    items: &[Value],
    root: &std::path::Path,
    native_children: bool,
) -> Result<(Vec<SessionNotification>, Children)> {
    replay_updates_with_images(
        session,
        items,
        root,
        ReplayOptions {
            native_children,
            ..Default::default()
        },
        &HashMap::new(),
        None,
        &mut { REPLAY_SEARCH_LOCATIONS },
    )
}

fn replay_updates_with_images(
    session: &str,
    items: &[Value],
    root: &std::path::Path,
    options: ReplayOptions,
    images: &HashMap<usize, Value>,
    session_dir: Option<&std::path::Path>,
    remaining: &mut usize,
) -> Result<(Vec<SessionNotification>, Children)> {
    let ReplayOptions {
        native_children,
        compactions,
        display,
    } = options;
    let mut output = Vec::new();
    let mut calls = HashMap::new();
    let mut children = Children::default();
    let mut announced = HashSet::new();
    let mut serial = 0usize;
    let mut emit = |recipient: &str, update: Value| -> Result<()> {
        output.push(serde_json::from_value(
            json!({"sessionId": recipient, "update": update}),
        )?);
        Ok(())
    };
    for (index, item) in items.iter().enumerate() {
        if compactions && let Some(update) = crate::compaction::update(item) {
            emit(session, serde_json::to_value(update)?)?;
            continue;
        }
        match item["type"].as_str() {
            Some("image_reference") => {
                if let Some(content) = images.get(&index) {
                    emit(
                        session,
                        json!({"sessionUpdate":"user_message_chunk", "content":content}),
                    )?;
                }
            }
            Some("user") if item["kind"].is_null() || item["kind"] == "human" => {
                if let Some(text) = item["content"].as_str().filter(|s| !s.is_empty()) {
                    emit(
                        session,
                        json!({"sessionUpdate":"user_message_chunk", "content":{"type":"text", "text":text}}),
                    )?;
                }
            }
            Some("assistant") if item["harness_generated"] != true => {
                if let Some(blocks) = item["blocks"].as_array() {
                    for block in blocks {
                        match block["type"].as_str() {
                            Some("text") => {
                                if let Some(text) = block["text"].as_str().filter(|s| !s.is_empty())
                                {
                                    emit(
                                        session,
                                        json!({"sessionUpdate":"agent_message_chunk", "content":{"type":"text", "text":text}}),
                                    )?;
                                }
                            }
                            Some("tool_use") => {
                                if let (Some(id), Some(name)) = (
                                    block["id"].as_str().filter(|s| !s.is_empty()),
                                    block["name"].as_str().filter(|s| !s.is_empty()),
                                ) {
                                    if name == "conversation_update"
                                        && display.status_display == StatusDisplay::Title
                                    {
                                        continue;
                                    }
                                    let card = format!("polytoken-history:{serial}");
                                    serial += 1;
                                    let (tool, update) = crate::tools::Tool::start(
                                        &card,
                                        name,
                                        &block["input"],
                                        root,
                                        None,
                                        display,
                                    );
                                    calls.insert(id.to_owned(), (card, tool));
                                    emit(session, update)?;
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            Some("tool_result") => {
                // Projected parent history has one result per item; raw child
                // messages instead carry an array of native ToolResult objects.
                let results: Vec<&Value> = match item["results"].as_array() {
                    Some(results) => results.iter().collect(),
                    None => vec![item],
                };
                for result in results {
                    let call_id = result["call_id"]
                        .as_str()
                        .or_else(|| result["tool_use_id"].as_str());
                    if let Some((card, tool)) = call_id.and_then(|id| calls.remove(id)) {
                        let delegation = tool.delegation(result);
                        let job = tool.job().map(str::to_owned);
                        let (mut finished, message, petal) = tool.finish_with_replay(
                            &card,
                            result,
                            session_dir,
                            Some((root, remaining)),
                        );
                        if native_children {
                            if let Some(event) = petal {
                                for mut notification in children.petal.observe(
                                    session,
                                    event,
                                    &mut finished,
                                    display.subagent_display,
                                ) {
                                    let update = notification["update"].take();
                                    emit(
                                        notification["sessionId"]
                                            .as_str()
                                            .context("Missing Petal session")?,
                                        update,
                                    )?;
                                }
                            }
                            if let Some((prompt, handles)) = delegation {
                                for handle in handles.iter().filter(|h| child_path(h, 0).is_some())
                                {
                                    let child = crate::activity::child_id(session, handle);
                                    if announced.insert(handle.to_owned()) {
                                        emit(
                                            session,
                                            json!({"sessionUpdate":"subagent_update","sessionId":child,"title":crate::activity::child_title(handle,None)}),
                                        )?;
                                        let [mut sent, _] = crate::activity::delegation_messages(
                                            session, &child, &prompt,
                                        );
                                        // The child log already contains its copy as a user message.
                                        sent["update"]
                                            .as_object_mut()
                                            .unwrap()
                                            .remove("recipientMessageId");
                                        if display.subagent_display != SubagentDisplay::Compact {
                                            emit(session, sent["update"].take())?;
                                        }
                                        children.native.push(handle.to_owned());
                                    }
                                    crate::activity::link(&mut finished, &child);
                                }
                            } else if let Some(handle) = job
                                && announced.contains(&handle)
                            {
                                crate::activity::link(
                                    &mut finished,
                                    &crate::activity::child_id(session, &handle),
                                );
                            }
                        }
                        emit(session, finished)?;
                        if let Some(message) = message {
                            emit(session, message)?;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Ok((output, children))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(offset: usize, total: usize, revision: u64, items: Value) -> Value {
        json!({"session_id":"s", "offset":offset, "total_projected_items":total,
            "history_revision":revision, "items":items})
    }

    #[test]
    fn pagination_validates_identity_revision_and_progress() {
        let mut pages = HistoryPages::default();
        assert!(!pages.push("s", page(0, 2, 1, json!([{}]))).unwrap());
        assert!(pages.push("s", page(1, 2, 2, json!([{}]))).is_err());
        assert!(pages.push("other", page(1, 2, 1, json!([{}]))).is_err());
        assert!(pages.push("s", page(1, 2, 1, json!([]))).is_err());
        assert!(pages.push("s", page(1, 2, 1, json!([{}]))).unwrap());
    }

    #[test]
    fn replay_includes_rehydrated_images_without_exposing_reference_paths() {
        let items = vec![
            json!({"type":"image_reference", "path":"/private/image.png"}),
            json!({"type":"user","content":"describe"}),
        ];
        let images = HashMap::from([(
            0,
            json!({"type":"image", "mimeType":"image/png", "data":"YWJj"}),
        )]);
        let (notifications, _) = replay_updates_with_images(
            "s",
            &items,
            std::path::Path::new("/project"),
            ReplayOptions::default(),
            &images,
            None,
            &mut { REPLAY_SEARCH_LOCATIONS },
        )
        .unwrap();
        let wire: Vec<Value> = notifications
            .into_iter()
            .map(|n| serde_json::to_value(n).unwrap())
            .collect();
        assert_eq!(wire[0]["update"]["content"]["data"], "YWJj");
        assert_eq!(wire[1]["update"]["content"]["text"], "describe");
        assert!(!format!("{wire:?}").contains("/private"));
    }

    #[test]
    fn replay_shares_search_budget_and_never_partially_links_a_card() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("a.rs"), "a").unwrap();
        std::fs::write(root.join("b.rs"), "b").unwrap();
        let replay = |session: &str, text: &str, remaining: &mut usize| {
            let items = [
                json!({"type":"assistant","blocks":[{"type":"tool_use","id":"1","name":"glob","input":{"pattern":"*.rs"}}]}),
                json!({"type":"tool_result","call_id":"1","content":{"text":text}}),
            ];
            let (updates, _) = replay_updates_with_images(
                session,
                &items,
                root,
                ReplayOptions::default(),
                &HashMap::new(),
                None,
                remaining,
            )
            .unwrap();
            let done = serde_json::to_value(updates.last().unwrap()).unwrap();
            done["update"]["locations"].as_array().map_or(0, Vec::len)
        };
        let mut remaining = 3;
        assert_eq!(replay("parent", "a.rs\nb.rs", &mut remaining), 2);
        assert_eq!(replay("child", "a.rs\nb.rs", &mut remaining), 0);
        assert_eq!(replay("child", "b.rs", &mut remaining), 1);
        assert_eq!(replay("child", "a.rs", &mut remaining), 0);
    }

    #[test]
    fn replay_links_session_files_but_not_failed_operations() {
        let items = vec![
            json!({"type":"assistant","blocks":[
                {"type":"tool_use","id":"1","name":"scratch_file_write","input":{"path":"notes.md"}},
                {"type":"tool_use","id":"2","name":"write_plan","input":{}},
                {"type":"tool_use","id":"3","name":"flag_important","input":{"path":"/denied","mode":"referenced"}}
            ]}),
            json!({"type":"tool_result","call_id":"1","content":{"text":"written"}}),
            json!({"type":"tool_result","call_id":"2","content":{"text":"plan written: /session/plan-001.md"}}),
            json!({"type":"tool_result","call_id":"3","is_error":true,"content":{"text":"denied"}}),
        ];
        let (updates, _) = replay_updates_with_images(
            "s",
            &items,
            std::path::Path::new("/project"),
            ReplayOptions::default(),
            &HashMap::new(),
            Some(std::path::Path::new("/session")),
            &mut { REPLAY_SEARCH_LOCATIONS },
        )
        .unwrap();
        let wire = serde_json::to_value(updates).unwrap();
        let links: Vec<_> = wire
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|u| u["update"]["content"]["text"].as_str())
            .collect();
        assert_eq!(links.len(), 2);
        assert!(links[0].contains("](</session/scratch/notes.md>)"));
        assert!(links[1].contains("](</session/plan-001.md>)"));
    }

    #[test]
    fn replay_only_visible_text_and_safe_tool_status() {
        let items = vec![
            json!({"type":"user","content":"hello"}),
            json!({"type":"user","kind":"reiterated","content":"internal"}),
            json!({"type":"system_reminder","body":"secret"}),
            json!({"type":"assistant","blocks":[
                {"type":"thinking","text":"secret"},
                {"type":"text","text":"answer"},
                {"type":"tool_use","id":"1","name":"read","input":{"password":"secret"}}
            ]}),
            json!({"type":"tool_result","call_id":"1","is_error":true,"content":{"text":"Not found"}}),
        ];
        let notifications = updates("s", &items, std::path::Path::new("/project")).unwrap();
        let wire: Vec<Value> = notifications
            .into_iter()
            .map(|n| serde_json::to_value(n).unwrap())
            .collect();
        assert_eq!(wire.len(), 4);
        assert_eq!(wire[0]["update"]["sessionUpdate"], "user_message_chunk");
        assert_eq!(wire[1]["update"]["content"]["text"], "answer");
        assert_eq!(
            wire[2]["update"]["toolCallId"],
            wire[3]["update"]["toolCallId"]
        );
        assert_eq!(wire[3]["update"]["status"], "failed");
        assert!(
            wire[3]["update"]["content"]
                .to_string()
                .contains("Not found")
        );
        assert!(!format!("{wire:?}").contains("secret"));
        assert!(!format!("{wire:?}").contains("internal"));
    }

    #[test]
    fn petal_replay_keeps_links_and_deduplicates_overlapping_pages() {
        let id = r#"["antigravity","gemini","child-123"]"#;
        let page = json!({"status":"completed","activities":[
            {"kind":"tool_call","sequence":1,"data":{"title":"Check tests","rawInput":{"private":"secret"}}},
            {"kind":"agent_message","sequence":2,"data":{"text":"Done"}}
        ],"result":{"status":"completed","data":{"answer":"Done"}}});
        let mut items = Vec::new();
        for (call, name, input, result) in [
            (
                "1",
                "mcp__petal__delegate",
                json!({"task":"Review","model":"gemini"}),
                json!({"childId":id}),
            ),
            (
                "2",
                "mcp__petal__activity",
                json!({"child_id":id}),
                page.clone(),
            ),
            ("3", "mcp__petal__wait", json!({"child_id":id}), page),
        ] {
            items.push(json!({"type":"assistant","blocks":[{"type":"tool_use","name":name,"id":call,"input":input}]}));
            items.push(
                json!({"type":"tool_result","call_id":call,"content":{"text":result.to_string()}}),
            );
        }
        let (updates, children) =
            replay_updates("parent", &items, std::path::Path::new("/project"), true).unwrap();
        assert!(children.native.is_empty());
        let (child, _, status) = children.petal.entries().next().unwrap();
        assert_eq!(status, "completed");
        let wire = serde_json::to_value(updates).unwrap();
        let entries = wire.as_array().unwrap();
        let answer_count = entries
            .iter()
            .filter(|n| {
                n["sessionId"] == child
                    && n["update"]["content"]["text"]
                        .as_str()
                        .is_some_and(|s| s.trim() == "Done")
            })
            .count();
        assert_eq!(answer_count, 1);
        assert_eq!(
            entries
                .iter()
                .filter(|n| n["update"]["content"].as_array().is_some_and(|v| v
                    .iter()
                    .any(|c| c["type"] == "session" && c["sessionId"] == child)))
                .count(),
            3
        );
        assert!(!wire.to_string().contains("secret"));
        let (fallback, children) =
            replay_updates("parent", &items, std::path::Path::new("/project"), false).unwrap();
        assert_eq!(fallback.len(), 6);
        assert_eq!(children.petal.entries().count(), 0);
    }

    #[test]
    fn announces_children_before_references_and_preserves_card() {
        let items = vec![
            json!({"type":"assistant","blocks":[{"type":"tool_use","id":"x","name":"subagent",
                "input":{"prompt":"Review all tests","model_override":"fast"}}]}),
            json!({"type":"tool_result","call_id":"x","content":{"text":
                r#"{"handles":["worker:one","worker:two","../bad"]}"#}}),
        ];
        let (notifications, children) =
            replay_updates("parent", &items, std::path::Path::new("/project"), true).unwrap();
        let wire: Vec<Value> = notifications
            .into_iter()
            .map(|n| serde_json::to_value(n).unwrap())
            .collect();
        assert_eq!(children.native, ["worker:one", "worker:two"]);
        assert_eq!(wire[1]["update"]["sessionUpdate"], "subagent_update");
        assert_eq!(wire[2]["update"]["sessionUpdate"], "session_message");
        assert_eq!(wire[3]["update"]["sessionUpdate"], "subagent_update");
        assert_eq!(wire[4]["update"]["sessionUpdate"], "session_message");
        assert_eq!(wire[5]["update"]["sessionUpdate"], "tool_call_update");
        let content = wire[5]["update"]["content"].as_array().unwrap();
        assert!(
            content
                .iter()
                .any(|c| c.to_string().contains("Review all tests"))
        );
        for (i, handle) in children.native.iter().enumerate() {
            assert_eq!(content[i + 1]["type"], "session");
            assert_eq!(
                content[i + 1]["sessionId"],
                crate::activity::child_id("parent", handle)
            );
        }
        let (fallback, children) =
            replay_updates("parent", &items, std::path::Path::new("/project"), false).unwrap();
        assert!(children.native.is_empty());
        assert_eq!(fallback.len(), 2);
    }

    #[test]
    fn raw_child_results_and_private_records() {
        let items = vec![
            json!({"type":"user","kind":"human","content":"visible"}),
            json!({"type":"user","kind":"reiterated","content":"hidden input"}),
            json!({"type":"assistant","harness_generated":true,"blocks":[{"type":"text","text":"hidden scaffold"}]}),
            json!({"type":"assistant","blocks":[{"type":"thinking","text":"private thought"},
                {"type":"text","text":"visible answer"},
                {"type":"tool_use","id":"a","name":"read","input":{}}]}),
            json!({"type":"tool_result","results":[{"tool_use_id":"a","content":{"text":"done"}}]}),
        ];
        let wire: Vec<Value> = updates("child", &items, std::path::Path::new("/project"))
            .unwrap()
            .into_iter()
            .map(|n| serde_json::to_value(n).unwrap())
            .collect();
        assert_eq!(wire.len(), 4);
        assert_eq!(wire[3]["update"]["status"], "completed");
        assert!(wire[3].to_string().contains("done"));
        assert!(!format!("{wire:?}").contains("hidden"));
        assert!(!format!("{wire:?}").contains("private thought"));
    }

    #[test]
    fn child_paths_reject_url_injection() {
        assert_eq!(
            child_path("worker:one", 256).unwrap(),
            "/subagent/worker:one/history?offset=256&limit=256"
        );
        for invalid in [
            "",
            ".",
            "..",
            "../x",
            "x/y",
            "x?limit=0",
            "x%2fy",
            "x#y",
            "x\\y",
        ] {
            assert!(child_path(invalid, 0).is_none(), "{invalid}");
        }
    }
}
