//! ACP form translation for goal proposals and plan handoffs.

use serde_json::{Value, json};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Unsupported or malformed decision")]
    UnsupportedDecision,
    #[error("Invalid elicitation action")]
    InvalidAction,
    #[error("Missing form content")]
    MissingContent,
    #[error("Missing decision")]
    MissingDecision,
    #[error("Unexpected form field")]
    UnexpectedField,
    #[error("Invalid goal decision")]
    InvalidGoalDecision,
    #[error("Feedback must be a string")]
    InvalidFeedback,
    #[error("Refusal requires feedback")]
    RefusalRequiresFeedback,
    #[error("Feedback is only valid for refusal")]
    FeedbackOnlyForRefusal,
    #[error("Invalid plan decision")]
    InvalidPlanDecision,
    #[error("Invalid answer fields")]
    InvalidAnswerFields,
}

enum Decision<'a> {
    Goal {
        question: &'a str,
        title: &'a str,
        summary: &'a str,
        path: Option<&'a str>,
        labels: &'a Value,
    },
    Plan {
        question: &'a str,
        title: &'a str,
        path: &'a str,
        display_path: &'a str,
        text: &'a str,
        facet: &'a str,
        labels: &'a Value,
    },
}

fn string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str()
}

fn parse(event: &Value) -> Option<Decision<'_>> {
    if string(event, "type")? != "interrogative" {
        return None;
    }
    let question = string(event, "question")?;
    match string(event, "interrogative_type")? {
        "goal_proposal" => {
            let goal = event.get("goal_proposal")?;
            let labels = goal.get("action_labels")?;
            string(labels, "accept")?;
            string(labels, "reject")?;
            let path = match goal.get("proposed_file_path") {
                None | Some(Value::Null) => None,
                Some(value) => Some(value.as_str()?),
            };
            Some(Decision::Goal {
                question,
                title: string(goal, "title")?,
                summary: string(goal, "proposed_summary")?,
                path,
                labels,
            })
        }
        "plan_handoff" => {
            let plan = event.get("plan_handoff")?;
            let labels = plan.get("action_labels")?;
            for key in [
                "implement_new_context",
                "implement_current_context",
                "cancel",
            ] {
                string(labels, key)?;
            }
            if let Some(value) = labels.get("refuse") {
                value.as_str()?;
            }
            Some(Decision::Plan {
                question,
                title: string(plan, "title")?,
                path: string(plan, "plan_path")?,
                display_path: string(plan, "display_path")?,
                text: string(plan, "plan_text")?,
                facet: string(plan, "target_facet")?,
                labels,
            })
        }
        _ => None,
    }
}

/// Build ACP `elicitation/create` params for a supported decision.
pub fn form(session: &str, event: &Value) -> Option<Value> {
    let (message, choices, feedback) = match parse(event)? {
        Decision::Goal {
            question,
            title,
            summary,
            path,
            labels,
        } => {
            let mut message = format!("{title}\n\n{question}\n\nProposed summary:\n{summary}");
            if let Some(path) = path {
                message.push_str(&format!("\n\nProposed file path: {path}"));
            }
            (
                message,
                vec![
                    json!({"const":"accept", "title":string(labels, "accept")?}),
                    json!({"const":"reject", "title":string(labels, "reject")?}),
                ],
                false,
            )
        }
        Decision::Plan {
            question,
            title,
            path,
            display_path,
            text,
            facet,
            labels,
        } => {
            // The daemon's default labels include keyboard instructions for its TUI.
            let refuse = string(labels, "refuse")
                .filter(|s| !s.trim().is_empty() && !s.contains("Shift+Enter"))
                .unwrap_or("Request changes with feedback");
            let cancel = string(labels, "cancel")?;
            let cancel = if cancel.contains("Tab to add feedback") {
                "Cancel handoff"
            } else {
                cancel
            };
            let question = if title == question {
                String::new()
            } else {
                format!("{question}\n\n")
            };
            (
                format!(
                    "{title}\n\n{question}Target facet: {facet}\nPlan: {display_path}\nPlan path: {path}\n\n{text}"
                ),
                vec![
                    json!({"const":"implement_new_context", "title":string(labels, "implement_new_context")?}),
                    json!({"const":"implement_current_context", "title":string(labels, "implement_current_context")?}),
                    json!({"const":"refuse", "title":refuse}),
                    json!({"const":"cancel", "title":cancel}),
                ],
                true,
            )
        }
    };
    let mut properties = json!({
        "decision": {"type":"string", "title":"Decision (required)", "oneOf":choices}
    });
    if feedback {
        properties["feedback"] = json!({
            "type":"string",
            "title":"Feedback (required only when requesting changes)",
            "description":"Leave empty for the other decisions."
        });
    }
    Some(json!({
        "sessionId":session, "mode":"form", "message":message,
        "requestedSchema":{"type":"object", "properties":properties, "required":["decision"]}
    }))
}

/// Validate the elicitation result and produce the Polytoken response body.
pub fn answer(event: &Value, response: &Value) -> Result<Value, Error> {
    let prompt = parse(event).ok_or(Error::UnsupportedDecision)?;
    match response.get("action").and_then(Value::as_str) {
        Some("cancel" | "decline") => return Ok(json!({"kind":"cancel"})),
        Some("accept") => {}
        _ => return Err(Error::InvalidAction),
    }
    let content = response
        .get("content")
        .and_then(Value::as_object)
        .ok_or(Error::MissingContent)?;
    let choice = content
        .get("decision")
        .and_then(Value::as_str)
        .ok_or(Error::MissingDecision)?;
    match prompt {
        Decision::Goal { .. } => {
            if !content.keys().all(|k| k == "decision") {
                return Err(Error::UnexpectedField);
            }
            let accepted = match choice {
                "accept" => true,
                "reject" => false,
                _ => return Err(Error::InvalidGoalDecision),
            };
            Ok(json!({"kind":"goal_proposal_answer", "accepted":accepted}))
        }
        Decision::Plan { .. } => {
            if !content.keys().all(|k| k == "decision" || k == "feedback") {
                return Err(Error::UnexpectedField);
            }
            let feedback = match content.get("feedback") {
                Some(value) => Some(value.as_str().ok_or(Error::InvalidFeedback)?),
                None => None,
            };
            let decision = match choice {
                "refuse" => {
                    let feedback = feedback
                        .filter(|s| !s.trim().is_empty())
                        .ok_or(Error::RefusalRequiresFeedback)?;
                    json!({"refuse":{"feedback":feedback}})
                }
                "implement_new_context" | "implement_current_context" | "cancel" => {
                    if !feedback.is_none_or(|s| s.trim().is_empty()) {
                        return Err(Error::FeedbackOnlyForRefusal);
                    }
                    json!(choice)
                }
                _ => return Err(Error::InvalidPlanDecision),
            };
            Ok(json!({"kind":"plan_handoff_answer", "decision":decision}))
        }
    }
}

pub fn validate_answer(event: &Value, body: &Value) -> Result<(), Error> {
    let prompt = parse(event).ok_or(Error::UnsupportedDecision)?;
    if body == &json!({"kind":"cancel"}) {
        return Ok(());
    }
    let content = match prompt {
        Decision::Goal { .. } => {
            let accepted = body["accepted"].as_bool().ok_or(Error::MissingDecision)?;
            json!({"decision": if accepted {"accept"} else {"reject"}})
        }
        Decision::Plan { .. } => match &body["decision"] {
            Value::String(decision) => json!({"decision":decision}),
            Value::Object(_) => {
                json!({"decision":"refuse","feedback":body["decision"]["refuse"]["feedback"]})
            }
            _ => return Err(Error::MissingDecision),
        },
    };
    if answer(event, &json!({"action":"accept","content":content}))? != *body {
        return Err(Error::InvalidAnswerFields);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn goal() -> Value {
        json!({"type":"interrogative", "interrogative_type":"goal_proposal",
            "question":"Adopt this?", "goal_proposal":{"title":"Goal review",
            "proposed_summary":"Summary", "proposed_file_path":"/goal.md",
            "action_labels":{"accept":"Adopt", "reject":"Reject"}}})
    }

    fn plan() -> Value {
        json!({"type":"interrogative", "interrogative_type":"plan_handoff",
            "question":"Proceed?", "plan_handoff":{"title":"Review plan",
            "plan_path":"/full/plan.md", "display_path":"plan.md",
            "plan_text":"First\nSecond", "target_facet":"builder",
            "action_labels":{"implement_new_context":"Start fresh",
            "implement_current_context":"Continue here", "cancel":"Stop", "refuse":"Revise"}}})
    }

    fn accept(choice: &str) -> Value {
        json!({"action":"accept","content":{"decision":choice}})
    }

    #[test]
    fn goal_review_and_decisions() {
        let event = goal();
        let form = form("session", &event).unwrap();
        assert_eq!(form["sessionId"], "session");
        assert_eq!(form["mode"], "form");
        let message = form["message"].as_str().unwrap();
        for text in ["Goal review", "Adopt this?", "Summary", "/goal.md"] {
            assert!(message.contains(text));
        }
        assert_eq!(
            form["requestedSchema"]["properties"]["decision"]["oneOf"][0]["title"],
            "Adopt"
        );
        assert_eq!(
            answer(&event, &accept("accept")).unwrap(),
            json!({"kind":"goal_proposal_answer","accepted":true})
        );
        assert_eq!(
            answer(&event, &accept("reject")).unwrap(),
            json!({"kind":"goal_proposal_answer","accepted":false})
        );
    }

    #[test]
    fn plan_review_and_every_decision() {
        let event = plan();
        let form = form("session", &event).unwrap();
        let message = form["message"].as_str().unwrap();
        for text in [
            "Review plan",
            "Proceed?",
            "/full/plan.md",
            "plan.md",
            "First\nSecond",
            "builder",
        ] {
            assert!(message.contains(text));
        }
        let options = form["requestedSchema"]["properties"]["decision"]["oneOf"]
            .as_array()
            .unwrap();
        assert_eq!(
            options
                .iter()
                .map(|o| o["title"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["Start fresh", "Continue here", "Revise", "Stop"]
        );
        for choice in [
            "implement_new_context",
            "implement_current_context",
            "cancel",
        ] {
            assert_eq!(
                answer(&event, &accept(choice)).unwrap(),
                json!({"kind":"plan_handoff_answer","decision":choice})
            );
        }
        assert_eq!(
            answer(
                &event,
                &json!({"action":"accept","content":{"decision":"refuse","feedback":"Needs work"}})
            )
            .unwrap(),
            json!({"kind":"plan_handoff_answer","decision":{"refuse":{"feedback":"Needs work"}}})
        );
    }

    #[test]
    fn never_implicitly_approve_and_reject_bad_content() {
        for event in [goal(), plan()] {
            for action in ["cancel", "decline"] {
                assert_eq!(
                    answer(&event, &json!({"action":action})).unwrap(),
                    json!({"kind":"cancel"})
                );
            }
            for response in [
                json!({"action":"accept"}),
                json!({"action":"accept","content":{}}),
                json!({"action":"accept","content":{"decision":"unknown"}}),
                json!({"action":"unknown"}),
            ] {
                assert!(answer(&event, &response).is_err());
            }
        }
        for response in [
            accept("refuse"),
            json!({"action":"accept","content":{"decision":"refuse","feedback":"  "}}),
            json!({"action":"accept","content":{"decision":"refuse","feedback":false}}),
            json!({"action":"accept","content":{"decision":"implement_current_context","feedback":"do not"}}),
            json!({"action":"accept","content":{"decision":"cancel","extra":true}}),
        ] {
            assert!(answer(&plan(), &response).is_err());
        }
    }

    #[test]
    fn feedback_errors_distinguish_missing_invalid_and_disallowed_feedback() {
        let event = plan();
        assert!(matches!(
            answer(&event, &accept("refuse")),
            Err(Error::RefusalRequiresFeedback)
        ));
        assert!(matches!(
            answer(
                &event,
                &json!({"action":"accept","content":{"decision":"refuse","feedback":false}})
            ),
            Err(Error::InvalidFeedback)
        ));
        assert!(matches!(
            answer(
                &event,
                &json!({"action":"accept","content":{"decision":"cancel","feedback":"no"}})
            ),
            Err(Error::FeedbackOnlyForRefusal)
        ));
    }

    #[test]
    fn daemon_decisions_require_explicit_matching_answers() {
        assert!(
            validate_answer(
                &goal(),
                &json!({"kind":"goal_proposal_answer","accepted":false})
            )
            .is_ok()
        );
        assert!(validate_answer(&goal(), &json!({"kind":"goal_proposal_answer"})).is_err());
        assert!(
            validate_answer(
                &plan(),
                &json!({"kind":"plan_handoff_answer","decision":{"refuse":{"feedback":"revise"}}})
            )
            .is_ok()
        );
        assert!(
            validate_answer(
                &plan(),
                &json!({"kind":"plan_handoff_answer","decision":{"refuse":{"feedback":" "}}})
            )
            .is_err()
        );
        assert!(validate_answer(&plan(), &json!({"kind":"plan_handoff_answer","decision":"implement_current_context","extra":true})).is_err());
    }

    #[test]
    fn unsupported_and_legacy_label() {
        let mut event = plan();
        event["plan_handoff"]["action_labels"]
            .as_object_mut()
            .unwrap()
            .remove("refuse");
        assert_eq!(
            form("s", &event).unwrap()["requestedSchema"]["properties"]["decision"]["oneOf"][2]["title"],
            "Request changes with feedback"
        );
        event["interrogative_type"] = json!("permission");
        assert!(form("s", &event).is_none());
        assert!(answer(&event, &json!({"action":"cancel"})).is_err());
    }
}
