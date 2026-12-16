use serde::Serialize;
use serde_json::{Value, json};

const MAX_DETAIL: usize = 256 * 1024;
const SEARCH_LOCATION_LIMIT: usize = 10;

pub fn detail(value: &Value) -> Value {
    let clean = redact(value);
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

pub fn redact(value: &Value) -> Value {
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
            Value::String(text) => {
                if let Ok(nested @ (Value::Object(_) | Value::Array(_))) =
                    serde_json::from_str::<Value>(text)
                {
                    let mut clean = nested.clone();
                    scrub(&mut clean);
                    if clean != nested {
                        *text = clean.to_string();
                    }
                }
            }
            _ => {}
        }
    }
    let mut clean = value.clone();
    scrub(&mut clean);
    clean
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
