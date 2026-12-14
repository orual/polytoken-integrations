//! Retry waits belong to the daemon. Report them without resubmitting work.
use agent_client_protocol::v1::schema::NoticeSeverity;
use serde_json::Value;

fn duration(ms: u64) -> String {
    match ms {
        0..1000 => format!("{ms} ms"),
        1000..60000 if !ms.is_multiple_of(1000) => format!("{:.1} s", ms as f64 / 1000.0),
        1000..60000 => format!("{} s", ms / 1000),
        _ => format!("{}m {:02}s", ms / 60000, (ms / 1000) % 60),
    }
}

// Provider messages may include entire response bodies, URLs and credentials.
// Extract only an HTTP status from the bounded summary.
fn cause(kind: &str, summary: &str) -> String {
    let label = kind.replace('_', " ");
    let lower = summary.to_ascii_lowercase();
    // Anthropic-compatible transports report just the status after the kind.
    if kind == "transport"
        && let Some((_, code)) = lower.rsplit_once("): ")
        && code.len() == 3
        && code.parse::<u16>().is_ok_and(|n| (400..600).contains(&n))
    {
        return format!("HTTP {code} ({label})");
    }
    for marker in [
        "http ",
        "http status ",
        "status code ",
        "status: ",
        "status ",
        "http_",
    ] {
        if let Some((_, rest)) = lower.split_once(marker)
            && let Some(code) = rest.split(|c: char| !c.is_ascii_digit()).next()
            && code.parse::<u16>().is_ok_and(|n| (400..600).contains(&n))
        {
            return format!("HTTP {code} ({label})");
        }
    }
    label
}

fn retry(entry: &Value, delay: &str) -> Option<String> {
    let attempt = entry["attempt"].as_u64()?;
    let limit = entry["max_retries"].as_u64()?;
    let wait = duration(entry[delay].as_u64()?);
    let reason = cause(
        entry["error_type"].as_str()?,
        entry["error_summary"].as_str().unwrap_or_default(),
    );
    Some(format!(
        "Provider retry {attempt}/{limit} in {wait} — {reason}"
    ))
}

fn cooldown(entry: &Value) -> Option<String> {
    Some(format!(
        "{} cooldown — {} remaining",
        entry["provider"].as_str()?,
        duration(entry["remaining_ms"].as_u64()?)
    ))
}

pub fn active(state: &Value) -> Vec<String> {
    let mut waits = Vec::new();
    if let Some(text) = retry(&state["active_backoff"], "remaining_ms") {
        waits.push(text);
    }
    if let Some(text) = cooldown(&state["active_cooldown"]) {
        waits.push(text);
    }
    for item in state["subagent_active_backoffs"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if let Some(handle) = item["subagent_handle"].as_str()
            && let Some(text) = retry(&item["backoff"], "remaining_ms")
        {
            waits.push(format!("{handle}: {text}"));
        }
    }
    waits
}

pub fn notice(event: &Value) -> Option<(NoticeSeverity, String)> {
    use NoticeSeverity::{Error, Info, Warning};
    let (severity, text) = match event["type"].as_str()? {
        "retry_wait" => (Warning, retry(event, "delay_ms")?),
        "provider_cooldown_wait" => (Warning, cooldown(event)?),
        "mcp_server_reconnecting" => (
            Warning,
            format!(
                "MCP {}: reconnect attempt {} in {}",
                event["server_name"].as_str()?,
                event["attempt"].as_u64()?,
                duration(event["next_retry_in_ms"].as_u64()?)
            ),
        ),
        "model_error" => {
            let error = &event["error"];
            let kind = error["type"].as_str()?;
            if kind == "canceled" {
                return None;
            }
            (
                Error,
                format!(
                    "Model error: {}",
                    cause(kind, error["message"].as_str().unwrap_or_default())
                ),
            )
        }
        "harness_error" => (
            Error,
            "Polytoken exhausted its recovery attempts. Check the session log.".into(),
        ),
        "systemic_failure_changed_v1" => match event["state"]["reason"].as_str() {
            Some(reason) => (
                Error,
                format!("Session blocked: {}", reason.replace('_', " ")),
            ),
            None => (Info, "Session unblocked.".into()),
        },
        _ => return None,
    };
    let text = match event["subagent_handle"].as_str() {
        Some(handle) => format!("{handle}: {text}"),
        None => text,
    };
    Some((severity, text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reports_live_and_remaining_backoff_without_raw_errors() {
        let retry = json!({"type":"retry_wait","attempt":2,"max_retries":4,"delay_ms":3000,
            "remaining_ms":800,"error_type":"transport","error_summary":"HTTP 503: secret",
            "subagent_handle":"worker:one"});
        let (level, text) = notice(&retry).unwrap();
        assert_eq!(level, NoticeSeverity::Warning);
        assert_eq!(
            text,
            "worker:one: Provider retry 2/4 in 3 s — HTTP 503 (transport)"
        );
        let waits = active(
            &json!({"subagent_active_backoffs":[{"subagent_handle":"worker:one","backoff":retry}]}),
        );
        assert!(waits[0].contains("800 ms"));
    }
}
