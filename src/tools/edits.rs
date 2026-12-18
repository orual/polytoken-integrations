//! Translate daemon edit previews without reconstructing file contents from snippets.

use std::path::Path;

use serde_json::{Value, json};

/// Return ACP tool-call content for a successful supported edit, if it has a preview.
pub fn content(name: &str, input: &Value, result: &Value) -> Vec<Value> {
    if !matches!(name, "file_write" | "file_edit_search_replace") || result["is_error"] == true {
        return vec![];
    }

    let preview = result
        .pointer("/content_full/diff_preview")
        .or_else(|| result.pointer("/live_display/diff_preview"));
    let Some(preview) = preview.filter(|p| p.is_object()) else {
        return vec![];
    };
    let Some(text) = preview_text(name, preview) else {
        return vec![];
    };

    // The daemon's old_path is an existence hint, not a filesystem authority;
    // the target itself must come from the successful write's authority.
    if name == "file_write"
        && preview["old_path"].is_null()
        && let (Some(path), Some(new_text)) =
            (result["write_target"].as_str(), input["content"].as_str())
        && Path::new(path).is_absolute()
    {
        return vec![json!({"type": "diff", "path": path, "newText": new_text})];
    }

    vec![json!({"type": "content", "content": {"type": "text", "text": text}})]
}

fn preview_text(name: &str, preview: &Value) -> Option<String> {
    let new_path = preview["new_path"].as_str()?;
    let old_path = match preview.get("old_path") {
        None | Some(Value::Null) => "/dev/null",
        Some(value) => value.as_str()?,
    };
    let lines = preview["lines"].as_array()?;
    let omitted = preview["omitted_line_count"].as_u64()?;

    let mut text =
        String::from("Diff preview (lines may be clipped; final newlines are not represented):\n");
    if name == "file_write" && old_path != "/dev/null" {
        text.push_str("Previous contents are not shown for this overwrite.\n");
    }
    text.push_str(&format!("--- {old_path}\n+++ {new_path}\n"));
    for line in lines {
        let object = line.as_object()?;
        if object.len() != 1 {
            return None;
        }
        let (kind, value) = object.iter().next()?;
        match kind.as_str() {
            "added" | "removed" | "context" => {
                let prefix = match kind.as_str() {
                    "added" => '+',
                    "removed" => '-',
                    _ => ' ',
                };
                text.push(prefix);
                text.push_str(value.as_str()?);
                text.push('\n');
            }
            "hunk" => {
                let old_start = value["old_start"].as_u64()?;
                let old_len = value["old_len"].as_u64()?;
                let new_start = value["new_start"].as_u64()?;
                let new_len = value["new_len"].as_u64()?;
                text.push_str(&format!(
                    "@@ -{old_start},{old_len} +{new_start},{new_len} @@\n"
                ));
            }
            _ => return None,
        }
    }
    text.push_str(&format!("Preview omitted {omitted} lines.\n"));
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::ToolCallContent;

    fn check_wire(entries: &[Value]) {
        for entry in entries {
            let parsed: ToolCallContent = serde_json::from_value(entry.clone()).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), *entry);
        }
    }

    fn preview() -> Value {
        json!({
            "summary": "edited",
            "old_path": "a.txt",
            "new_path": "a.txt",
            "lines": [
                {"hunk": {"old_start": 2, "old_len": 2, "new_start": 2, "new_len": 2}},
                {"context": "context"},
                {"removed": "before"},
                {"added": "after"}
            ],
            "omitted_line_count": 3
        })
    }

    #[test]
    fn new_file_uses_full_input_and_authoritative_target() {
        let input = json!({"path":"relative", "content":"whole\nfile\n"});
        let result = json!({
            "write_target":"/project/real",
            "content_full":{"diff_preview":{"new_path":"relative", "lines":[{"added":"whole"}], "omitted_line_count":1}}
        });
        let entries = content("file_write", &input, &result);
        assert_eq!(
            entries,
            vec![json!({
                "type":"diff", "path":"/project/real", "newText":"whole\nfile\n"
            })]
        );
        check_wire(&entries);
        let history =
            json!({"write_target":"/project/real", "live_display":result["content_full"]});
        assert_eq!(content("file_write", &input, &history), entries);
    }

    #[test]
    fn edit_and_overwrite_are_previews_not_full_file_diffs() {
        let result = json!({"content_full":{"diff_preview":preview()}, "write_target":"/a.txt"});
        let entries = content(
            "file_edit_search_replace",
            &json!({"old_string":"before","new_string":"after"}),
            &result,
        );
        let text = entries[0]["content"]["text"].as_str().unwrap();
        assert!(
            text.contains("--- a.txt\n+++ a.txt\n@@ -2,2 +2,2 @@\n context\n-before\n+after\n")
        );
        assert!(text.contains("omitted 3 lines"));
        check_wire(&entries);
        let history = json!({"live_display":{"diff_preview":preview()}});
        assert_eq!(
            content("file_edit_search_replace", &json!({}), &history),
            entries
        );
        let overwrite = content("file_write", &json!({"content":"replacement"}), &result);
        assert!(
            overwrite[0]["content"]["text"]
                .as_str()
                .unwrap()
                .contains("Previous contents are not shown")
        );
        check_wire(&overwrite);
    }

    #[test]
    fn incomplete_new_file_evidence_falls_back_to_preview() {
        let p = json!({"new_path":"a", "lines":[{"added":"line"}], "omitted_line_count":0});
        for target in [Value::Null, json!("relative")] {
            let result = json!({"content_full":{"diff_preview":p}, "write_target":target});
            let entries = content("file_write", &json!({"content":"line"}), &result);
            assert_eq!(entries[0]["type"], "content");
            check_wire(&entries);
        }
        let result = json!({"content_full":{"diff_preview":p}, "write_target":"/a"});
        assert_eq!(
            content("file_write", &json!({}), &result)[0]["type"],
            "content"
        );
    }

    #[test]
    fn ignore_failure_unsupported_missing_and_malformed_previews() {
        let p = preview();
        assert!(
            content(
                "file_write",
                &json!({}),
                &json!({"is_error":true,"content_full":{"diff_preview":p}})
            )
            .is_empty()
        );
        assert!(
            content(
                "shell_exec",
                &json!({}),
                &json!({"content_full":{"diff_preview":p}})
            )
            .is_empty()
        );
        assert!(content("file_write", &json!({}), &json!({"write_target":"/a"})).is_empty());
        let malformed = json!({"live_display":{"diff_preview":{"new_path":"x","lines":[{"unknown":"x"}],"omitted_line_count":0}}});
        assert!(content("file_edit_search_replace", &json!({}), &malformed).is_empty());
    }
}
