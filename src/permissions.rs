use agent_client_protocol::v1::schema as acp;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

fn targets(event: &Value) -> impl Iterator<Item = &'static str> + '_ {
    let rule = &event["permission_candidate_rule"];
    ["session", "project_local", "project", "user_local", "user"]
        .into_iter()
        .filter(move |target| {
            event["interrogative_type"] == "permission"
                && rule["candidate_rule_raw"].is_string()
                && rule["keep_targets"]
                    .as_array()
                    .is_some_and(|items| items.iter().any(|v| v == target))
        })
}

pub fn request(session: &str, event: &Value) -> Result<acp::RequestPermissionRequest> {
    let capability = event["interrogative_type"] == "capability";
    let mut details = event["question"]
        .as_str()
        .context("Missing permission description")?
        .to_owned();
    for field in [
        "permission_tool_call",
        "permission_candidate_rule",
        "permission_classifier_unsure_report",
        "extension_context",
    ] {
        if !event[field].is_null() {
            details.push_str(&format!(
                "\n{field}: {}",
                serde_json::to_string_pretty(&event[field])?
            ));
        }
    }
    let mut options = vec![
        json!({"optionId":"deny","name":"Deny","kind":"reject_once"}),
        if capability {
            json!({"optionId":"grant","name":"Grant requested capabilities (may persist)","kind":"allow_always"})
        } else {
            json!({"optionId":"grant","name":"Allow once","kind":"allow_once"})
        },
    ];
    for target in targets(event) {
        options.push(json!({"optionId":target,"name":format!("Allow and save rule: {target}"),"kind":"allow_always"}));
    }
    Ok(serde_json::from_value(json!({
        "sessionId":session,
        "toolCall":{
            "toolCallId":event["interrogative_id"],"title":details,"kind":"other",
            "content":[{"type":"content","content":{"type":"text","text":details}}]
        },
        "options":options
    }))?)
}

pub fn answer(event: &Value, response: acp::RequestPermissionResponse) -> Result<Value> {
    let choice = match response.outcome {
        acp::RequestPermissionOutcome::Cancelled => return Ok(json!({"kind":"cancel"})),
        acp::RequestPermissionOutcome::Selected(choice) => choice.option_id.0,
        _ => bail!("Unknown permission outcome"),
    };
    let kind = match event["interrogative_type"].as_str() {
        Some("permission") => "permission_answer",
        Some("capability") => "capability_answer",
        _ => bail!("Not a permission request"),
    };
    match choice.as_ref() {
        "deny" => Ok(json!({"kind":kind,"granted":false})),
        "grant" => Ok(json!({"kind":kind,"granted":true})),
        target if targets(event).any(|t| t == target) => {
            Ok(json!({"kind":kind,"granted":true,"persistence_target":target}))
        }
        _ => bail!("Permission option not offered"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_scope_must_have_been_offered() {
        let event = json!({"question":"Run?","interrogative_type":"permission","interrogative_id":"123",
            "permission_candidate_rule":{"candidate_rule_raw":"example","keep_targets":["session","project_local"]}});
        assert_eq!(request("test", &event).unwrap().options.len(), 4);
        let select = |id: &str| {
            serde_json::from_value(json!({"outcome":{"outcome":"selected","optionId":id}})).unwrap()
        };
        assert!(answer(&event, select("user")).is_err());
        assert_eq!(
            answer(&event, select("session")).unwrap()["persistence_target"],
            "session"
        );
        assert_eq!(answer(&event, select("deny")).unwrap()["granted"], false);
        let capability = json!({"interrogative_type":"capability"});
        assert!(answer(&capability, select("session")).is_err());
        assert_eq!(
            answer(&capability, select("grant")).unwrap()["kind"],
            "capability_answer"
        );
    }
}
