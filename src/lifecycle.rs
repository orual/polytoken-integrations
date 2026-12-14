//! Slash commands that operate on the attached daemon's lifecycle and goal.
//!
//! Confirmation for destructive commands is the caller's responsibility.

use anyhow::{Context, Result, bail, ensure};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

use crate::{daemon::Daemon, slash::Outcome};

#[derive(Debug, PartialEq)]
enum Action {
    Detach,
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
    Quit,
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
        "/detach" => Action::Detach,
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
        "/quit" => request("/terminate", None, Kind::Quit),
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
        Kind::Quit => {
            return Ok(Outcome::Detach(
                "Daemon termination requested; disconnected from this session.".into(),
            ));
        }
    };
    Ok(Outcome::Message(message))
}

/// Execute a canonical lifecycle slash command after any caller-side confirmation.
pub async fn run(daemon: &Daemon, name: &str, args: &str) -> Result<Outcome> {
    match parse(name, args)? {
        Action::Detach => Ok(Outcome::Detach(
            "Detached; the daemon remains running.".into(),
        )),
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
            ("/quit", "/terminate", Kind::Quit),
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
        assert_eq!(parse("/detach", "").unwrap(), Action::Detach);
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
        assert!(matches!(
            response(Kind::Quit, StatusCode::OK, Value::Null).unwrap(),
            Outcome::Detach(_)
        ));
    }
}
