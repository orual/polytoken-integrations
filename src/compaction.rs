//! Translate Polytoken compaction lifecycle events and history markers to ACP.
//!
//! The caller is responsible for capability negotiation and session routing.

use agent_client_protocol::v1::schema::{
    CompactionStatus, CompactionUpdate, ContentBlock, SessionUpdate,
};
use serde_json::{Map, Value};

/// Convert an event or history item with a compaction ID into an ACP upsert.
pub fn update(event: &Value) -> Option<SessionUpdate> {
    let kind = event.get("type")?.as_str()?;
    let status = match kind {
        "compaction_started" | "compaction_retry" => CompactionStatus::InProgress,
        "compaction_complete"
        | "subagent_compaction_notice"
        | "compaction_fencepost"
        | "native_compaction_boundary_v1" => CompactionStatus::Completed,
        "compaction_failed" => CompactionStatus::Failed,
        "compaction_cancelled" => CompactionStatus::Cancelled,
        _ => return None,
    };
    // Parent history flattens native boundaries; raw child history nests them.
    let data = if kind == "native_compaction_boundary_v1" {
        event
            .get("boundary")
            .filter(|v| v.is_object())
            .unwrap_or(event)
    } else {
        event
    };
    let id = data
        .get("compaction_id")?
        .as_str()
        .filter(|s| !s.trim().is_empty())?;
    let mut result = CompactionUpdate::new(id.to_owned(), status);

    if matches!(kind, "compaction_fencepost" | "subagent_compaction_notice")
        && let Some(summary) = data
            .get("summary")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    {
        result = result.summary(vec![ContentBlock::from(summary)]);
    }
    // Provider/internal error details can contain arbitrary prompt material.
    // Only display the typed failure classification, not its free-form detail.
    if kind == "compaction_failed" {
        let error = match event.pointer("/reason/type").and_then(Value::as_str) {
            Some("no_model_fits") => "No model fits the context",
            Some("provider_error") => "Provider error",
            Some("rate_limited") => "Rate limited",
            Some("empty_summary") => "Empty summary",
            Some("summary_too_short") => "Summary too short",
            Some("internal_error") => "Internal error",
            _ => "Compaction failed",
        };
        result = result.error(error.to_owned());
    }

    // Explicitly allowlist metadata rather than copying prompts, projections,
    // provider carriers, free-form errors, or future private fields.
    let mut meta = Map::new();
    for key in [
        "subagent_handle",
        "emitted_at",
        "method",
        "fallback",
        "fallback_exhausted",
        "summary_length",
        "preserved_files_count",
        "todos_count",
        "attempt",
        "max_attempts",
        "provider_fired",
        "estimate_fired",
        "protocol",
        "protocol_version",
    ] {
        if let Some(value) = data
            .get(key)
            .filter(|v| !v.is_null() && (v.is_string() || v.is_number() || v.is_boolean()))
        {
            meta.insert(key.to_owned(), value.clone());
        }
    }
    if matches!(kind, "compaction_started" | "compaction_cancelled") {
        if let Some(reason) = event.get("reason").and_then(Value::as_str) {
            meta.insert("reason".into(), Value::String(reason.to_owned()));
        }
    } else if matches!(kind, "compaction_retry" | "compaction_failed")
        && let Some(reason) = event.pointer("/reason/type").and_then(Value::as_str)
    {
        meta.insert("reason".into(), Value::String(reason.to_owned()));
    }
    let usage = data.get(if kind == "native_compaction_boundary_v1" {
        "usage"
    } else {
        "compaction_usage"
    });
    if let Some(usage) = usage {
        let mut safe_usage = Map::new();
        for key in ["input_tokens", "output_tokens", "cache_read_input_tokens"] {
            if let Some(value) = usage.get(key).filter(|v| v.as_u64().is_some()) {
                safe_usage.insert(key.into(), value.clone());
            }
        }
        if !safe_usage.is_empty() {
            meta.insert("compaction_usage".into(), Value::Object(safe_usage));
        }
    }
    if !meta.is_empty() {
        result = result.meta(meta);
    }
    Some(SessionUpdate::CompactionUpdate(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mapped(input: Value) -> Value {
        serde_json::to_value(update(&input).unwrap()).unwrap()
    }

    #[test]
    fn lifecycle_keeps_identity_and_status() {
        for (kind, status) in [
            ("compaction_started", "in_progress"),
            ("compaction_retry", "in_progress"),
            ("compaction_failed", "failed"),
            ("compaction_complete", "completed"),
            ("compaction_cancelled", "cancelled"),
            ("subagent_compaction_notice", "completed"),
            ("compaction_fencepost", "completed"),
            ("native_compaction_boundary_v1", "completed"),
        ] {
            let actual = mapped(json!({"type":kind,"compaction_id":"same"}));
            assert_eq!(actual["sessionUpdate"], "compaction_update");
            assert_eq!(actual["compactionId"], "same");
            assert_eq!(actual["status"], status);
        }
        assert!(update(&json!({"type":"compaction_queued"})).is_none());
        assert!(update(&json!({"type":"compaction_discarded","reason":"x"})).is_none());
        assert!(update(&json!({"type":"compaction_started","compaction_id":""})).is_none());
        assert!(update(&json!({"type":"unrelated","compaction_id":"id"})).is_none());
    }

    #[test]
    fn replay_and_child_summary_do_not_expose_prompts() {
        for kind in ["compaction_fencepost", "subagent_compaction_notice"] {
            let actual = mapped(json!({
                "type":kind,"compaction_id":"id","summary":"Useful summary",
                "continuation_prompt":"secret continuation","compaction_prompt":"secret prompt",
                "compaction_projection":{"private":"secret reasoning"},
                "subagent_handle":"child", "emitted_at":"now"
            }));
            assert_eq!(
                actual["summary"],
                json!([{"type":"text","text":"Useful summary"}])
            );
            assert!(!actual.to_string().contains("secret"));
        }
    }

    #[test]
    fn native_boundary_accepts_both_history_shapes_and_filters_carriers() {
        let boundary = json!({"compaction_id":"id","protocol":"openai","protocol_version":1,
            "usage":{"input_tokens":12,"output_tokens":3,"private":"secret"},
            "continuation":{"text":"secret"},"carriers":["secret"]});
        for input in [
            json!({"type":"native_compaction_boundary_v1","boundary":boundary}),
            json!({"type":"native_compaction_boundary_v1","compaction_id":"id","protocol":"openai",
                "protocol_version":1,"usage":{"input_tokens":12,"output_tokens":3}}),
        ] {
            let actual = mapped(input);
            assert_eq!(actual["compactionId"], "id");
            assert_eq!(actual["_meta"]["compaction_usage"]["input_tokens"], 12);
            assert!(!actual.to_string().contains("secret"));
        }
    }

    #[test]
    fn failure_and_retry_expose_only_safe_reason_and_metrics() {
        let failure = mapped(json!({"type":"compaction_failed","compaction_id":"id",
            "reason":{"type":"provider_error","detail":"secret"},"fallback_exhausted":true}));
        assert_eq!(failure["error"], "Provider error");
        assert_eq!(failure["_meta"]["fallback_exhausted"], true);
        assert!(!failure.to_string().contains("secret"));
        let retry = mapped(json!({"type":"compaction_retry","compaction_id":"id",
            "attempt":1,"max_attempts":3,"reason":{"type":"empty_summary"}}));
        assert_eq!(retry["_meta"]["attempt"], 1);
        assert_eq!(retry["_meta"]["reason"], "empty_summary");
        assert!(retry.get("error").is_none());
    }
}
