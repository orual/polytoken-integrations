use std::collections::HashMap;

use napi::bindgen_prelude::{Error, Result};
use napi_derive::napi;
use serde_json::Value;

#[napi(object)]
pub struct CommandResult {
    pub message: String,
    pub prompt: Option<String>,
}

#[napi(object)]
pub struct Diagnostics {
    pub providers: HashMap<String, u32>,
    pub notices: Vec<ProviderNotice>,
    pub servers: Vec<DiagnosticServer>,
}

#[napi(object)]
pub struct ProviderNotice {
    pub provider: String,
    pub code: String,
    pub cached: bool,
}

#[napi(object)]
pub struct DiagnosticServer {
    #[napi(js_name = "server_name")]
    pub server_name: String,
    pub status: String,
    #[napi(js_name = "tool_count")]
    pub tool_count: f64,
}

#[napi(object)]
pub struct NotificationAutodrain {
    pub enabled: bool,
    #[napi(js_name = "config_default")]
    pub config_default: Option<bool>,
}

pub fn diagnostics(state: &Value, providers: HashMap<String, u32>) -> Diagnostics {
    let notices = state["provider_notices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|notice| {
            let (Some(provider), Some(code), Some(cached)) = (
                notice["provider"].as_str(),
                notice["code"].as_str(),
                notice["cached_models_available"].as_bool(),
            ) else {
                eprintln!("Ignoring malformed provider notice in diagnostics");
                return None;
            };
            Some(ProviderNotice {
                provider: provider.to_owned(),
                code: code.to_owned(),
                cached,
            })
        })
        .collect();
    let servers = state["mcp_servers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|server| {
            let (Some(server_name), Some(status), Some(tool_count)) = (
                server["server_name"].as_str(),
                server["status"].as_str(),
                server["tool_count"].as_u64(),
            ) else {
                eprintln!("Ignoring malformed MCP server in diagnostics");
                return None;
            };
            Some(DiagnosticServer {
                server_name: server_name.to_owned(),
                status: status.to_owned(),
                tool_count: tool_count as f64,
            })
        })
        .collect();
    Diagnostics {
        providers,
        notices,
        servers,
    }
}

pub fn notification_autodrain(state: &Value) -> Result<NotificationAutodrain> {
    let Some(enabled) = state["enabled"].as_bool() else {
        eprintln!("Malformed notification auto-drain state");
        return Err(Error::from_reason(
            "Notification auto-drain status unavailable",
        ));
    };
    let config_default = match state.get("config_default") {
        None | Some(Value::Null) => None,
        Some(value) => match value.as_bool() {
            Some(value) => Some(value),
            None => {
                eprintln!("Malformed notification auto-drain configured default");
                None
            }
        },
    };
    Ok(NotificationAutodrain {
        enabled,
        config_default,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn diagnostics_skips_malformed_external_rows() {
        let state = json!({
            "provider_notices": [
                {"provider": "example", "code": "offline", "cached_models_available": true},
                {"provider": "bad", "code": null, "cached_models_available": true}
            ],
            "mcp_servers": [
                {"server_name": "docs", "status": "connected", "tool_count": 2},
                {"server_name": "bad", "status": "connected", "tool_count": "secret"}
            ]
        });
        let result = diagnostics(&state, HashMap::from([("example".to_owned(), 3)]));
        assert_eq!(result.providers["example"], 3);
        assert_eq!(result.notices.len(), 1);
        assert_eq!(result.notices[0].code, "offline");
        assert!(result.notices[0].cached);
        assert_eq!(result.servers.len(), 1);
        assert_eq!(result.servers[0].server_name, "docs");
        assert_eq!(result.servers[0].tool_count, 2.0);
    }

    #[test]
    fn notification_state_requires_enabled_and_tolerates_bad_default() {
        let state = notification_autodrain(&json!({"enabled": true, "config_default": "bad"}))
            .expect("valid enabled state");
        assert!(state.enabled);
        assert_eq!(state.config_default, None);
        assert!(notification_autodrain(&json!({"enabled": "bad"})).is_err());
    }
}
