use serde_json::Value;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Invalid request type")]
    InvalidRequestType,
    #[error("Not a permission request")]
    NotPermissionRequest,
    #[error("Missing permission description")]
    MissingDescription,
    #[error("Expected answer object")]
    ExpectedAnswerObject,
    #[error("Unexpected answer field")]
    UnexpectedField,
    #[error("Wrong answer kind")]
    WrongAnswerKind,
    #[error("Missing permission decision")]
    MissingDecision,
    #[error("Invalid persistence target")]
    InvalidPersistenceTarget,
    #[error("Persistence target not offered")]
    PersistenceTargetNotOffered,
}

pub fn targets(event: &Value) -> impl Iterator<Item = &'static str> + '_ {
    let rule = &event["permission_candidate_rule"];
    let valid = ["session", "project_local", "project", "user_local", "user"];
    let offered = rule["keep_targets"].as_array().filter(|items| {
        items
            .iter()
            .all(|item| item.as_str().is_some_and(|value| valid.contains(&value)))
            && items
                .iter()
                .enumerate()
                .all(|(i, item)| !items[..i].contains(item))
    });
    valid.into_iter().filter(move |target| {
        event["interrogative_type"] == "permission"
            && rule["candidate_rule_raw"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
            && offered.is_some_and(|items| items.iter().any(|v| v == target))
    })
}

pub fn validate_answer(event: &Value, body: &Value) -> Result<(), Error> {
    if event["type"] != "interrogative" {
        return Err(Error::InvalidRequestType);
    }
    let kind = match event["interrogative_type"].as_str() {
        Some("permission") => "permission_answer",
        Some("capability") => "capability_answer",
        _ => return Err(Error::NotPermissionRequest),
    };
    event["question"]
        .as_str()
        .ok_or(Error::MissingDescription)?;
    if body == &serde_json::json!({"kind":"cancel"}) {
        return Ok(());
    }
    let fields = body.as_object().ok_or(Error::ExpectedAnswerObject)?;
    if !fields
        .keys()
        .all(|k| matches!(k.as_str(), "kind" | "granted" | "persistence_target"))
    {
        return Err(Error::UnexpectedField);
    }
    if body["kind"] != kind {
        return Err(Error::WrongAnswerKind);
    }
    let granted = body["granted"].as_bool().ok_or(Error::MissingDecision)?;
    if let Some(target) = fields.get("persistence_target") {
        let target = target.as_str().ok_or(Error::InvalidPersistenceTarget)?;
        if !granted || !targets(event).any(|offered| offered == target) {
            return Err(Error::PersistenceTargetNotOffered);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_explicit_offered_permissions_can_be_persisted() {
        let mut event = json!({"type":"interrogative","interrogative_type":"permission","question":"Run?",
            "permission_candidate_rule":{"candidate_rule_raw":"shell(*)","keep_targets":["session"]}});
        assert!(
            validate_answer(
                &event,
                &json!({"kind":"permission_answer","granted":true,"persistence_target":"session"})
            )
            .is_ok()
        );
        assert!(
            validate_answer(
                &event,
                &json!({"kind":"permission_answer","granted":true,"persistence_target":"user"})
            )
            .is_err()
        );
        assert!(
            validate_answer(
                &event,
                &json!({"kind":"permission_answer","granted":false,"persistence_target":"session"})
            )
            .is_err()
        );
        event["permission_candidate_rule"]["keep_targets"] = json!(["session", false]);
        assert!(
            validate_answer(
                &event,
                &json!({"kind":"permission_answer","granted":true,"persistence_target":"session"})
            )
            .is_err()
        );
        assert!(validate_answer(&event, &json!({"kind":"permission_answer"})).is_err());
        event["interrogative_type"] = json!("capability");
        assert!(
            validate_answer(&event, &json!({"kind":"capability_answer","granted":false})).is_ok()
        );
        assert!(
            validate_answer(
                &event,
                &json!({"kind":"capability_answer","granted":true,"persistence_target":"session"})
            )
            .is_err()
        );
    }

    #[test]
    fn persistence_errors_distinguish_invalid_values_from_unoffered_targets() {
        let event = json!({"type":"interrogative","interrogative_type":"permission","question":"Run?",
            "permission_candidate_rule":{"candidate_rule_raw":"shell(*)","keep_targets":["session"]}});
        assert!(matches!(
            validate_answer(
                &event,
                &json!({"kind":"permission_answer","granted":true,"persistence_target":false})
            ),
            Err(Error::InvalidPersistenceTarget)
        ));
        assert!(matches!(
            validate_answer(
                &event,
                &json!({"kind":"permission_answer","granted":true,"persistence_target":"user"})
            ),
            Err(Error::PersistenceTargetNotOffered)
        ));
        assert!(matches!(
            validate_answer(
                &event,
                &json!({"kind":"permission_answer","granted":false,"persistence_target":"session"})
            ),
            Err(Error::PersistenceTargetNotOffered)
        ));
    }
}
