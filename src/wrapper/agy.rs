//! Best-effort, read-only Antigravity native delegations. A parent's tool
//! completion means the child was *created*, not that it finished.
use crate::activity::{delegation_messages, params};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::SystemTime,
};
use uuid::Uuid;

#[derive(Default)]
pub struct Watch {
    parents: BTreeMap<String, SystemTime>,
    runs: BTreeMap<Uuid, Run>,
}

struct Run {
    parent: String,
    sender: Uuid,
    title: String,
    task: String,
    seen: Option<u64>,
    modified: Option<SystemTime>,
    finished: bool,
}

fn file(id: Uuid) -> PathBuf {
    PathBuf::from(".gemini/antigravity-cli/brain")
        .join(id.to_string())
        .join(".system_generated/logs/transcript.jsonl")
}

fn arg(args: &Value, key: &str) -> Option<String> {
    let text = args[key].as_str()?;
    Some(serde_json::from_str::<String>(text).unwrap_or_else(|_| text.to_owned()))
}

fn steps(home: &Path, id: Uuid, last: Option<SystemTime>) -> Option<(SystemTime, Vec<Value>)> {
    let relative = file(id);
    let modified = home
        .join(&relative)
        .symlink_metadata()
        .ok()?
        .modified()
        .ok()?;
    if last == Some(modified) {
        return None;
    }
    let text = crate::snapshot::read_bounded(home, &relative, 8 * 1024 * 1024).ok()?;
    let rows = text
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<Vec<Value>, _>>()
        .ok()?;
    Some((modified, rows))
}

// Only the generated result immediately following invoke_subagent is an
// authority. Never follow logAbsoluteUri or search arbitrary prose for IDs.
fn binding(pair: &[Value], cwd: &Path) -> Option<(Uuid, String, String)> {
    let [call, result] = pair else { return None };
    if call["type"] != "PLANNER_RESPONSE"
        || call["source"] != "MODEL"
        || result["type"] != "GENERIC"
        || result["source"] != "MODEL"
        || result["status"] != "DONE"
    {
        return None;
    }
    let tool = call["tool_calls"]
        .as_array()?
        .iter()
        .find(|t| t["name"] == "invoke_subagent")?;
    let (_, body) = result["content"]
        .as_str()?
        .split_once("Created the following subagent:\n")?;
    let data = serde_json::Deserializer::from_str(body)
        .into_iter::<Value>()
        .next()?
        .ok()?;
    let child = Uuid::parse_str(data["conversationId"].as_str()?).ok()?;
    if !data["workspaceUris"].as_array()?.iter().any(|uri| {
        uri.as_str()
            .and_then(|s| reqwest::Url::parse(s).ok())
            .and_then(|u| u.to_file_path().ok())
            .as_deref()
            == Some(cwd)
    }) {
        return None;
    }
    let role = arg(&tool["args"], "Role").unwrap_or_else(|| "Subagent".into());
    let prompt = arg(&tool["args"], "Prompt")?;
    if prompt.is_empty() || prompt.len() > 65536 {
        return None;
    }
    Some((child, role, prompt))
}

impl Watch {
    pub fn active(&self) -> bool {
        self.runs.values().any(|r| !r.finished)
    }

    pub fn poll(&mut self, home: &Path, cwd: &Path, parents: &[(String, Uuid)]) -> Vec<Value> {
        for (parent, sender) in parents {
            let Some((modified, rows)) = steps(home, *sender, self.parents.get(parent).copied())
            else {
                continue;
            };
            self.parents.insert(parent.clone(), modified);
            for (id, role, task) in rows
                .windows(2)
                .filter_map(|pair| binding(pair, cwd))
                .take(128)
            {
                if id == *sender {
                    continue;
                }
                self.runs.entry(id).or_insert_with(|| Run {
                    parent: parent.clone(),
                    sender: *sender,
                    title: format!(
                        "Antigravity · {}",
                        crate::presentation::first_line(&role, 96)
                    ),
                    task,
                    seen: None,
                    modified: None,
                    finished: false,
                });
            }
        }
        let mut updates = Vec::new();
        for (&id, run) in &mut self.runs {
            if run.finished {
                continue;
            }
            let Some((modified, rows)) = steps(home, id, run.modified) else {
                continue;
            };
            run.modified = Some(modified);
            let Some(first) = rows.first() else { continue };
            let header = first["content"].as_str().unwrap_or_default();
            if first["type"] != "SYSTEM_MESSAGE"
                || first["source"] != "SYSTEM"
                || !header.lines().any(|l| {
                    l.starts_with("[Message] timestamp=")
                        && l.split_whitespace().nth(2) == Some(&format!("sender={}", run.sender))
                })
                || !header.contains(&run.task)
            {
                continue;
            }
            let child = format!("agy-child:{}:{}:{id}", run.parent.len(), run.parent);
            if run.seen.is_none() {
                updates.push(params(
                    &run.parent,
                    json!({"sessionUpdate":"subagent_update","sessionId":child,
                    "title":run.title,"state":{"state":"running"}}),
                ));
                updates.extend(delegation_messages(&run.parent, &child, &run.task));
                run.seen = Some(0);
            }
            for row in &rows {
                let Some(index) = row["step_index"].as_u64() else {
                    continue;
                };
                if Some(index) <= run.seen || row["status"] != "DONE" {
                    continue;
                }
                run.seen = Some(index);
                if row["type"] != "PLANNER_RESPONSE" || row["source"] != "MODEL" {
                    continue;
                }
                // Explicit allowlist: no thinking, system prompts, raw inputs or file bodies.
                let calls = row["tool_calls"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                for (n, call) in calls.iter().enumerate() {
                    let Some(name) = call["name"].as_str() else {
                        continue;
                    };
                    if name == "send_message" {
                        if arg(&call["args"], "Recipient").as_deref()
                            == Some(&run.sender.to_string())
                            && let Some(text) = arg(&call["args"], "Message")
                        {
                            updates.push(params(&child,json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}})));
                        }
                    } else {
                        updates.push(params(&child,json!({"sessionUpdate":"tool_call","toolCallId":format!("agy:{id}:{index}:{n}"),
                            "title":name.replace('_'," "),"kind":"other","status":"completed"})));
                    }
                }
                if calls.is_empty()
                    && let Some(text) = row["content"].as_str().filter(|s| !s.is_empty())
                {
                    updates.push(params(&child,json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":format!("\n\n{text}")}})));
                    updates.push(params(
                        &run.parent,
                        json!({"sessionUpdate":"subagent_update","sessionId":child,
                        "state":{"state":"idle","stopReason":"end_turn"}}),
                    ));
                    run.finished = true;
                    break;
                }
            }
        }
        updates
    }
}

#[test]
fn only_replay_verified_child_outputs_once() {
    let home = tempfile::tempdir().unwrap();
    let parent = Uuid::new_v4();
    let child = Uuid::new_v4();
    let write = |id, rows: Vec<Value>| {
        let path = home.path().join(file(id));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            path,
            rows.iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
    };
    let binding = json!({"conversationId":child.to_string(),"workspaceUris":["file:///project"]});
    write(
        parent,
        vec![
            json!({"type":"PLANNER_RESPONSE","source":"MODEL","tool_calls":[{"name":"invoke_subagent","args":{"Prompt":"Inspect","Role":"Reader"}}]}),
            json!({"type":"GENERIC","source":"MODEL","status":"DONE","content":format!("Created the following subagent:\n{binding}")}),
        ],
    );
    let log = |sender| {
        vec![
            json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","content":format!("[Message] timestamp=1 sender={sender}\nInspect")}),
            json!({"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","source":"MODEL","thinking":"hidden","tool_calls":[{"name":"read_file","args":{"file":"hidden"}}]}),
            json!({"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","source":"MODEL","content":"finished"}),
        ]
    };
    let poll = |watch: &mut Watch, cwd: &str| {
        watch.poll(home.path(), Path::new(cwd), &[("editor".into(), parent)])
    };
    write(child, log(child));
    assert!(poll(&mut Watch::default(), "/project").is_empty());
    write(child, log(parent));
    assert!(poll(&mut Watch::default(), "/other").is_empty());
    let mut watch = Watch::default();
    let replay = poll(&mut watch, "/project");
    for row in &replay {
        serde_json::from_value::<crate::acp::SessionNotification>(row.clone()).unwrap();
    }
    let text = json!(replay).to_string();
    assert!(text.contains("read file") && text.contains("finished") && !text.contains("hidden"));
    assert!(!watch.active() && poll(&mut watch, "/project").is_empty());
}
