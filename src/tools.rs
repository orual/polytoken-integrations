//! Shared live and replay presentation. Polytoken remains the only writer.
use crate::config::{DisplayOptions, ImagePreviews, ToolDetail};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const MAX_DETAIL: usize = 256 * 1024;

/// Keep image bytes out of Markdown, even if the daemon only provides a
/// fallback or the image is not supported by the client.
pub(crate) fn image_block(image: &Value) -> Option<Value> {
    let mime = image["media_type"].as_str()?;
    let data = image["data"].as_str()?;
    if !matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) || data.is_empty()
        || data.len() > 6_666_668
    {
        return None;
    }
    if STANDARD.decode(data).ok()?.len() > 5_000_000 {
        return None;
    }
    Some(json!({"type":"image","mimeType":mime,"data":data}))
}

fn detail(value: &Value) -> Value {
    fn scrub(value: &mut Value) {
        match value {
            Value::Object(fields) => {
                for (key, item) in fields {
                    let key = key.to_ascii_lowercase().replace('-', "_");
                    if matches!(
                        key.as_str(),
                        "private" | "authorization" | "cookie" | "env" | "apikey"
                    ) || ["password", "token", "secret", "api_key", "private_key"]
                        .iter()
                        .any(|suffix| key.ends_with(suffix))
                    {
                        *item = json!("[redacted]");
                    } else {
                        scrub(item);
                    }
                }
            }
            Value::Array(items) => items.iter_mut().for_each(scrub),
            _ => {}
        }
    }
    let mut clean = value.clone();
    scrub(&mut clean);
    let text = clean
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| clean.to_string());
    if text.len() > MAX_DETAIL {
        return json!(format!(
            "{}\n[truncated]",
            &text[..text.floor_char_boundary(MAX_DETAIL)]
        ));
    }
    clean
}

fn kind(name: &str) -> &'static str {
    match name.strip_prefix("scratch_").unwrap_or(name) {
        "file_read" | "file_read_hashline" | "read_goal" | "mcp_read_resource" => "read",
        "file_edit_search_replace"
        | "file_edit_hashline"
        | "file_write"
        | "patch_edit"
        | "write_plan"
        | "edit_plan" => "edit",
        "file_delete" | "todo_delete" => "delete",
        "glob" | "grep" | "web_search" | "tool_search" => "search",
        "shell_exec" | "shell_monitor" | "shell_service" => "execute",
        "web_fetch" => "fetch",
        "switch_facet" => "switch_mode",
        _ => "other",
    }
}

fn paths(name: &str, input: &Value, cwd: &Path) -> Vec<PathBuf> {
    if name.starts_with("scratch_") || !cwd.is_absolute() {
        return vec![];
    }
    let mut paths = Vec::new();
    let mut add = |path: &str| {
        let path = cwd.join(path);
        if !paths.contains(&path) {
            paths.push(path);
        }
    };
    if name == "patch_edit" {
        for line in input["patch"].as_str().unwrap_or_default().lines() {
            for prefix in [
                "*** Add File: ",
                "*** Update File: ",
                "*** Delete File: ",
                "*** Move to: ",
            ] {
                if let Some(path) = line.strip_prefix(prefix) {
                    add(path.trim());
                }
            }
        }
    } else if name.starts_with("file_")
        || matches!(name, "grep" | "glob" | "lsp" | "flag_important")
    {
        match &input["path"] {
            Value::String(path) => add(path),
            Value::Array(items) => items.iter().filter_map(Value::as_str).for_each(add),
            _ => {}
        }
    }
    paths
}

pub struct Tool {
    display: DisplayOptions,
    name: String,
    input: Value,
    before: Vec<crate::snapshot::Snapshot>,
}

fn text_content(body: String) -> Value {
    json!([{"type":"content","content":{"type":"text","text":body}}])
}

impl Tool {
    fn card(&self, output: &Value, failed: bool) -> (String, String) {
        let (mut title, mut body) =
            crate::presentation::card(&self.name, &detail(&self.input), output);
        if failed && self.name.starts_with("mcp__") {
            title.push_str(" · failed");
        }
        match self.display.tool_detail {
            ToolDetail::Compact if !failed && body.len() > 512 => {
                body.truncate(body.floor_char_boundary(512));
                body.push_str("\n\n… [compact preview]");
            }
            ToolDetail::Verbose => {
                body = format!("**Tool:** `{}`\n\n{body}", self.name);
            }
            _ => {}
        }
        (title, body)
    }

    /// Update a repeated call in place. Keep the original pre-edit snapshot.
    pub fn revise(&mut self, id: &str, name: &str, input: &Value) -> Option<Value> {
        if name != self.name || input.is_null() || input == &self.input {
            return None;
        }
        self.input = input.clone();
        let (title, body) = self.card(&Value::Null, false);
        Some(json!({"sessionUpdate":"tool_call_update","toolCallId":id,
            "title":title,"content":text_content(body),"status":"in_progress"}))
    }

    pub fn delegation(&self, result: &Value) -> Option<(String, Vec<String>)> {
        if self.name != "subagent" || result["is_error"] == true {
            return None;
        }
        let output = result["content_full"]["text"]
            .as_str()
            .or_else(|| result["content"]["text"].as_str())
            .or_else(|| result["content"].as_str())?;
        let payload: Value = serde_json::from_str(output).ok()?;
        let handles = payload["handles"]
            .as_array()?
            .iter()
            .filter_map(Value::as_str)
            .filter(|h| !h.is_empty())
            .map(str::to_owned)
            .collect();
        Some((
            self.input["prompt"]
                .as_str()
                .unwrap_or("Delegated task")
                .to_owned(),
            handles,
        ))
    }

    pub fn job(&self) -> Option<&str> {
        self.input["job_id"].as_str()
    }

    pub fn start(
        id: &str,
        name: &str,
        input: &Value,
        cwd: &Path,
        live_root: Option<&Path>,
        display: DisplayOptions,
    ) -> (Self, Value) {
        let locations = paths(name, input, cwd);
        let mut tool = Self {
            name: name.to_owned(),
            input: input.clone(),
            before: Vec::new(),
            display,
        };
        let (title, body) = tool.card(&Value::Null, false);
        let mut update = json!({
            "sessionUpdate":"tool_call","toolCallId":id,"name":name,"title":title,
            "kind":kind(name),"status":"in_progress",
            "locations":locations.iter().map(|path| json!({"path":path})).collect::<Vec<_>>()
        });
        if !body.trim().is_empty() {
            update["content"] = text_content(body);
        }
        tool.before = match (live_root, name) {
            (
                Some(root),
                "file_write"
                | "file_edit_search_replace"
                | "file_edit_hashline"
                | "file_delete"
                | "patch_edit",
            ) => locations
                .iter()
                .take(16)
                .filter_map(|path| crate::snapshot::Snapshot::capture(root, path))
                .collect(),
            _ => Vec::new(),
        };
        (tool, update)
    }

    fn file_result(
        &self,
        output: &Value,
        target: Option<&Path>,
        session_dir: Option<&Path>,
    ) -> Option<(&'static str, PathBuf)> {
        let text = output.as_str().unwrap_or_default();
        match self.name.as_str() {
            "write_plan" | "edit_plan" => {
                let (label, prefix) = if self.name == "write_plan" {
                    ("Plan written", "plan written: ")
                } else {
                    ("Plan updated", "plan updated: ")
                };
                let path = target.or_else(|| text.strip_prefix(prefix).map(Path::new))?;
                path.is_absolute().then(|| (label, path.to_owned()))
            }
            "flag_important" if self.input["remove"] != true => {
                let (label, suffix) = match self.input["mode"].as_str()? {
                    "included" => ("Included", " as included"),
                    "referenced" => ("Referenced", " as referenced"),
                    _ => return None,
                };
                let path = text
                    .strip_prefix("flagged ")
                    .and_then(|s| s.strip_suffix(suffix))
                    .or_else(|| self.input["path"].as_str())?;
                Some((label, path.into()))
            }
            name if name.starts_with("scratch_file_") => {
                let path = if let Some(target) = target {
                    target.to_owned()
                } else {
                    let root = session_dir?.join("scratch");
                    let path = root.join(self.input["path"].as_str()?);
                    if !root.is_absolute()
                        || !path.starts_with(&root)
                        || path
                            .components()
                            .any(|part| part == std::path::Component::ParentDir)
                    {
                        return None;
                    }
                    path
                };
                Some(("Scratch file", path))
            }
            _ => None,
        }
    }

    pub fn finish(
        self,
        id: &str,
        result: &Value,
        session_dir: Option<&Path>,
    ) -> (Value, Option<Value>, Option<crate::petal::Observation>) {
        let failed = result["is_error"] == true;
        let mut update = json!({"sessionUpdate":"tool_call_update","toolCallId":id,
            "status": if failed {"failed"} else {"completed"}});
        let target = result["write_target"]
            .as_str()
            .map(Path::new)
            .filter(|p| p.is_absolute());
        if let Some(path) = target {
            update["locations"] = json!([{"path":path}]);
        }
        let display = result
            .get("content_full")
            .or_else(|| result.get("live_display"));
        let image = display
            .and_then(|d| d.get("image"))
            .or_else(|| result["content"].get("image"));
        let output = if let Some(image) = image {
            image
                .get("text_fallback")
                .cloned()
                .unwrap_or_else(|| json!("Image result"))
        } else {
            display
                .and_then(|d| d.get("text"))
                .or_else(|| result["content"].get("text"))
                .or_else(|| result.get("content"))
                .or(display)
                .map(detail)
                .unwrap_or_default()
        };
        // MCP transports often wrap structured results in a text block. Apply
        // the same redaction to decoded fields as to native tool results.
        let output = if self.name.starts_with("mcp__")
            && let Some(text) = output.as_str()
            && let Ok(parsed @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str(text)
        {
            detail(&parsed)
        } else {
            output
        };
        let message = if failed {
            None
        } else {
            self.file_result(&output, target, session_dir)
                .and_then(|(label, path)| {
                    if path.is_absolute() {
                        update["locations"] = json!([{"path":path}]);
                    }
                    let link = crate::presentation::file_link(path.to_str()?);
                    Some(json!({"sessionUpdate":"agent_message_chunk","content":{
                        "type":"text","text": format!("\n\n**{label}:** {link}\n\n")
                    }}))
                })
        };
        let (title, body) = self.card(&output, failed);
        update["title"] = Value::String(title);
        if !failed {
            let mut content: Vec<_> = self
                .before
                .into_iter()
                .filter_map(|s| s.diff(&self.name, target))
                .collect();
            if content.is_empty() {
                content = crate::edits::content(&self.name, &self.input, result);
            }
            if !content.is_empty() {
                update["content"] = Value::Array(content);
            }
        }
        if update["content"].is_null() && !body.trim().is_empty() {
            update["content"] = text_content(body);
        } else if self.display.tool_detail == ToolDetail::Verbose
            && let Some(content) = update["content"].as_array_mut()
        {
            content.push(json!({"type":"content","content":{"type":"text","text":body}}));
        }
        if self.display.image_previews == ImagePreviews::On
            && let Some(block) = image.and_then(image_block)
        {
            if !update["content"].is_array() {
                update["content"] = json!([]);
            }
            update["content"]
                .as_array_mut()
                .unwrap()
                .push(json!({"type":"content","content":block}));
        }
        let petal = if failed {
            None
        } else {
            crate::petal::Observation::new(&self.name, &self.input, output)
        };
        (update, message, petal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn petal_cards_decode_delegation_and_activity_in_normal_mode() {
        let child = r#"["antigravity","gemini-4-hydrogen-medium","d0165636-6d48-41af"]"#;
        let task = "Explain progress events.\nDo not change files.";
        let (tool, start) = Tool::start(
            "d",
            "mcp__petal__delegate",
            &json!({"model":"gemini-4-hydrogen-medium","task":task}),
            Path::new("/project"),
            None,
            Default::default(),
        );
        assert!(
            start["title"]
                .as_str()
                .unwrap()
                .contains("gemini-4-hydrogen-medium")
        );
        let result = json!({"childId":child,"model":"gemini-4-hydrogen-medium","next":"Use wait."});
        let (card, _, _) = tool.finish(
            "d",
            &json!({"content_full":{"text":result.to_string()}}),
            None,
        );
        let title = card["title"].as_str().unwrap();
        assert!(
            title.contains("antigravity")
                && title.contains("d0165636")
                && title.contains("Explain progress")
        );
        let text = card["content"][0]["content"]["text"].as_str().unwrap();
        assert!(
            text.contains(task) && text.contains("d0165636-6d48-41af") && !text.contains("childId")
        );

        let (tool, _) = Tool::start(
            "w",
            "mcp__acp__petal_wait",
            &json!({"child_id":child,"timeout":10}),
            Path::new("/project"),
            None,
            Default::default(),
        );
        let result = json!({"status":"completed","activities":[{"kind":"agent_message","data":{"text":"Final reply"}}],
            "result":{"status":"completed","data":{"answer":"Final reply","api_key":"do-not-show"}},"nextAfter":2});
        let (card, _, _) = tool.finish("w", &json!({"content":{"text":result.to_string()}}), None);
        assert!(
            card["title"]
                .as_str()
                .unwrap()
                .contains("completed · 1 event")
        );
        let text = card["content"][0]["content"]["text"].as_str().unwrap();
        assert!(text.starts_with("**Final answer**"));
        assert_eq!(text.matches("Final reply").count(), 1);
        assert!(!text.contains("do-not-show"));
    }

    #[test]
    fn compact_keeps_errors_and_disabled_previews_keep_text() {
        let prefs = DisplayOptions {
            tool_detail: ToolDetail::Compact,
            image_previews: ImagePreviews::Off,
            ..Default::default()
        };
        let (tool, _) = Tool::start(
            "t",
            "file_read",
            &json!({"path":"example.png"}),
            Path::new("/project"),
            None,
            prefs,
        );
        let long = json!("ä".repeat(500));
        assert!(tool.card(&long, false).1.contains("compact preview"));
        assert!(tool.card(&long, true).1.contains(long.as_str().unwrap()));
        let (update, _, _) = tool.finish("t", &json!({"content":{"image":{"media_type":"image/png","data":"YWJj","text_fallback":"Screenshot"}}}), None);
        assert!(update.to_string().contains("Screenshot"));
        assert!(!update.to_string().contains("YWJj"));
    }

    #[test]
    fn image_results_have_native_content_not_base64_text() {
        let data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let image =
            json!({"image":{"media_type":"image/png","data":data,"text_fallback":"Screenshot"}});
        for result in [
            json!({"content_full":image}),
            json!({"content":image,"live_display":{"text":"Screenshot"}}),
        ] {
            let (tool, _) = Tool::start(
                "t",
                "file_read",
                &json!({"path":"example.png"}),
                Path::new("/project"),
                None,
                DisplayOptions::default(),
            );
            let (update, _, _) = tool.finish("t", &result, None);
            let wire: agent_client_protocol::v1::schema::SessionUpdate =
                serde_json::from_value(update).unwrap();
            let wire = serde_json::to_value(wire).unwrap();
            assert_eq!(wire["content"][1]["content"]["data"], data);
            assert!(!wire["content"][0].to_string().contains(data));
        }
        assert!(image_block(&json!({"media_type":"image/png","data":"!"})).is_none());
    }
}
