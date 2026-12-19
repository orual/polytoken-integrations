//! Text counterparts of the daemon's session configuration controls.
//!
//! Only the MCP server name is interpolated into a route, after checking it
//! against the live catalog and restricting it to unreserved URL characters.

use agent_client_protocol::v1::schema::SetSessionConfigOptionRequest;
pub(crate) use polytoken_core::commands::safe_segment;
use reqwest::Method;
use serde_json::{Value, json};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Core(#[from] polytoken_core::Error),
    #[error(transparent)]
    Commands(#[from] polytoken_core::commands::Error),
    #[error(transparent)]
    Config(#[from] crate::config::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error("Expected at most one {0} selector")]
    TooManySelectors(&'static str),
    #[error("Missing configuration choices")]
    MissingConfigurationChoices,
    #[error("Configuration choice unavailable")]
    ConfigurationChoiceUnavailable,
    #[error("Invalid selector")]
    InvalidSelector,
    #[error("Model option change failed ({0})")]
    ModelOptionChange(reqwest::StatusCode),
    #[error("Usage: /permissions [standard|autonomous|bypass|bypass_plus]")]
    PermissionsUsage,
    #[error("Invalid permission mode")]
    InvalidPermissionMode,
    #[error("Missing permission monitor")]
    MissingPermissionMonitor,
    #[error("Unknown permission monitor")]
    UnknownPermissionMonitor,
    #[error("Usage: /mcp [server [enable|disable]]")]
    McpUsage,
    #[error("MCP server status unavailable")]
    McpStatusUnavailable,
    #[error("Expected enable or disable")]
    InvalidMcpAction,
    #[error("Unknown settings command")]
    UnknownCommand,
    #[error("Expected a single line")]
    ExpectedSingleLine,
    #[error("Unfinished escape")]
    UnfinishedEscape,
    #[error("Unexpected quote")]
    UnexpectedQuote,
    #[error("Invalid quoted argument")]
    InvalidQuotedArgument,
    #[error("Invalid model selector")]
    InvalidModelSelector,
    #[error("Invalid model effort")]
    InvalidModelEffort,
    #[error("Invalid model name")]
    InvalidModelName,
    #[error("Invalid model option")]
    InvalidModelOption,
    #[error("Usage: /model-option [status|<key> <value|unset|inherit>]")]
    ModelOptionUsage,
    #[error("Missing current selection")]
    MissingCurrentSelection,
    #[error("Missing choices")]
    MissingChoices,
    #[error("Model options unavailable")]
    ModelOptionsUnavailable,
    #[error("Model option assignments unavailable")]
    ModelOptionAssignmentsUnavailable,
    #[error("Effective model options unavailable")]
    EffectiveModelOptionsUnavailable,
    #[error("Unknown MCP server")]
    UnknownMcpServer,
}

type Result<T> = std::result::Result<T, Error>;

pub async fn run(daemon: &crate::daemon::Daemon, name: &str, args: &str) -> Result<String> {
    let args = arguments(args)?;
    match name {
        "/model" | "/facet" => {
            let (id, label) = if name == "/model" {
                ("model", "Model")
            } else {
                ("mode", "Facet")
            };
            if args.len() > 1 {
                return Err(Error::TooManySelectors(label));
            }
            if args.is_empty() {
                let options = serde_json::to_value(crate::config::options(daemon).await?)?;
                let option = options
                    .as_array()
                    .ok_or(Error::MissingConfigurationChoices)?
                    .iter()
                    .find(|v| v["id"] == id)
                    .ok_or(Error::ConfigurationChoiceUnavailable)?;
                return render_choices(label, option);
            }
            let selection = &args[0];
            if selection.is_empty()
                || selection.len() > 1024
                || selection.chars().any(char::is_control)
            {
                return Err(Error::InvalidSelector);
            }
            if name == "/model" {
                validate_model_selector(selection)?;
                let options = serde_json::to_value(crate::config::options(daemon).await?)?;
                let is_catalog_choice = options
                    .as_array()
                    .and_then(|options| options.iter().find(|option| option["id"] == "model"))
                    .and_then(|option| option["options"].as_array())
                    .is_some_and(|choices| {
                        choices.iter().any(|choice| choice["value"] == *selection)
                    });
                if is_catalog_choice {
                    let request = SetSessionConfigOptionRequest::new("", id, selection.as_str());
                    crate::config::set(daemon, request).await?;
                } else {
                    // Native aliases and qualified selectors are resolved by the daemon.
                    // Qualified selectors intentionally specify their own options.
                    daemon
                        .configure("/model", json!({"model": selection}))
                        .await?;
                }
            } else {
                let request = SetSessionConfigOptionRequest::new("", id, selection.as_str());
                crate::config::set(daemon, request).await?;
            }
            Ok(format!("{label} selected: {selection}"))
        }
        "/model-option" => match model_option(&args)? {
            None => {
                let state = daemon.get("/state").await?;
                render_model_options(&state["model_options"])
            }
            Some(body) => {
                let (status, _) = daemon
                    .control(Method::POST, "/model/options", Some(body))
                    .await?;
                if !status.is_success() {
                    return Err(Error::ModelOptionChange(status));
                }
                Ok("Model option updated.".into())
            }
        },
        "/permissions" => {
            if args.len() > 1 {
                return Err(Error::PermissionsUsage);
            }
            let response = if args.is_empty() {
                daemon.get("/permission-monitor").await?
            } else {
                let mode = permission_mode(&args[0]).ok_or(Error::InvalidPermissionMode)?;
                daemon
                    .configure("/permission-monitor", json!({"mode":mode}))
                    .await?
            };
            let mode = response["monitor"]["type"]
                .as_str()
                .ok_or(Error::MissingPermissionMonitor)?;
            if permission_mode(mode).is_none() {
                return Err(Error::UnknownPermissionMonitor);
            }
            Ok(format!(
                "Permission monitor: {mode}\nChoices: standard, autonomous, bypass, bypass_plus"
            ))
        }
        "/mcp" => {
            if args.len() > 2 {
                return Err(Error::McpUsage);
            }
            if args.len() < 2 {
                let state = daemon.get("/state").await?;
                let servers = state["mcp_servers"]
                    .as_array()
                    .ok_or(Error::McpStatusUnavailable)?;
                return render_mcp(servers, args.first().map(String::as_str));
            }
            let server = &args[0];
            let action = args[1].as_str();
            if !matches!(action, "enable" | "disable") {
                return Err(Error::InvalidMcpAction);
            }
            polytoken_core::commands::change_mcp_server(daemon, server, action).await?;
            Ok(if action == "enable" {
                format!("Enable requested for {server}; connection is asynchronous.")
            } else {
                format!("Disabled MCP server {server}.")
            })
        }
        _ => Err(Error::UnknownCommand),
    }
}

// The TUI accepts double-quoted arguments and backslash escapes within quotes.
fn arguments(input: &str) -> Result<Vec<String>> {
    if input.chars().any(|c| c.is_control() && c != '\t') {
        return Err(Error::ExpectedSingleLine);
    }
    let mut chars = input.chars().peekable();
    let mut result = Vec::new();
    while chars.peek().is_some() {
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        if chars.peek().is_none() {
            break;
        }
        let quoted = chars.peek() == Some(&'"');
        if quoted {
            chars.next();
        }
        let mut value = String::new();
        let mut closed = !quoted;
        while let Some(c) = chars.next() {
            if quoted && c == '\\' {
                value.push(chars.next().ok_or(Error::UnfinishedEscape)?);
            } else if quoted && c == '"' {
                closed = true;
                break;
            } else if !quoted && c.is_whitespace() {
                break;
            } else {
                if !quoted && c == '"' {
                    return Err(Error::UnexpectedQuote);
                }
                value.push(c);
            }
        }
        if !closed || (quoted && chars.peek().is_some_and(|c| !c.is_whitespace())) {
            return Err(Error::InvalidQuotedArgument);
        }
        result.push(value);
    }
    Ok(result)
}

fn key_valid(key: &str) -> bool {
    let bytes = key.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_lowercase()
        && bytes.last() != Some(&b'_')
        && !key.contains("__")
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}

fn validate_model_selector(selector: &str) -> Result<()> {
    if selector.chars().any(char::is_whitespace) {
        return Err(Error::InvalidModelSelector);
    }
    let (prefix, options) = match selector.split_once('[') {
        Some((prefix, rest)) => {
            if !rest.ends_with(']') || rest[..rest.len() - 1].contains(['[', ']']) {
                return Err(Error::InvalidModelSelector);
            }
            (prefix, Some(&rest[..rest.len() - 1]))
        }
        None => {
            if selector.contains(']') {
                return Err(Error::InvalidModelSelector);
            }
            (selector, None)
        }
    };
    let model = if let Some((model, effort)) = prefix.split_once('(') {
        if !effort.ends_with(')')
            || effort[..effort.len() - 1].is_empty()
            || !effort[..effort.len() - 1]
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b == b'_')
        {
            return Err(Error::InvalidModelEffort);
        }
        model
    } else {
        prefix
    };
    if model.is_empty()
        || !model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-/:".contains(&b))
        || model
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(Error::InvalidModelName);
    }
    let mut seen = Vec::new();
    if let Some(options) = options.filter(|value| !value.is_empty()) {
        for pair in options.split(',') {
            let (key, value) = pair.split_once('=').ok_or(Error::InvalidModelOption)?;
            if !key_valid(key)
                || seen.contains(&key)
                || value.is_empty()
                || !value
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
            {
                return Err(Error::InvalidModelOption);
            }
            seen.push(key);
        }
    }
    Ok(())
}

fn model_option(args: &[String]) -> Result<Option<Value>> {
    if args.is_empty() || (args.len() == 1 && args[0].eq_ignore_ascii_case("status")) {
        return Ok(None);
    }
    if args.len() != 2 || !key_valid(&args[0]) || args[1].len() > 512 {
        return Err(Error::ModelOptionUsage);
    }
    let value = &args[1];
    if value.eq_ignore_ascii_case("unset") || value.eq_ignore_ascii_case("inherit") {
        Ok(Some(json!({"type":"inherit","key":args[0]})))
    } else {
        let value = if value.eq_ignore_ascii_case("true") {
            json!(true)
        } else if value.eq_ignore_ascii_case("false") {
            json!(false)
        } else {
            json!(value)
        };
        Ok(Some(json!({"type":"set","key":args[0],"value":value})))
    }
}

fn permission_mode(value: &str) -> Option<&'static str> {
    match value.to_ascii_lowercase().as_str() {
        "normal" | "standard" => Some("standard"),
        "auto" | "autonomous" => Some("autonomous"),
        "bypass" => Some("bypass"),
        "bypass+" | "bypass_plus" => Some("bypass_plus"),
        _ => None,
    }
}

fn render_choices(label: &str, option: &Value) -> Result<String> {
    let current = option["currentValue"]
        .as_str()
        .ok_or(Error::MissingCurrentSelection)?;
    let options = option["options"].as_array().ok_or(Error::MissingChoices)?;
    let mut lines = vec![format!("{label} (current: {current}):")];
    for entry in options {
        if let Some(value) = entry["value"].as_str() {
            let name = entry["name"].as_str().unwrap_or(value);
            lines.push(format!("- {value} ({name})"));
        }
    }
    Ok(lines.join("\n"))
}

fn render_model_options(options: &Value) -> Result<String> {
    let declarations = options["declarations"]
        .as_array()
        .ok_or(Error::ModelOptionsUnavailable)?;
    let assignments = options["assignments"]
        .as_object()
        .ok_or(Error::ModelOptionAssignmentsUnavailable)?;
    let effective = options["effective"]
        .as_object()
        .ok_or(Error::EffectiveModelOptionsUnavailable)?;
    let mut lines = vec!["Model request options:".to_owned()];
    for declaration in declarations {
        let Some(key) = declaration["key"].as_str().filter(|k| key_valid(k)) else {
            continue;
        };
        let display = |value: Option<&Value>| match value {
            Some(Value::Bool(v)) => v.to_string(),
            Some(Value::String(v)) if v.len() <= 512 && !v.chars().any(char::is_control) => {
                v.clone()
            }
            _ => "(none)".to_owned(),
        };
        lines.push(format!(
            "- {key}: effective {}, explicit {}",
            display(effective.get(key)),
            display(assignments.get(key))
        ));
    }
    Ok(lines.join("\n"))
}

fn render_mcp(servers: &[Value], filter: Option<&str>) -> Result<String> {
    let mut lines = vec!["MCP servers:".to_owned()];
    for server in servers {
        let Some(name) = server["server_name"].as_str().filter(|s| safe_segment(s)) else {
            continue;
        };
        if filter.is_some_and(|f| f != name) {
            continue;
        }
        let status = server["status"]
            .as_str()
            .filter(|s| {
                matches!(
                    *s,
                    "connected" | "disconnected" | "reconnecting" | "disabled"
                )
            })
            .unwrap_or("unknown");
        lines.push(format!("- {name}: {status}"));
    }
    if filter.is_some() && lines.len() <= 1 {
        return Err(Error::UnknownMcpServer);
    }
    if filter.is_some() {
        lines.push("Choose enable or disable.".into());
    }
    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_arguments_strictly() {
        assert_eq!(
            arguments(r#"key "hello world""#).unwrap(),
            ["key", "hello world"]
        );
        assert!(arguments("\"unclosed").is_err());
        assert!(arguments("\"x\"y").is_err());
        assert!(arguments("a\nb").is_err());
    }

    #[test]
    fn option_forms_follow_tui() {
        assert_eq!(model_option(&arguments("status").unwrap()).unwrap(), None);
        assert_eq!(
            model_option(&arguments("enabled TRUE").unwrap()).unwrap(),
            Some(json!({"type":"set","key":"enabled","value":true}))
        );
        assert_eq!(
            model_option(&arguments("service_tier unset").unwrap()).unwrap(),
            Some(json!({"type":"inherit","key":"service_tier"}))
        );
        assert!(model_option(&arguments("bad__key value").unwrap()).is_err());
        assert!(model_option(&arguments("key").unwrap()).is_err());
        assert!(model_option(&arguments("key a b").unwrap()).is_err());
    }

    #[test]
    fn native_model_selectors_validate_structure() {
        for valid in [
            "openai/gpt-5(high)[service_tier=fast]",
            "model[]",
            "model(low)",
        ] {
            assert!(validate_model_selector(valid).is_ok(), "{valid}");
        }
        for invalid in [
            "model[x=a,x=b]",
            "model[x=a b]",
            "model[x=a]junk",
            "model[x=a=b]",
            "model[../x=a]",
            "model()",
        ] {
            assert!(validate_model_selector(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn mcp_routes_and_output_are_restricted() {
        for bad in ["..", "../x", "x%2fy", "x?token=secret", "x/y"] {
            assert!(!safe_segment(bad));
        }
        let servers =
            vec![json!({"server_name":"safe","status":"connected","secret":"never show"})];
        assert_eq!(
            render_mcp(&servers, None).unwrap(),
            "MCP servers:\n- safe: connected"
        );
        assert!(render_mcp(&servers, Some("missing")).is_err());
    }

    #[test]
    fn display_is_an_explicit_projection() {
        let options = json!({"declarations":[{"key":"tier"}],"assignments":{"tier":"fast"},"effective":{"tier":"fast"},"secret":"hidden"});
        assert_eq!(
            render_model_options(&options).unwrap(),
            "Model request options:\n- tier: effective fast, explicit fast"
        );
        assert!(render_model_options(&json!({})).is_err());
        assert_eq!(permission_mode("bypass+"), Some("bypass_plus"));
        assert_eq!(permission_mode("invalid"), None);
    }
}
