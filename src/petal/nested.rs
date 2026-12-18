//! Some harnesses expose a worker only as a tool. Represent its visible
//! output as a read-only child, never as a resumable upstream session.
use crate::activity::{delegation_messages, link, params};
use crate::presentation::first_line;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Nested(BTreeMap<String, Call>);

struct Call {
    id: String,
    title: String,
    status: &'static str,
    text: String,
}

impl Nested {
    pub fn entries(&self) -> impl Iterator<Item = (&str, &str, &str)> {
        self.0
            .values()
            .map(|call| (call.id.as_str(), call.title.as_str(), call.status))
    }

    pub fn project(
        &mut self,
        parent: &str,
        data: &Value,
        card: &mut Value,
        updates: &mut Vec<Value>,
    ) {
        let Some(key) = data["toolCallId"]
            .as_str()
            .filter(|k| !k.is_empty() && k.len() <= 2048)
        else {
            return;
        };
        if data["content"]
            .as_array()
            .is_some_and(|items| items.iter().any(|i| i["type"] == "session"))
        {
            return;
        }
        if !self.0.contains_key(key) {
            let label = data["title"].as_str().unwrap_or_default();
            let polytoken = key.starts_with("polytoken-child:") && label.starts_with("Subagent: ");
            if !polytoken && data["name"] != "invoke_subagent" && label != "invoke_subagent" {
                return;
            }
            let input = data["rawInput"]
                .as_object()
                .or_else(|| data["args"].as_object());
            let field = |keys: &[&str]| {
                keys.iter()
                    .find_map(|k| input?.get(*k)?.as_str().filter(|s| !s.is_empty()))
            };
            let task = field(&[
                "task",
                "prompt",
                "instruction",
                "instructions",
                "description",
            ]);
            let title = if polytoken {
                label.trim_start_matches("Subagent: ").to_owned()
            } else {
                let name = field(&[
                    "agent_name",
                    "agentName",
                    "subagent_type",
                    "agent",
                    "name",
                    "model",
                ])
                .or(task)
                .unwrap_or("Subagent");
                format!("Antigravity · {}", first_line(name, 84))
            };
            let id = format!("petal-nested:{}:{parent}:{key}", parent.len());
            updates.push(params(
                parent,
                json!({"sessionUpdate":"subagent_update","sessionId":id,
                "title":title,"state":{"state":"running"}}),
            ));
            if let Some(task) = task {
                updates.extend(delegation_messages(parent, &id, task));
            }
            self.0.insert(
                key.to_owned(),
                Call {
                    id,
                    title,
                    status: "running",
                    text: String::new(),
                },
            );
        }
        let call = self.0.get_mut(key).unwrap();
        link(card, &call.id);
        if call.status != "running" {
            return;
        }
        let text = data["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| c["content"]["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let text = if text.is_empty() {
            data["rawOutput"].as_str().unwrap_or_default()
        } else {
            &text
        };
        if !text.is_empty() {
            call.text = text[..text.floor_char_boundary(64 * 1024)].to_owned();
        }
        match data["status"].as_str() {
            Some("completed") => call.end(parent, "completed", updates),
            Some("failed") => call.end(parent, "failed", updates),
            _ => {}
        }
    }

    pub fn finish(&mut self, parent: &str, updates: &mut Vec<Value>) {
        for call in self.0.values_mut().filter(|c| c.status == "running") {
            call.end(parent, "cancelled", updates);
        }
    }
}

impl Call {
    fn end(&mut self, parent: &str, status: &'static str, updates: &mut Vec<Value>) {
        self.status = status;
        if !self.text.is_empty() {
            updates.push(params(
                &self.id,
                json!({"sessionUpdate":"agent_message_chunk",
                "content":{"type":"text","text":std::mem::take(&mut self.text)}}),
            ));
        }
        let state = match status {
            "completed" => json!({"state":"idle","stopReason":"end_turn"}),
            "failed" => {
                json!({"state":"idle","stopReason":"error","error":{"code":-32000,"message":"Subagent tool failed"}})
            }
            _ => json!({"state":"idle","stopReason":"cancelled"}),
        };
        updates.push(params(
            parent,
            json!({"sessionUpdate":"subagent_update","sessionId":self.id,"state":state}),
        ));
    }
}
