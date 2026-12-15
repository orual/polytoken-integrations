//! Human-facing ACP text, shared by live updates and replay.
use serde_json::Value;

pub fn usage(state: &Value) -> Option<agent_client_protocol::v1::schema::UsageUpdate> {
    if !state["native_context"].is_null()
        && state["native_context"]["occupancy"]["type"] != "measured"
    {
        return None;
    }
    let context = &state["context_usage"];
    let size = context["effective_limit_tokens"]
        .as_u64()
        .or_else(|| context["limit_tokens"].as_u64())?;
    if size == 0 {
        return None;
    }
    let mut used = context["used_tokens"].as_u64()?;
    if context["usage_includes_fixed_overhead"] != true {
        used = used.saturating_add(
            context["fixed_overhead_tokens"]
                .as_u64()
                .unwrap_or_default(),
        );
    }
    Some(agent_client_protocol::v1::schema::UsageUpdate::new(
        used, size,
    ))
}

pub(crate) fn first_line(text: &str, limit: usize) -> String {
    let line = text.trim().lines().next().unwrap_or_default();
    let mut short = line.chars().take(limit).collect::<String>();
    if short.len() < line.len() {
        short.push('…');
    }
    short
}

pub fn session_title(state: &Value) -> Option<String> {
    let original = state["session_title"].as_str().unwrap_or_default().trim();
    let status = state["conversation_updates"]
        .as_array()
        .and_then(|entries| entries.last())
        .and_then(|entry| entry["text"].as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let Some(status) = status else {
        return (!original.is_empty()).then(|| original.to_owned());
    };
    let mut prefix = original;
    for sep in [": ", " — ", " – ", " - "] {
        if let Some((first, _)) = prefix.split_once(sep) {
            prefix = first;
        }
    }
    let prefix = prefix
        .split_whitespace()
        .take(4)
        .collect::<Vec<_>>()
        .join(" ");
    let prefix = first_line(&prefix, 28);
    if prefix.is_empty() || prefix == status {
        Some(status.to_owned())
    } else {
        Some(format!("{prefix}: {status}"))
    }
}

pub(crate) fn fields(value: &Value, skip: &[&str]) -> String {
    let Some(object) = value.as_object() else {
        return readable(value);
    };
    object
        .iter()
        .filter(|(key, v)| !skip.contains(&key.as_str()) && !v.is_null())
        .map(|(key, v)| {
            let label = key.replace('_', " ");
            let mut chars = label.chars();
            let first = chars
                .next()
                .map(|c| c.to_uppercase().to_string())
                .unwrap_or_default();
            format!("**{first}{}:** {}", chars.as_str(), readable(v))
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub(crate) fn readable(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(readable).collect::<Vec<_>>().join("\n\n"),
        Value::Object(_) => fields(value, &[]),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

pub(crate) fn code(text: &str) -> String {
    let mut fence = "```".to_owned();
    while text.contains(&fence) {
        fence.push('`');
    }
    format!("{fence}\n{text}\n{fence}")
}

fn question_text(input: &Value, result: &Value) -> Option<String> {
    let questions = input["questions"].as_array()?;
    let mut sections = vec![];
    for q in questions {
        let mut lines = vec![format!("**{}**", q["question"].as_str()?)];
        if let Some(context) = q["context"].as_str() {
            lines.push(context.to_owned());
        }
        let answer = result["answers"]
            .as_array()
            .and_then(|answers| answers.iter().find(|a| a["question_id"] == q["id"]));
        if let Some(options) = q["options"].as_array() {
            for option in options {
                let selected = answer
                    .and_then(|a| a["selected_option_ids"].as_array())
                    .is_some_and(|ids| ids.contains(&option["id"]));
                let label = option["label"].as_str()?;
                let mark = if selected { "✓ " } else { "" };
                let description = option["description"].as_str().unwrap_or_default();
                let mut line = format!("- {mark}{label}");
                if !description.is_empty() {
                    line.push_str(&format!(" — {description}"));
                }
                if let Some(reason) = option["justification"].as_str() {
                    line.push_str(&format!(" ({reason})"));
                }
                lines.push(line);
            }
        }
        if let Some(text) = answer.and_then(|a| a["free_text"].as_str()) {
            lines.push(format!("**Custom answer:** {text}"));
        }
        sections.push(lines.join("\n\n"));
    }
    Some(sections.join("\n\n---\n\n"))
}

fn job_summary(job: &str, output: &str) -> String {
    let status = output
        .lines()
        .find_map(|line| line.strip_prefix("status: "))
        .or_else(|| output.lines().next()?.strip_prefix(&format!("job {job} ")))
        .unwrap_or_default();
    first_line(status, 84)
}

/// Zed resolves explicit absolute Markdown destinations outside worktrees too.
/// Code-span auto-linking alone only looks in the workspace.
pub fn file_link(path: &str) -> String {
    if path.contains('`') || path.chars().any(char::is_control) {
        return format!(
            "`{}`",
            path.replace(|c: char| c == '`' || c.is_control(), "�")
        );
    }
    if std::path::Path::new(path).is_absolute() && !path.contains(['<', '>', '#', '\\', '&']) {
        format!("[`{path}`](<{path}>)")
    } else {
        format!("`{path}`")
    }
}

fn search_values(value: &Value) -> Vec<&str> {
    match value {
        Value::String(s) => vec![s],
        Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    }
}

/// Polytoken appends up to two notices: a result cap and a walk budget.
pub fn search_output(text: &str) -> (&str, &str) {
    let mut results = text.trim_end_matches('\n');
    for _ in 0..2 {
        let Some((before, note)) = results.rsplit_once("\n\n") else {
            break;
        };
        if note.len() < 100
            && !note.contains('\n')
            && (note == "walk budget exhausted; results are partial"
                || note.starts_with("(results truncated at ")
                || note.ends_with(" more results not shown)"))
        {
            results = before.trim_end_matches('\n');
        } else {
            break;
        }
    }
    (results, text[results.len()..].trim())
}

pub fn search_card(
    name: &str,
    input: &Value,
    output: &Value,
    replay: bool,
    failed: bool,
) -> (String, String) {
    let patterns = search_values(&input["pattern"]);
    let roots = search_values(&input["path"]);
    let mut title = format!("{name}: {}", first_line(&patterns.join(" | "), 72));
    if let Some(root) = roots.first() {
        title.push_str(&format!(" in {}", first_line(root, 48)));
        if roots.len() > 1 {
            title.push_str(&format!(" +{}", roots.len() - 1));
        }
    }
    let mut body = format!("**Pattern**\n\n{}", code(&patterns.join("\n")));
    if !roots.is_empty() {
        body.push_str(&format!("\n\n**Search in**\n\n{}", code(&roots.join("\n"))));
    }
    let options = fields(input, &["pattern", "path"]);
    if !options.is_empty() {
        body.push_str(&format!("\n\n{options}"));
    }
    if output.is_null() {
        return (title, body);
    }
    let text = readable(output);
    let (results, notes) = search_output(&text);
    let count = results.lines().count();
    let unit = if name == "glob" {
        "file"
    } else {
        "result line"
    };
    let summary = format!("{count} {unit}{}", if count == 1 { "" } else { "s" });
    if failed {
        title.push_str(" · failed");
        body.push_str("\n\n**Error**");
    } else {
        title.push_str(&format!(" · {summary}"));
        if !notes.is_empty() {
            title.push_str(" (partial)");
        }
        body.push_str(&format!("\n\n**Returned: {summary}**"));
    }
    let preview = if replay {
        let end = results
            .match_indices('\n')
            .nth(19)
            .map_or(results.len(), |(i, _)| i);
        &results[..results.floor_char_boundary(end.min(4096))]
    } else {
        results
    };
    if !preview.is_empty() {
        body.push_str(&format!("\n\n{}", code(preview)));
    }
    if preview.len() < results.len() {
        body.push_str("\n\n… Replay preview shortened.");
    }
    if !notes.is_empty() {
        body.push_str(&format!("\n\n{}", code(notes)));
    }
    (title, body)
}

pub fn card(name: &str, input: &Value, output: &Value) -> (String, String) {
    if let Some(tool) = crate::petal::tool_name(name)
        && let Some(card) = crate::petal::card(tool, input, output)
    {
        return card;
    }
    let text = output.as_str().unwrap_or_default();
    let parsed = if matches!(name, "ask_user_question" | "subagent") {
        serde_json::from_str::<Value>(text).ok()
    } else {
        None
    };
    let result = parsed.as_ref().unwrap_or(output);
    let mut title = name.replace('_', " ");
    let mut body = match name {
        "flag_important" => {
            let action = match (input["remove"].as_bool(), input["mode"].as_str()) {
                (Some(true), _) => "Unpin",
                (_, Some("included")) => "Include",
                (_, Some("referenced")) => "Reference",
                _ => "Pin",
            };
            title = format!("{action}: {}", input["path"].as_str().unwrap_or("file"));
            fields(input, &[])
        }
        "conversation_update" => {
            title = crate::activity::tool_title(name, input);
            String::new()
        }
        "subagent" => {
            let role = input["subagent_type"].as_str().unwrap_or("subagent");
            let assigned = result["handles"].as_array().map(|handles| {
                handles
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|handle| crate::activity::child_title(handle, None))
                    .collect::<Vec<_>>()
                    .join(", ")
            });
            title = match (assigned.filter(|s| !s.is_empty()), input["name"].as_str()) {
                (Some(names), _) => format!("Delegate to {names}"),
                (_, Some(name)) => format!("Delegate to {name} · {role}"),
                _ => format!("Delegate to {role}"),
            };
            if let Some(model) = input["model_override"].as_str() {
                title.push_str(&format!(" · {model}"));
            }
            let mut body = fields(input, &["prompt"]);
            if let Some(prompt) = input["prompt"].as_str() {
                body.push_str(&format!("\n\n**Prompt**\n\n{prompt}"));
            }
            body
        }
        "ask_user_question" => {
            title = input["questions"][0]["question"]
                .as_str()
                .unwrap_or("Ask a question")
                .to_owned();
            if let Some(rendered) = question_text(input, result) {
                if result["answers"].is_array() || result.is_null() {
                    return (first_line(&title, 140), rendered);
                }
                rendered
            } else {
                fields(input, &[])
            }
        }
        _ if input["job_id"].is_string() => {
            let job = input["job_id"].as_str().unwrap();
            title = format!("{title}: {job}");
            let summary = job_summary(job, text);
            if !summary.is_empty() {
                title.push_str(&format!(" · {summary}"));
            }
            fields(input, &["job_id"])
        }
        _ => {
            let hint = [
                "command",
                "path",
                "pattern",
                "query",
                "search",
                "model",
                "url",
                "operation",
                "description",
                "name",
            ]
            .iter()
            .find_map(|key| input[key].as_str());
            if let Some(hint) = hint {
                title.push_str(&format!(": {hint}"));
            }
            if let Some(command) = input["command"].as_str() {
                format!("{}\n\n{}", code(command), fields(input, &["command"]))
            } else if let Some(patch) = input["patch"].as_str() {
                code(patch)
            } else {
                fields(input, &[])
            }
        }
    };
    if !result.is_null() {
        let rendered =
            if (name.starts_with("shell_") || name.starts_with("file_read")) && !text.is_empty() {
                code(text)
            } else {
                readable(result)
            };
        if !rendered.is_empty() {
            if !body.trim().is_empty() {
                body.push_str("\n\n---\n\n");
            }
            body.push_str(&rendered);
        }
    }
    (first_line(&title, 160), body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn usage_matches_the_daemon_budget() {
        let mut state = json!({"context_usage":{"used_tokens":70,"fixed_overhead_tokens":10,
            "limit_tokens":120,"effective_limit_tokens":100,"usage_includes_fixed_overhead":false}});
        let estimate = usage(&state).unwrap();
        assert_eq!((estimate.used, estimate.size), (80, 100));
        state["context_usage"]["usage_includes_fixed_overhead"] = json!(true);
        assert_eq!(usage(&state).unwrap().used, 70);
        state["native_context"] = json!({"occupancy":{"type":"unmeasured"}});
        assert!(usage(&state).is_none());
        assert!(usage(&json!({})).is_none());
    }

    #[test]
    fn status_uses_stable_prefix() {
        let mut state = json!({"session_title":"Build editor bridge — history replay"});
        assert_eq!(
            session_title(&state).unwrap(),
            "Build editor bridge — history replay"
        );
        state["conversation_updates"] = json!([{"text":"Starting"},{"text":"Checking edits"}]);
        assert_eq!(
            session_title(&state).unwrap(),
            "Build editor bridge: Checking edits"
        );
    }

    #[test]
    fn job_and_delegate_summaries() {
        let job = json!({"job_id":"worker:alice"});
        assert_eq!(
            card(
                "job_status",
                &job,
                &json!("job_id: worker:alice\nstatus: running")
            )
            .0,
            "job status: worker:alice · running"
        );
        assert!(
            card(
                "job_result",
                &job,
                &json!("job worker:alice completed (exit_code: 0)\n\nDone")
            )
            .0
            .contains("completed")
        );
        let (_, body) = card(
            "subagent",
            &json!({"prompt":"Review tests","model_override":"fast","cwd":"src"}),
            &json!(r#"{"handles":["worker:alice"]}"#),
        );
        for field in [
            "Review tests",
            "Model override",
            "fast",
            "src",
            "worker:alice",
        ] {
            assert!(body.contains(field));
        }
    }

    #[test]
    fn shows_label_and_custom_answer_without_wire_fields() {
        let (_, body) = card(
            "ask_user_question",
            &json!({"questions":[{"id":"q","question":"Okay?","options":[{"id":"a","label":"Yes"}]}]}),
            &json!(
                r#"{"answers":[{"question_id":"q","selected_option_ids":["a"],"free_text":"also this"}]}"#
            ),
        );
        assert!(body.contains("✓ Yes") && body.contains("also this"));
        assert!(!body.contains("selected_option_ids"));
    }
}
