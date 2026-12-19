use serde::Serialize;
use serde_json::{Value, json};
use std::borrow::Cow;

pub const MAX_DETAIL: usize = 256 * 1024;
const SEARCH_LOCATION_LIMIT: usize = 10;

pub fn detail(value: &Value) -> Value {
    detail_owned(value.clone())
}

pub fn detail_owned(mut value: Value) -> Value {
    scrub(&mut value);
    let serialized;
    let text = if let Value::String(text) = &value {
        text.as_str()
    } else {
        serialized = value.to_string();
        &serialized
    };
    if text.len() > MAX_DETAIL {
        return Value::String(format!(
            "{}\n[truncated]",
            &text[..text.floor_char_boundary(MAX_DETAIL)]
        ));
    }
    value
}

pub fn redact(value: &Value) -> Value {
    let mut clean = value.clone();
    scrub(&mut clean);
    clean
}

pub fn redact_text(text: &str) -> Cow<'_, str> {
    if text.trim_start().starts_with(['{', '['])
        && let Ok(mut nested @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str(text)
        && scrub(&mut nested)
    {
        return Cow::Owned(nested.to_string());
    }
    Cow::Borrowed(text)
}

fn scrub(value: &mut Value) -> bool {
    fn matches_key(key: &str, pattern: &str) -> bool {
        key.len() == pattern.len()
            && key.bytes().zip(pattern.bytes()).all(|(actual, expected)| {
                let actual = if actual == b'-' { b'_' } else { actual };
                actual.to_ascii_lowercase() == expected
            })
    }

    match value {
        Value::Object(fields) => {
            let mut changed = false;
            for (key, item) in fields {
                if ["private", "authorization", "cookie", "env", "apikey"]
                    .iter()
                    .any(|pattern| matches_key(key, pattern))
                    || ["password", "token", "secret", "api_key", "private_key"]
                        .iter()
                        .any(|suffix| {
                            key.get(key.len().saturating_sub(suffix.len())..)
                                .is_some_and(|end| matches_key(end, suffix))
                        })
                {
                    if *item != "[redacted]" {
                        *item = json!("[redacted]");
                        changed = true;
                    }
                } else {
                    changed |= scrub(item);
                }
            }
            changed
        }
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= scrub(item);
            }
            changed
        }
        Value::String(text) => {
            if let Cow::Owned(clean) = redact_text(text) {
                *text = clean;
                true
            } else {
                false
            }
        }
        _ => false,
    }
}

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

#[derive(Debug, Serialize)]
pub struct SearchLocation<'a> {
    pub path: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct Search<'a> {
    pub count: usize,
    pub partial: bool,
    pub locations: Vec<SearchLocation<'a>>,
}

pub fn search<'a>(name: &str, text: &'a str) -> Option<Search<'a>> {
    if !matches!(name, "glob" | "grep") {
        return None;
    }
    let (results, notes) = search_output(text);
    let count = results.lines().count();
    let partial = !notes.is_empty();
    let locations = if partial || count > SEARCH_LOCATION_LIMIT {
        Vec::new()
    } else {
        results
            .lines()
            .filter_map(|row| {
                if name == "glob" {
                    return Some(SearchLocation {
                        path: row,
                        line: None,
                    });
                }
                let mut parts = row.splitn(4, ':');
                let path = parts.next()?;
                let line = parts.next()?.parse::<u32>().ok()?;
                let column = parts.next()?.parse::<u32>().ok()?;
                parts.next()?;
                if line == 0 || column == 0 {
                    return None;
                }
                Some(SearchLocation {
                    path,
                    line: Some(line),
                })
            })
            .collect()
    };
    Some(Search {
        count,
        partial,
        locations,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owned_detail_redacts_nested_json_and_preserves_unchanged_formatting() {
        let unchanged = r#"{ "public": [1, 2] }"#;
        let input = json!({
            "nested": format!(r#"{{ "inside": "{}" }}"#, unchanged.replace('"', "\\\"")),
            "safe": unchanged,
            "API-Key": "secret",
            "inner": r#"{ "data": [{"access_token":"secret"}] }"#,
            "encoded": r#"{ "payload": "{\"password\":\"secret\"}" }"#
        });
        let clean = detail_owned(input.clone());
        assert_eq!(clean, detail(&input));
        assert_eq!(clean["safe"], unchanged);
        assert_eq!(clean["nested"], input["nested"]);
        assert_eq!(clean["API-Key"], "[redacted]");
        assert_eq!(
            clean["inner"],
            r#"{"data":[{"access_token":"[redacted]"}]}"#
        );
        assert_eq!(
            clean["encoded"],
            r#"{"payload":"{\"password\":\"[redacted]\"}"}"#
        );
    }

    #[test]
    fn owned_detail_truncates_on_utf8_boundaries() {
        let result = detail_owned(json!("界".repeat(MAX_DETAIL)));
        let text = result.as_str().expect("truncated detail is text");
        assert!(text.ends_with("\n[truncated]"));
        assert!(text.len() <= MAX_DETAIL + "\n[truncated]".len());
    }
}
