use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;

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

pub fn validate_answer(event: &Value, body: &Value) -> Result<()> {
    ensure!(event["type"] == "interrogative", "Invalid request type");
    let kind = match event["interrogative_type"].as_str() {
        Some("permission") => "permission_answer",
        Some("capability") => "capability_answer",
        _ => bail!("Not a permission request"),
    };
    event["question"]
        .as_str()
        .context("Missing permission description")?;
    if body == &serde_json::json!({"kind":"cancel"}) {
        return Ok(());
    }
    let fields = body.as_object().context("Expected answer object")?;
    ensure!(
        fields
            .keys()
            .all(|k| matches!(k.as_str(), "kind" | "granted" | "persistence_target")),
        "Unexpected answer field"
    );
    ensure!(body["kind"] == kind, "Wrong answer kind");
    let granted = body["granted"]
        .as_bool()
        .context("Missing permission decision")?;
    if let Some(target) = fields.get("persistence_target") {
        let target = target.as_str().context("Invalid persistence target")?;
        ensure!(
            granted && targets(event).any(|offered| offered == target),
            "Persistence target not offered"
        );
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
}
