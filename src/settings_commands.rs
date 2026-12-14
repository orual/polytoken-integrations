//! Text counterparts of the daemon's session configuration controls.
//!
//! Only the MCP server name is interpolated into a route, after checking it
//! against the live catalog and restricting it to unreserved URL characters.

use agent_client_protocol::v1::schema::SetSessionConfigOptionRequest;
use anyhow::{Context, Result, bail, ensure};
use reqwest::Method;
use serde_json::{Value, json};

pub async fn run(daemon: &crate::daemon::Daemon, name: &str, args: &str) -> Result<String> {
    let args = arguments(args)?;
    match name {
        "/model" | "/facet" => {
            let (id, label) = if name == "/model" {
                ("model", "Model")
            } else {
                ("mode", "Facet")
            };
            ensure!(args.len() <= 1, "Expected at most one {label} selector");
            if args.is_empty() {
                let options = serde_json::to_value(crate::config::options(daemon).await?)?;
                let option = options
                    .as_array()
                    .context("Missing configuration choices")?
                    .iter()
                    .find(|v| v["id"] == id)
                    .context("Configuration choice unavailable")?;
                return render_choices(label, option);
            }
            let selection = &args[0];
            ensure!(
                !selection.is_empty()
                    && selection.len() <= 1024
                    && !selection.chars().any(char::is_control),
                "Invalid selector"
            );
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
                ensure!(status.is_success(), "Model option change failed ({status})");
                Ok("Model option updated.".into())
            }
        },
        "/permissions" => {
            ensure!(
                args.len() <= 1,
                "Usage: /permissions [standard|autonomous|bypass|bypass_plus]"
            );
            let response = if args.is_empty() {
                daemon.get("/permission-monitor").await?
            } else {
                let mode = permission_mode(&args[0]).context("Invalid permission mode")?;
                daemon
                    .configure("/permission-monitor", json!({"mode":mode}))
                    .await?
            };
            let mode = response["monitor"]["type"]
                .as_str()
                .context("Missing permission monitor")?;
            ensure!(
                permission_mode(mode).is_some(),
                "Unknown permission monitor"
            );
            Ok(format!(
                "Permission monitor: {mode}\nChoices: standard, autonomous, bypass, bypass_plus"
            ))
        }
        "/mcp" => {
            ensure!(args.len() <= 2, "Usage: /mcp [server [enable|disable]]");
            let state = daemon.get("/state").await?;
            let servers = state["mcp_servers"]
                .as_array()
                .context("MCP server status unavailable")?;
            if args.len() < 2 {
                return render_mcp(servers, args.first().map(String::as_str));
            }
            let server = &args[0];
            let action = args[1].as_str();
            ensure!(safe_segment(server), "Invalid MCP server name");
            ensure!(
                matches!(action, "enable" | "disable"),
                "Expected enable or disable"
            );
            ensure!(
                servers.iter().any(|s| s["server_name"] == *server),
                "Unknown MCP server"
            );
            let path = format!("/mcp/{server}/{action}");
            let (status, _) = daemon.control(Method::POST, &path, None).await?;
            ensure!(status.is_success(), "MCP action failed ({status})");
            Ok(if action == "enable" {
                format!("Enable requested for {server}; connection is asynchronous.")
            } else {
                format!("Disabled MCP server {server}.")
            })
        }
        _ => bail!("Unknown settings command"),
    }
}

// The TUI accepts double-quoted arguments and backslash escapes within quotes.
fn arguments(input: &str) -> Result<Vec<String>> {
    ensure!(
        !input.chars().any(|c| c.is_control() && c != '\t'),
        "Expected a single line"
    );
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
                value.push(chars.next().context("Unfinished escape")?);
            } else if quoted && c == '"' {
                closed = true;
                break;
            } else if !quoted && c.is_whitespace() {
                break;
            } else {
                ensure!(quoted || c != '"', "Unexpected quote");
                value.push(c);
            }
        }
        ensure!(
            closed && (!quoted || chars.peek().is_none_or(|c| c.is_whitespace())),
            "Invalid quoted argument"
        );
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
    ensure!(
        !selector.chars().any(char::is_whitespace),
        "Invalid model selector"
    );
    let (prefix, options) = match selector.split_once('[') {
        Some((prefix, rest)) => {
            ensure!(
                rest.ends_with(']') && !rest[..rest.len() - 1].contains(['[', ']']),
                "Invalid model selector"
            );
            (prefix, Some(&rest[..rest.len() - 1]))
        }
        None => {
            ensure!(!selector.contains(']'), "Invalid model selector");
            (selector, None)
        }
    };
    let model = if let Some((model, effort)) = prefix.split_once('(') {
        ensure!(
            effort.ends_with(')')
                && !effort[..effort.len() - 1].is_empty()
                && effort[..effort.len() - 1]
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b == b'_'),
            "Invalid model effort"
        );
        model
    } else {
        prefix
    };
    ensure!(
        !model.is_empty()
            && model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-/:".contains(&b))
            && !model
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == ".."),
        "Invalid model name"
    );
    let mut seen = Vec::new();
    if let Some(options) = options.filter(|value| !value.is_empty()) {
        for pair in options.split(',') {
            let (key, value) = pair.split_once('=').context("Invalid model option")?;
            ensure!(
                key_valid(key)
                    && !seen.contains(&key)
                    && !value.is_empty()
                    && value.bytes().all(|b| b.is_ascii_lowercase()
                        || b.is_ascii_digit()
                        || b"_-".contains(&b)),
                "Invalid model option"
            );
            seen.push(key);
        }
    }
    Ok(())
}

fn model_option(args: &[String]) -> Result<Option<Value>> {
    if args.is_empty() || (args.len() == 1 && args[0].eq_ignore_ascii_case("status")) {
        return Ok(None);
    }
    ensure!(
        args.len() == 2 && key_valid(&args[0]) && args[1].len() <= 512,
        "Usage: /model-option [status|<key> <value|unset|inherit>]"
    );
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

pub(crate) fn safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
}

fn render_choices(label: &str, option: &Value) -> Result<String> {
    let current = option["currentValue"]
        .as_str()
        .context("Missing current selection")?;
    let options = option["options"].as_array().context("Missing choices")?;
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
        .context("Model options unavailable")?;
    let assignments = options["assignments"]
        .as_object()
        .context("Model option assignments unavailable")?;
    let effective = options["effective"]
        .as_object()
        .context("Effective model options unavailable")?;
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
    ensure!(filter.is_none() || lines.len() > 1, "Unknown MCP server");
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
