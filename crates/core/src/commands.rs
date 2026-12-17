//! Slash commands that operate on the attached daemon's lifecycle and goal.
//!
//! Confirmation for destructive commands is the caller's responsibility.

use anyhow::{Context, Result, bail, ensure};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

use crate::Daemon;

fn feedback_body(text: &str) -> Value {
    json!({
        "text": text,
        "daemon_log_selected": false,
        "correlation_id": uuid::Uuid::new_v4().to_string(),
    })
}

pub async fn report_feedback(daemon: &Daemon, text: &str) -> Result<&'static str> {
    ensure!(!text.trim().is_empty(), "Feedback cannot be empty");
    let (_, report) = daemon
        .control(Method::POST, "/feedback/report", Some(feedback_body(text)))
        .await?;
    Ok(feedback_status(&report))
}

fn feedback_status(report: &Value) -> &'static str {
    match report["outcome"]["type"].as_str() {
        Some("submitted") => "Feedback submitted.",
        Some("not_sent") => "Feedback was not sent.",
        _ => "Feedback delivery unconfirmed. Check before resubmitting.",
    }
}

pub fn safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
}

pub async fn change_mcp_server(daemon: &Daemon, server: &str, action: &str) -> Result<()> {
    ensure!(safe_segment(server), "Invalid MCP server name");
    ensure!(
        matches!(action, "enable" | "disable" | "disconnect" | "reconnect"),
        "Unknown MCP action"
    );
    let state = daemon.get("/state").await?;
    let servers = state["mcp_servers"]
        .as_array()
        .context("MCP server status unavailable")?;
    ensure!(
        servers.iter().any(|entry| entry["server_name"] == server),
        "Unknown MCP server"
    );
    let path = format!("/mcp/{server}/{action}");
    daemon.control(Method::POST, &path, None).await?;
    Ok(())
}

pub async fn plan_handoff(daemon: &Daemon, enabled: Option<bool>) -> Result<bool> {
    const PATH: &str = "/adventurous-handoff";
    let current = daemon.get(PATH).await?["enabled"]
        .as_bool()
        .context("Missing automatic plan handoff state")?;
    let Some(desired) = enabled else {
        return Ok(current);
    };
    // This endpoint toggles, so never POST for a no-op or retry a lost response.
    if current != desired {
        let (_, result) = daemon.control(Method::POST, PATH, None).await?;
        ensure!(
            result["enabled"] == desired,
            "Automatic plan handoff changed unexpectedly. Check the session before retrying."
        );
    }
    Ok(desired)
}

pub enum RewindTarget<'a> {
    Prompt(&'a str),
    Boundary(u64),
    Question { index: u64, call_id: &'a str },
}

pub async fn rewind(daemon: &Daemon, target: RewindTarget<'_>) -> Result<()> {
    let mut body = json!({"domains": ["conversation", "todos", "flags"]});
    match target {
        RewindTarget::Prompt(id) => body["to_prompt_id"] = json!(id),
        RewindTarget::Boundary(index) => body["to_message_index"] = json!(index),
        RewindTarget::Question { index, call_id } => {
            body["to_message_index"] = json!(index);
            body["reask_question"] = json!({"call_id": call_id});
        }
    }
    daemon.configure("/rewind", body).await?;
    Ok(())
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Message(String),
    Prompt { message: String, text: String },
}

#[derive(Debug, PartialEq)]
enum Action {
    GoalStatus,
    Request {
        path: &'static str,
        body: Option<Value>,
        kind: Kind,
    },
}

#[derive(Debug, PartialEq)]
enum Kind {
    GoalSet(String),
    GoalPause,
    GoalResume,
    GoalClear,
    Clear,
    ResetShell,
    BackgroundShell,
    Compact,
    Reload,
    Star,
    Title,
}

fn parse(name: &str, args: &str) -> Result<Action> {
    let args = args.trim();
    let request = |path, body, kind| Action::Request { path, body, kind };
    if name == "/goal" {
        let (sub, rest) = args
            .split_once(char::is_whitespace)
            .map(|(sub, rest)| (sub, rest.trim()))
            .unwrap_or((args, ""));
        return Ok(match sub {
            "" => Action::GoalStatus,
            "set" => {
                ensure!(
                    !rest.is_empty(),
                    "/goal set requires text: /goal set <description>"
                );
                request(
                    "/goal",
                    Some(json!({"summary": rest})),
                    Kind::GoalSet(rest.to_owned()),
                )
            }
            "pause" => request("/goal/pause", None, Kind::GoalPause),
            "resume" => request("/goal/resume", None, Kind::GoalResume),
            "clear" => request("/goal/clear", None, Kind::GoalClear),
            _ => bail!(
                "Unknown /goal subcommand: {sub:?}. Use set <text>, pause, resume, clear, or no argument for status"
            ),
        });
    }
    // Like the TUI, only title and compact accept free text. Goal lifecycle
    // subcommands deliberately ignore trailing words, matching the TUI parser.
    if !matches!(name, "/title" | "/compact") {
        ensure!(args.is_empty(), "{name} does not take arguments");
    }
    Ok(match name {
        "/clear" => request("/clear", None, Kind::Clear),
        "/reset-shell" => request("/reset-shell", None, Kind::ResetShell),
        "/bg-shell" => request("/turn/background-current-tool", None, Kind::BackgroundShell),
        "/compact" => request(
            "/compact?queue_if_busy=true",
            Some(json!({"guidance": if args.is_empty() { None } else { Some(args) }})),
            Kind::Compact,
        ),
        "/daemon-reload" => request("/reload", None, Kind::Reload),
        "/star-session" => request("/session/star", None, Kind::Star),
        "/title" => request("/title", Some(json!({"title": args})), Kind::Title),
        _ => bail!("Unsupported lifecycle command: {name}"),
    })
}

fn goal_status(value: &Value) -> Result<String> {
    ensure!(value.is_object(), "Invalid goal response");
    let goal = &value["current_goal"];
    if goal.is_null() {
        return Ok("No active goal".into());
    }
    let summary = goal["summary"]
        .as_str()
        .context("Invalid /goal response: missing summary")?;
    let lifecycle = goal["lifecycle"]
        .as_str()
        .context("Invalid /goal response: missing lifecycle")?;
    let mut text = format!("**Goal ({lifecycle}):** {summary}");
    if let Some(reason) = goal["terminal_reason"]["detail"].as_str() {
        text.push_str(&format!("\n\n{reason}"));
    }
    for (field, label) in [
        ("continuation_count", "Continuations"),
        ("agent_resume_count", "Agent resumes"),
    ] {
        if let Some(count) = goal[field].as_u64() {
            text.push_str(&format!("\n- {label}: {count}"));
        }
    }
    Ok(text)
}

fn response(kind: Kind, status: StatusCode, value: Value) -> Result<Outcome> {
    if !status.is_success() {
        let message = value["message"]
            .as_str()
            .unwrap_or("daemon rejected the request");
        let code = value["code"]
            .as_str()
            .map(|s| format!(" [{s}]"))
            .unwrap_or_default();
        bail!("Daemon returned {status}{code}: {message}");
    }
    let message = match kind {
        Kind::GoalSet(text) => {
            ensure!(
                status == StatusCode::OK,
                "Unexpected goal set response: {status}"
            );
            return Ok(Outcome::Prompt {
                message: "Goal set.".into(),
                text,
            });
        }
        Kind::GoalResume => {
            if status == StatusCode::ACCEPTED {
                return Ok(Outcome::Message(
                    "Goal resume queued; it will apply at the next safe point.".into(),
                ));
            }
            ensure!(
                status == StatusCode::OK,
                "Unexpected goal resume response: {status}"
            );
            let text = value["goal"]["summary"].as_str()
                .filter(|s| !s.trim().is_empty())
                .context("Goal was resumed, but the daemon did not return its summary; check the goal before prompting")?;
            return Ok(Outcome::Prompt {
                message: "Goal resumed.".into(),
                text: text.to_owned(),
            });
        }
        Kind::GoalClear if status == StatusCode::ACCEPTED => {
            "Goal clear queued; it will apply at the next safe point.".to_owned()
        }
        Kind::GoalClear => "Goal cleared (or no goal was set).".to_owned(),
        Kind::GoalPause => "Goal paused.".to_owned(),
        Kind::Clear => "Conversation context cleared.".to_owned(),
        Kind::ResetShell => "Shell environment reset to its startup baseline.".to_owned(),
        Kind::BackgroundShell => "Request to background the current shell accepted.".to_owned(),
        Kind::Compact if value["queued"] == true => {
            "Compaction queued until the current turn reaches a safe boundary.".to_owned()
        }
        Kind::Compact => "Compaction started.".to_owned(),
        Kind::Reload if value["queued"] == true => {
            "Daemon reload queued until the current turn finishes.".to_owned()
        }
        Kind::Reload => {
            let failed = value["failed"].as_array();
            if failed.is_some_and(|f| !f.is_empty()) {
                format!(
                    "Daemon reload partially failed: {}. Details: {}",
                    value["failed"], value["failed_details"]
                )
            } else if value["plugins_deferred"] == true {
                "Daemon reloaded, but plugins were deferred; reload again after the current plugin pass finishes.".to_owned()
            } else {
                "Daemon reloaded.".to_owned()
            }
        }
        Kind::Star => match value["starred"].as_bool() {
            Some(true) => "Session starred.".to_owned(),
            Some(false) => "Session unstarred.".to_owned(),
            None => bail!(
                "Star was toggled, but the daemon did not return its new state; check before retrying"
            ),
        },
        Kind::Title => {
            let title = value["title"]
                .as_str()
                .context("Title was updated, but the daemon did not return its effective title")?;
            format!("Session title: {title}")
        }
    };
    Ok(Outcome::Message(message))
}

/// Execute a canonical lifecycle slash command after any caller-side confirmation.
pub async fn run(daemon: &Daemon, name: &str, args: &str) -> Result<Outcome> {
    match parse(name, args)? {
        Action::GoalStatus => {
            let value = daemon
                .get("/goal")
                .await
                .context("Cannot read goal status")?;
            Ok(Outcome::Message(goal_status(&value)?))
        }
        Action::Request { path, body, kind } => {
            let (status, value) = daemon
                .control(Method::POST, path, body)
                .await
                .with_context(|| format!("{name}: daemon request failed"))?;
            response(kind, status, value).map_err(|err| anyhow::anyhow!("{name} failed: {err:#}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feedback_sends_only_reviewed_text_and_a_fresh_identifier() {
        let mut body = feedback_body("my report");
        let id = body
            .as_object_mut()
            .unwrap()
            .remove("correlation_id")
            .unwrap();
        assert_ne!(id, feedback_body("my report")["correlation_id"]);
        assert_eq!(
            body,
            json!({"text":"my report","daemon_log_selected":false})
        );
    }

    #[test]
    fn only_confirmed_feedback_is_reported_as_submitted() {
        for reason in ["delivery_unconfirmed", "unknown", "future_outcome"] {
            let report = json!({"outcome":{"type":reason, "event_id":"example"}});
            assert!(feedback_status(&report).contains("unconfirmed"));
        }
        assert!(feedback_status(&json!({"outcome":{"type":"not_sent"}})).contains("not sent"));
        assert!(feedback_status(&json!({"outcome":{"type":"submitted"}})).contains("submitted"));
    }

    #[test]
    fn parses_goal_like_tui() {
        assert_eq!(parse("/goal", "").unwrap(), Action::GoalStatus);
        assert_eq!(
            parse("/goal", " set  ship it ").unwrap(),
            Action::Request {
                path: "/goal",
                body: Some(json!({"summary":"ship it"})),
                kind: Kind::GoalSet("ship it".into())
            }
        );
        assert!(parse("/goal", "set  ").is_err());
        assert!(parse("/goal", "status").is_err());
        assert_eq!(
            parse("/goal", "resume ignored").unwrap(),
            Action::Request {
                path: "/goal/resume",
                body: None,
                kind: Kind::GoalResume
            }
        );
    }

    #[test]
    fn request_paths_and_bodies_match_daemon_contract() {
        for (name, path, kind) in [
            ("/clear", "/clear", Kind::Clear),
            ("/reset-shell", "/reset-shell", Kind::ResetShell),
            (
                "/bg-shell",
                "/turn/background-current-tool",
                Kind::BackgroundShell,
            ),
            ("/daemon-reload", "/reload", Kind::Reload),
            ("/star-session", "/session/star", Kind::Star),
        ] {
            assert_eq!(
                parse(name, "").unwrap(),
                Action::Request {
                    path,
                    body: None,
                    kind
                }
            );
            assert!(parse(name, "extra").is_err());
        }
        assert_eq!(
            parse("/title", "").unwrap(),
            Action::Request {
                path: "/title",
                body: Some(json!({"title":""})),
                kind: Kind::Title
            }
        );
        assert_eq!(
            parse("/compact", " keep code ").unwrap(),
            Action::Request {
                path: "/compact?queue_if_busy=true",
                body: Some(json!({"guidance":"keep code"})),
                kind: Kind::Compact
            }
        );
    }

    #[test]
    fn queued_resume_never_generates_a_prompt() {
        assert!(matches!(
            response(
                Kind::GoalResume,
                StatusCode::ACCEPTED,
                json!({"pending":true})
            )
            .unwrap(),
            Outcome::Message(_)
        ));
        assert!(
            matches!(response(Kind::GoalResume, StatusCode::OK, json!({"goal":{"summary":"work"}})).unwrap(), Outcome::Prompt { text, .. } if text == "work")
        );
        assert!(response(Kind::GoalResume, StatusCode::OK, json!({})).is_err());
        assert!(
            matches!(response(Kind::GoalSet("work".into()), StatusCode::OK, json!({})).unwrap(), Outcome::Prompt { text, .. } if text == "work")
        );
        assert!(
            matches!(response(Kind::GoalClear, StatusCode::ACCEPTED, json!({})).unwrap(), Outcome::Message(s) if s.contains("queued"))
        );
    }

    #[test]
    fn status_errors_and_partial_reload_are_visible() {
        assert_eq!(
            goal_status(&json!({"current_goal":null})).unwrap(),
            "No active goal"
        );
        assert_eq!(goal_status(&json!({})).unwrap(), "No active goal");
        assert!(
            goal_status(&json!({"current_goal":{"summary":"test","lifecycle":"paused"}}))
                .unwrap()
                .contains("paused")
        );
        let err = response(
            Kind::GoalPause,
            StatusCode::CONFLICT,
            json!({"code":"turn_in_flight","message":"busy"}),
        )
        .err()
        .unwrap()
        .to_string();
        assert!(err.contains("turn_in_flight") && err.contains("busy"));
        assert!(
            matches!(response(Kind::Reload, StatusCode::OK, json!({"failed":["hooks"]})).unwrap(), Outcome::Message(s) if s.contains("hooks"))
        );
    }

    #[test]
    fn commands_cannot_select_arbitrary_routes() {
        for name in ["/quit", "/detach", "/terminate", "/goal?x=1", "../clear"] {
            assert!(parse(name, "").is_err(), "{name}");
        }
    }

    #[tokio::test]
    async fn goal_and_compaction_use_the_fixed_authenticated_routes() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::path::PathBuf;

        let listener = TcpListener::bind("127.0.0.1:0").expect("local listener");
        let port = listener.local_addr().expect("listener address").port();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for body in [r#"{"current_goal":null}"#, r#"{}"#, r#"{"queued":true}"#] {
                let (mut stream, _) = listener.accept().expect("client connection");
                let mut bytes = [0; 4096];
                let n = stream.read(&mut bytes).expect("HTTP request");
                requests.push(String::from_utf8_lossy(&bytes[..n]).into_owned());
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .expect("HTTP response");
            }
            requests
        });
        let daemon = Daemon {
            root: PathBuf::from("/"),
            client: reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("client"),
            port,
            token: "test-token".into(),
            health: Value::Null,
        };
        assert_eq!(
            run(&daemon, "/goal", "").await.expect("status"),
            Outcome::Message("No active goal".into())
        );
        assert_eq!(
            run(&daemon, "/goal", "set ship it").await.expect("set"),
            Outcome::Prompt {
                message: "Goal set.".into(),
                text: "ship it".into()
            }
        );
        assert!(matches!(
            run(&daemon, "/compact", "keep code").await.expect("compact"),
            Outcome::Message(message) if message.contains("queued")
        ));
        let requests = server.join().expect("server thread");
        assert!(requests[0].starts_with("GET /goal HTTP/1.1\r\n"));
        assert!(requests[1].starts_with("POST /goal HTTP/1.1\r\n"));
        assert!(requests[2].starts_with("POST /compact?queue_if_busy=true HTTP/1.1\r\n"));
        for request in requests {
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("authorization: bearer test-token\r\n")
            );
        }
    }
}
