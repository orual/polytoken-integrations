//! Translation between Polytoken interrogatives and ACP form elicitations.
//!
//! Indexed field names keep arbitrary question and option IDs out of the form
//! namespace. A select and its optional custom text are independent fields;
//! at least one must be supplied for each question.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Unsupported or malformed interrogative")]
    UnsupportedInterrogative,
    #[error("Expected a string")]
    ExpectedString,
    #[error("Expected an array")]
    ExpectedArray,
    #[error("Expected an option ID")]
    ExpectedOptionId,
    #[error("Unknown option ID")]
    UnknownOptionId,
    #[error("Duplicate option ID")]
    DuplicateOptionId,
    #[error("Invalid elicitation action")]
    InvalidAction,
    #[error("Missing form content")]
    MissingContent,
    #[error("Missing confirmation")]
    MissingConfirmation,
    #[error("Provide either a choice or custom text")]
    ChoiceOrTextRequired,
    #[error("Missing answer for {question_id}")]
    MissingAnswer { question_id: String },
    #[error("Unexpected form field")]
    UnexpectedField,
    #[error("Invalid clarification answer")]
    InvalidClarificationAnswer,
    #[error("Missing answers")]
    MissingAnswers,
    #[error("Incorrect answer count")]
    IncorrectAnswerCount,
    #[error("Missing or duplicate question answer")]
    MissingOrDuplicateQuestionAnswer,
    #[error("Expected option IDs")]
    ExpectedOptionIds,
    #[error("Expected one option")]
    ExpectedOneOption,
    #[error("Invalid answer fields")]
    InvalidAnswerFields,
}

struct OptionItem {
    id: String,
    label: String,
}

struct Question {
    id: String,
    title: String,
    context: Option<String>,
    mode: Mode,
    free: bool,
    options: Vec<OptionItem>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Text,
    Single,
    Multiple,
}

enum Prompt {
    Batch(Vec<Question>),
    Confirmation(String),
    Clarification(String, Vec<OptionItem>),
}

fn options(value: Option<&Value>, id_key: &str) -> Option<Vec<OptionItem>> {
    let values = match value {
        None | Some(Value::Null) => return Some(vec![]),
        Some(v) => v.as_array()?,
    };
    let mut seen = HashSet::new();
    values
        .iter()
        .map(|v| {
            let id = v.get(id_key)?.as_str()?;
            if id.trim().is_empty() || !seen.insert(id) {
                return None;
            }
            // ACP enum entries carry only a title and a value.
            let mut label = v.get("label")?.as_str()?.to_owned();
            for field in ["description", "justification"] {
                if let Some(text) = v[field].as_str().filter(|s| !s.is_empty()) {
                    label.push_str(" — ");
                    label.push_str(text);
                }
            }
            Some(OptionItem {
                id: id.to_owned(),
                label,
            })
        })
        .collect()
}

fn parse(event: &Value) -> Option<Prompt> {
    match event.get("type")?.as_str()? {
        "ask_user_question" => {
            let questions = event.get("payload")?.get("questions")?.as_array()?;
            if questions.is_empty() {
                return None;
            }
            let mut ids = HashSet::new();
            let mut out = Vec::new();
            for q in questions {
                let id = q.get("id")?.as_str()?;
                if id.trim().is_empty() || !ids.insert(id) {
                    return None;
                }
                let opts = options(q.get("options"), "id")?;
                let free = match q.get("allow_free_text") {
                    None => true,
                    Some(v) => v.as_bool()?,
                };
                let mode = match q.get("mode")?.as_str()? {
                    "text" if free && opts.is_empty() => Mode::Text,
                    "single_select" if free || !opts.is_empty() => Mode::Single,
                    "multi_select" if free || !opts.is_empty() => Mode::Multiple,
                    _ => return None,
                };
                let context = match q.get("context") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(v.as_str()?.to_owned()),
                };
                out.push(Question {
                    id: id.to_owned(),
                    title: q.get("question")?.as_str()?.to_owned(),
                    context,
                    mode,
                    free,
                    options: opts,
                });
            }
            Some(Prompt::Batch(out))
        }
        "interrogative" => {
            let title = event.get("question")?.as_str()?.to_owned();
            match event.get("interrogative_type")?.as_str()? {
                "confirmation" => Some(Prompt::Confirmation(title)),
                "clarification" => Some(Prompt::Clarification(
                    title,
                    options(event.get("clarification_options"), "key")?,
                )),
                _ => None,
            }
        }
        _ => None,
    }
}

fn select_schema(title: &str, opts: &[OptionItem], multi: bool, context: Option<&str>) -> Value {
    let variants: Vec<_> = opts
        .iter()
        .map(|o| json!({"const": o.id, "title": o.label}))
        .collect();
    let mut v = if multi {
        json!({"type":"array", "title":title, "items":{"anyOf":variants}, "uniqueItems":true})
    } else {
        json!({"type":"string", "title":title, "oneOf":variants})
    };
    if let Some(c) = context {
        v["description"] = json!(c);
    }
    v
}

/// Build ACP `elicitation/create` params, or leave unsupported events to the TUI.
pub fn form(session: &str, event: &Value) -> Option<Value> {
    let prompt = parse(event)?;
    let mut fields = Map::new();
    let mut required = Vec::new();
    let message = match prompt {
        Prompt::Batch(qs) => {
            for (i, q) in qs.iter().enumerate() {
                let selected = format!("q{i}_selected");
                let text = format!("q{i}_text");
                let has_choices = !q.options.is_empty();
                if has_choices {
                    let instruction = if q.free {
                        "choose or write an answer"
                    } else {
                        "required"
                    };
                    fields.insert(
                        selected.clone(),
                        select_schema(
                            &format!("{} ({instruction})", q.title),
                            &q.options,
                            q.mode == Mode::Multiple,
                            q.context.as_deref(),
                        ),
                    );
                    if !q.free {
                        required.push(selected);
                    }
                }
                if q.free {
                    let mut field = json!({"type":"string", "title":"Custom answer (optional if you selected an option)"});
                    if !has_choices {
                        field["title"] = json!(format!("{} (required)", q.title));
                        field["minLength"] = json!(1);
                        if let Some(c) = &q.context {
                            field["description"] = json!(c);
                        }
                        required.push(text.clone());
                    }
                    fields.insert(text, field);
                }
            }
            "Answer each question. Where offered, you can add a custom answer to your selection."
                .to_owned()
        }
        Prompt::Confirmation(title) => {
            fields.insert(
                "confirmed".into(),
                json!({"type":"boolean", "title":format!("{title} (required)")}),
            );
            required.push("confirmed".into());
            "Please confirm".into()
        }
        Prompt::Clarification(title, opts) => {
            if !opts.is_empty() {
                fields.insert("choice".into(), select_schema(&title, &opts, false, None));
            }
            if opts.is_empty() {
                fields.insert(
                    "text".into(),
                    json!({"type":"string", "title":format!("{title} (required)"), "minLength":1}),
                );
                required.push("text".into());
            } else {
                fields.insert(
                    "text".into(),
                    json!({"type":"string", "title":"Custom answer (instead of a selection)"}),
                );
            }
            if opts.is_empty() {
                "Please clarify".into()
            } else {
                "Choose an option or write a custom answer, not both.".into()
            }
        }
    };
    Some(
        json!({"sessionId":session, "mode":"form", "message":message,
        "requestedSchema":{"type":"object", "properties":fields, "required":required}}),
    )
}

fn text<'a>(content: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, Error> {
    match content.get(key) {
        None => Ok(None),
        Some(v) => Ok(Some(v.as_str().ok_or(Error::ExpectedString)?)),
    }
}

fn selection<'a>(
    content: &'a Map<String, Value>,
    key: &str,
    opts: &[OptionItem],
    multi: bool,
) -> Result<Vec<&'a str>, Error> {
    let Some(value) = content.get(key) else {
        return Ok(vec![]);
    };
    let values = if multi {
        value
            .as_array()
            .ok_or(Error::ExpectedArray)?
            .iter()
            .map(|v| v.as_str().ok_or(Error::ExpectedOptionId))
            .collect::<Result<Vec<_>, _>>()?
    } else {
        vec![value.as_str().ok_or(Error::ExpectedOptionId)?]
    };
    let mut seen = HashSet::new();
    for id in &values {
        if !opts.iter().any(|o| o.id == *id) {
            return Err(Error::UnknownOptionId);
        }
        if !seen.insert(*id) {
            return Err(Error::DuplicateOptionId);
        }
    }
    Ok(values)
}

/// Validate an ACP elicitation result and return the Polytoken POST body.
pub fn answer(event: &Value, response: &Value) -> Result<Value, Error> {
    let prompt = parse(event).ok_or(Error::UnsupportedInterrogative)?;
    match response.get("action").and_then(Value::as_str) {
        Some("cancel" | "decline") => return Ok(json!({"kind":"cancel"})),
        Some("accept") => {}
        _ => return Err(Error::InvalidAction),
    }
    let content = response
        .get("content")
        .and_then(Value::as_object)
        .ok_or(Error::MissingContent)?;
    let mut allowed = HashSet::new();
    let result = match prompt {
        Prompt::Confirmation(_) => {
            allowed.insert("confirmed".to_owned());
            let confirmed = content
                .get("confirmed")
                .and_then(Value::as_bool)
                .ok_or(Error::MissingConfirmation)?;
            json!({"kind":"confirmation_answer", "confirmed":confirmed})
        }
        Prompt::Clarification(_, opts) => {
            if !opts.is_empty() {
                allowed.insert("choice".into());
            }
            allowed.insert("text".into());
            let choice = selection(content, "choice", &opts, false)?;
            let free = text(content, "text")?.filter(|s| !s.trim().is_empty());
            match (choice.first(), free) {
                (Some(choice), None) => json!({"kind":"clarification_choice", "choice":choice}),
                (None, Some(text)) => json!({"kind":"clarification_text", "text":text}),
                _ => return Err(Error::ChoiceOrTextRequired),
            }
        }
        Prompt::Batch(qs) => {
            let mut answers = Vec::new();
            for (i, q) in qs.iter().enumerate() {
                let sk = format!("q{i}_selected");
                let tk = format!("q{i}_text");
                if !q.options.is_empty() {
                    allowed.insert(sk.clone());
                }
                if q.free {
                    allowed.insert(tk.clone());
                }
                let selected = selection(content, &sk, &q.options, q.mode == Mode::Multiple)?;
                let free = text(content, &tk)?.filter(|s| !s.trim().is_empty());
                if selected.is_empty() && free.is_none() {
                    return Err(Error::MissingAnswer {
                        question_id: q.id.clone(),
                    });
                }
                let mut a = json!({"question_id":q.id});
                if !selected.is_empty() {
                    a["selected_option_ids"] = json!(selected);
                }
                if let Some(free) = free {
                    a["free_text"] = json!(free);
                }
                answers.push(a);
            }
            json!({"kind":"ask_user_question_answers", "answers":answers})
        }
    };
    if !content.keys().all(|k| allowed.contains(k)) {
        return Err(Error::UnexpectedField);
    }
    Ok(result)
}

pub fn validate_answer(event: &Value, body: &Value) -> Result<(), Error> {
    let prompt = parse(event).ok_or(Error::UnsupportedInterrogative)?;
    if body == &json!({"kind":"cancel"}) {
        return Ok(());
    }
    let mut content = Map::new();
    match prompt {
        Prompt::Confirmation(_) => {
            content.insert("confirmed".into(), body["confirmed"].clone());
        }
        Prompt::Clarification(_, _) => match body["kind"].as_str() {
            Some("clarification_choice") => {
                content.insert("choice".into(), body["choice"].clone());
            }
            Some("clarification_text") => {
                content.insert("text".into(), body["text"].clone());
            }
            _ => return Err(Error::InvalidClarificationAnswer),
        },
        Prompt::Batch(questions) => {
            let answers = body["answers"].as_array().ok_or(Error::MissingAnswers)?;
            if answers.len() != questions.len() {
                return Err(Error::IncorrectAnswerCount);
            }
            let mut by_id = HashMap::with_capacity(answers.len());
            for answer in answers {
                let id = answer["question_id"]
                    .as_str()
                    .ok_or(Error::MissingOrDuplicateQuestionAnswer)?;
                if by_id.insert(id, answer).is_some() {
                    return Err(Error::MissingOrDuplicateQuestionAnswer);
                }
            }
            for (i, question) in questions.iter().enumerate() {
                let item = by_id
                    .get(question.id.as_str())
                    .ok_or(Error::MissingOrDuplicateQuestionAnswer)?;
                if let Some(selected) = item.get("selected_option_ids") {
                    let selected = selected.as_array().ok_or(Error::ExpectedOptionIds)?;
                    let value = if question.mode == Mode::Multiple {
                        json!(selected)
                    } else {
                        if selected.len() != 1 {
                            return Err(Error::ExpectedOneOption);
                        }
                        selected[0].clone()
                    };
                    content.insert(format!("q{i}_selected"), value);
                }
                if let Some(text) = item.get("free_text") {
                    content.insert(format!("q{i}_text"), text.clone());
                }
            }
        }
    }
    let validated = answer(event, &json!({"action":"accept","content":content}))?;
    if validated != *body {
        // Answer order does not carry meaning, but no fields may be discarded.
        let mut expected = validated;
        let mut actual = body.clone();
        if let (Some(a), Some(b)) = (
            expected["answers"].as_array_mut(),
            actual["answers"].as_array_mut(),
        ) {
            a.sort_by(|x, y| x["question_id"].as_str().cmp(&y["question_id"].as_str()));
            b.sort_by(|x, y| x["question_id"].as_str().cmp(&y["question_id"].as_str()));
        }
        if expected != actual {
            return Err(Error::InvalidAnswerFields);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn batch() -> Value {
        json!({"type":"ask_user_question", "payload":{"questions":[
            {"id":"t", "question":"Notes?", "mode":"text"},
            {"id":"s", "question":"One?", "context":"Only once", "mode":"single_select", "options":[{"id":"a","label":"A","description":"First"}]},
            {"id":"m", "question":"Many?", "mode":"multi_select", "allow_free_text":false, "options":[{"id":"b","label":"B"},{"id":"c","label":"C"}]}
        ]}})
    }

    #[test]
    fn batch_roundtrip_and_schema() {
        let e = batch();
        let f = form("session", &e).unwrap();
        assert_eq!(f["sessionId"], "session");
        let fields = &f["requestedSchema"]["properties"];
        assert_eq!(fields["q0_text"]["title"], "Notes? (required)");
        assert_eq!(fields["q0_text"]["minLength"], 1);
        assert_eq!(fields["q1_selected"]["description"], "Only once");
        assert!(fields["q1_text"]["description"].is_null());
        assert_eq!(
            f["requestedSchema"]["required"],
            json!(["q0_text", "q2_selected"])
        );
        assert_eq!(
            f["requestedSchema"]["properties"]["q1_selected"]["oneOf"][0]["const"],
            "a"
        );
        assert_eq!(
            f["requestedSchema"]["properties"]["q2_selected"]["items"]["anyOf"][0]["const"],
            "b"
        );
        let r = json!({"action":"accept","content":{"q0_text":"hello","q1_selected":"a","q1_text":"extra","q2_selected":["b","c"]}});
        assert_eq!(
            answer(&e, &r).unwrap(),
            json!({"kind":"ask_user_question_answers","answers":[
                {"question_id":"t","free_text":"hello"},
                {"question_id":"s","selected_option_ids":["a"],"free_text":"extra"},
                {"question_id":"m","selected_option_ids":["b","c"]}
            ]})
        );
    }

    #[test]
    fn rejects_invalid_replies() {
        let e = batch();
        for content in [
            json!({"q0_text":"ok","q1_selected":"bad","q2_selected":["b"]}),
            json!({"q0_text":"ok","q1_text":"x","q2_selected":["b","b"]}),
            json!({"q0_text":"ok","q1_text":"x","q2_selected":[]}),
            json!({"q0_text":"ok","q1_text":"x","q2_selected":["b"],"q2_text":"no"}),
            json!({"q0_text":" ","q1_text":"x","q2_selected":["b"]}),
        ] {
            assert!(answer(&e, &json!({"action":"accept","content":content})).is_err());
        }
        assert_eq!(
            answer(&e, &json!({"action":"decline"})).unwrap(),
            json!({"kind":"cancel"})
        );
        assert!(answer(&e, &json!({"action":"unknown"})).is_err());
    }

    #[test]
    fn validation_errors_distinguish_invalid_selections_and_missing_answers() {
        let event = batch();
        let response = |selected: Value| json!({"action":"accept","content":{"q0_text":"ok","q1_text":"x","q2_selected":selected}});
        assert!(matches!(
            answer(&event, &response(json!(["unknown"]))),
            Err(Error::UnknownOptionId)
        ));
        assert!(matches!(
            answer(&event, &response(json!(["b", "b"]))),
            Err(Error::DuplicateOptionId)
        ));
        assert!(matches!(
            answer(&event, &response(json!([]))),
            Err(Error::MissingAnswer { question_id }) if question_id == "m"
        ));
    }

    #[test]
    fn daemon_answers_are_validated_against_each_question() {
        let event = batch();
        let body = json!({"kind":"ask_user_question_answers","answers":[
            {"question_id":"m","selected_option_ids":["b","c"]},
            {"question_id":"t","free_text":"notes"},
            {"question_id":"s","selected_option_ids":["a"]}
        ]});
        assert!(validate_answer(&event, &body).is_ok());
        let mut bad = body.clone();
        bad["answers"][0]["selected_option_ids"] = json!(["b", "b"]);
        assert!(validate_answer(&event, &bad).is_err());
        bad = body.clone();
        bad["answers"][1]["question_id"] = json!("m");
        assert!(validate_answer(&event, &bad).is_err());
        bad = body.clone();
        bad["answers"][2]["extra"] = json!(true);
        assert!(validate_answer(&event, &bad).is_err());
        assert!(
            validate_answer(
                &json!({"type":"ask_user_question"}),
                &json!({"kind":"cancel"})
            )
            .is_err()
        );
    }

    #[test]
    fn basic_interrogatives() {
        let mut e = json!({"type":"interrogative","interrogative_type":"confirmation","question":"Continue?"});
        assert_eq!(
            answer(
                &e,
                &json!({"action":"accept","content":{"confirmed":false}})
            )
            .unwrap(),
            json!({"kind":"confirmation_answer","confirmed":false})
        );
        e["interrogative_type"] = json!("clarification");
        e["clarification_options"] = json!([{"key":"id","label":"Label"}]);
        assert_eq!(
            answer(&e, &json!({"action":"accept","content":{"choice":"id"}})).unwrap(),
            json!({"kind":"clarification_choice","choice":"id"})
        );
        assert_eq!(
            answer(&e, &json!({"action":"accept","content":{"text":"other"}})).unwrap(),
            json!({"kind":"clarification_text","text":"other"})
        );
        assert!(
            answer(
                &e,
                &json!({"action":"accept","content":{"choice":"id","text":"other"}})
            )
            .is_err()
        );
        e["interrogative_type"] = json!("permission");
        assert!(form("s", &e).is_none());
        assert!(answer(&e, &json!({"action":"cancel"})).is_err());
    }
}
