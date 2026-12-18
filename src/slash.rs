//! Local ACP commands. Only explicit, standalone user text is eligible.
use crate::{daemon::Daemon, history, inspect_commands, lifecycle, settings_commands};
use agent_client_protocol::{
    Client,
    v1::{ConnectionTo, schema as acp},
};
use polytoken_core::commands::{self, RewindTarget};
use reqwest::Method;
use serde_json::{Value, json};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    History(#[from] history::Error),
    #[error(transparent)]
    Inspect(#[from] inspect_commands::Error),
    #[error(transparent)]
    Lifecycle(#[from] lifecycle::Error),
    #[error(transparent)]
    Settings(#[from] settings_commands::Error),
    #[error(transparent)]
    Commands(#[from] commands::Error),
    #[error(transparent)]
    Daemon(#[from] polytoken_core::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Client(#[from] agent_client_protocol::Error),
    #[error(transparent)]
    ExportIo(#[from] std::io::Error),
    #[error("Unknown Polytoken command")]
    UnknownCommand,
    #[error(
        "This command needs confirmation. Use the Polytoken TUI or a client supporting ACP forms."
    )]
    ConfirmationUnavailable,
    #[error("No user prompts to rewind to")]
    NoPrompts,
    #[error("Unknown prompt ID")]
    UnknownPrompt,
    #[error("No local session directory")]
    MissingSessionDirectory,
    #[error("Unknown session directory")]
    UnknownSessionDirectory,
    #[error("Missing sessions root")]
    MissingSessionsRoot,
    #[error("Polytoken could not export this session")]
    ExportFailed,
    #[error("{name} does not accept arguments")]
    UnexpectedArguments { name: String },
    #[error("Missing handoff state")]
    MissingHandoffState,
}

type Result<T> = std::result::Result<T, Error>;

pub enum Outcome {
    Subagents(Value),
    Message(String),
    Image {
        text: String,
        block: Box<acp::ContentBlock>,
    },
    Prompt {
        message: String,
        text: String,
    },
    Detach(String),
}

struct Spec {
    name: &'static str,
    alias: &'static str,
    hint: &'static str,
    description: &'static str,
}

const fn command(
    name: &'static str,
    alias: &'static str,
    hint: &'static str,
    description: &'static str,
) -> Spec {
    Spec {
        name,
        alias,
        hint,
        description,
    }
}

// Unlike the TUI, an editor has no keyboard overlays. Describe what each
// command does here rather than promising the TUI's exact interface.
const COMMANDS: &[Spec] = &[
    command(
        "/help",
        "",
        "[command]",
        "Show Polytoken commands and aliases",
    ),
    command(
        "/goal",
        "",
        "[set TEXT | pause | resume | clear]",
        "Show or manage the autonomous goal",
    ),
    command("/model", "/models", "[MODEL]", "List or switch models"),
    command(
        "/model-refs",
        "",
        "[FILTER]",
        "Find @model: references without switching models",
    ),
    command(
        "/model-option",
        "/model-options",
        "[status | KEY VALUE | KEY unset]",
        "Inspect or change request options",
    ),
    command("/facet", "", "[FACET]", "List or switch facets"),
    command(
        "/permissions",
        "/permission",
        "[standard | autonomous | bypass | bypass_plus]",
        "Inspect or change tool approval policy",
    ),
    command(
        "/todo",
        "/todos",
        "[ID | delete ID]",
        "Inspect todos or delete one",
    ),
    command("/pins", "", "", "Show included and referenced files"),
    command(
        "/subagents",
        "",
        "",
        "Open the list of child threads by name",
    ),
    command(
        "/jobs",
        "/job",
        "[HANDLE [result]]",
        "List jobs or inspect a job",
    ),
    command(
        "/fyi",
        "",
        "[open | close]",
        "Read conversation updates or hide status notices",
    ),
    command(
        "/mcp",
        "",
        "[SERVER enable | SERVER disable]",
        "Inspect or change MCP servers",
    ),
    command("/plugins", "", "", "List plugin status"),
    command("/lsp", "", "[status]", "Show language server status"),
    command(
        "/bg-shell",
        "",
        "",
        "Move the running shell tool to the background",
    ),
    command(
        "/reset-shell",
        "",
        "",
        "Restore the session's initial shell environment",
    ),
    command(
        "/title",
        "",
        "[TITLE]",
        "Set the native title or remove the override",
    ),
    command("/star-session", "", "", "Toggle retention of this session"),
    command(
        "/compact",
        "",
        "[INSTRUCTIONS]",
        "Summarize the current context",
    ),
    command(
        "/clear",
        "/new",
        "",
        "Clear working context without deleting the session",
    ),
    command(
        "/rewind",
        "",
        "[PROMPT_ID]",
        "Select a prior prompt and restore conversation, todos and flags",
    ),
    command(
        "/refresh",
        "",
        "",
        "Refresh the editor's session controls and plans",
    ),
    command(
        "/daemon-reload",
        "/reload",
        "",
        "Reload the running daemon's configuration",
    ),
    command(
        "/export-session",
        "",
        "",
        "Save a private HTML transcript beside the session directories",
    ),
    command(
        "/feedback",
        "",
        "[TEXT]",
        "Review and send text-only feedback to Polytoken",
    ),
    command(
        "/license",
        "",
        "",
        "Open links to Polytoken's legal documents",
    ),
    command(
        "/theme",
        "/themes",
        "[NAME]",
        "Show how to change the editor or terminal theme",
    ),
    command(
        "/inputdebug",
        "",
        "",
        "Explain where to inspect keyboard input",
    ),
    command("/version", "", "", "Show adapter and daemon versions"),
    command(
        "/detach",
        "",
        "",
        "Detach this editor without stopping the daemon",
    ),
    command("/quit", "/exit", "", "Stop this Polytoken session"),
];

pub fn advertisement(state: &Value) -> acp::SessionUpdate {
    // ACP v1 exposes a hint, not a callback for editing the argument.
    let servers = state["mcp_servers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|server| server["server_name"].as_str())
        .filter(|name| settings_commands::safe_segment(name))
        .collect::<std::collections::BTreeSet<_>>();
    let mcp_hint = if servers.is_empty() || servers.iter().map(|s| s.len() + 3).sum::<usize>() > 90
    {
        "[SERVER [enable | disable]]".to_owned()
    } else {
        format!(
            "[{}] [enable | disable]",
            servers.into_iter().collect::<Vec<_>>().join(" | ")
        )
    };
    let commands = COMMANDS
        .iter()
        .flat_map(|spec| {
            let hint = if spec.name == "/mcp" {
                mcp_hint.as_str()
            } else {
                spec.hint
            };
            [spec.name, spec.alias]
                .into_iter()
                .filter(|name| !name.is_empty())
                .map(move |name| {
                    let mut entry = acp::AvailableCommand::new(&name[1..], spec.description);
                    if !hint.is_empty() {
                        entry = entry.input(acp::AvailableCommandInput::Unstructured(
                            acp::UnstructuredCommandInput::new(hint),
                        ));
                    }
                    entry
                })
        })
        .collect();
    acp::SessionUpdate::AvailableCommandsUpdate(acp::AvailableCommandsUpdate::new(commands))
}

/// Command output stays in the thread. These events represent authoritative
/// changes, including those initiated from another client.
pub fn notice(event: &Value) -> Option<(acp::NoticeSeverity, String)> {
    use acp::NoticeSeverity::{Error, Info, Warning};
    let text = match event["type"].as_str()? {
        "goal_driver_update" => {
            let transition = event["transition"].as_str()?.replace('_', " ");
            let summary = event["goal"]["summary"]
                .as_str()
                .or_else(|| event["proposed_summary"].as_str());
            let mut text = format!("Goal {transition}");
            if let Some(summary) = summary {
                text.push_str(&format!(": {summary}"));
            }
            if let Some(reason) = event["goal"]["terminal_reason"]["detail"].as_str() {
                text.push_str(&format!(" — {reason}"));
            }
            if transition == "blocked" {
                return Some((Warning, text));
            }
            text
        }
        "goal_control_failed" => {
            return Some((
                Error,
                format!("Goal change failed: {}", event["error"].as_str()?),
            ));
        }
        "model_switch" => {
            let model = event["to_model"].as_str()?;
            match event["to_reasoning_effort"].as_str() {
                Some(effort) => format!("Model: {model} · reasoning: {effort}"),
                None => format!("Model: {model}"),
            }
        }
        "facet_switch" => format!("Facet: {}", event["to_facet"].as_str()?),
        "permission_monitor_switch" => {
            format!("Permissions: {}", event["to_monitor"]["type"].as_str()?)
        }
        "model_options_changed" => format!(
            "Model options updated for {}",
            event["selection"]["model"].as_str()?
        ),
        "compaction_queued" => "Context compaction queued.".into(),
        "compaction_started" => "Compacting context…".into(),
        "compaction_complete" => "Context compacted.".into(),
        "compaction_retry" => format!(
            "Retrying context compaction ({}/{})",
            event["attempt"], event["max_attempts"]
        ),
        "compaction_cancelled" => "Compaction cancelled.".into(),
        "compaction_failed" | "compaction_discarded" => {
            return Some((
                Warning,
                format!(
                    "Compaction did not finish: {}",
                    event["reason"].as_str().unwrap_or("check Polytoken")
                ),
            ));
        }
        "reload_completed" => {
            if event["response"]["failed"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
            {
                return Some((
                    Warning,
                    "Some configuration sections failed to reload.".into(),
                ));
            }
            "Daemon configuration reloaded.".into()
        }
        "mcp_server_disabled" => format!("MCP disabled: {}", event["server_name"].as_str()?),
        "mcp_server_connected" => format!("MCP connected: {}", event["server_name"].as_str()?),
        _ => return None,
    };
    Some((Info, text))
}

fn find(name: &str) -> Option<&'static Spec> {
    COMMANDS
        .iter()
        .find(|spec| spec.name == name || !spec.alias.is_empty() && spec.alias == name)
}

// Accepted by the native parser but deliberately absent from the public menu.
const AUTO_HANDOFF: &str = "/adventurously-auto-approve-plan";

pub struct Invocation {
    pub name: &'static str,
    pub args: String,
}

impl Invocation {
    pub fn changes_model(&self) -> bool {
        matches!(self.name, "/model" | "/facet" | "/model-option") && !self.args.is_empty()
    }

    pub fn while_busy(&self) -> bool {
        match self.name {
            "/goal" => !matches!(self.args.split_whitespace().next(), Some("set" | "resume")),
            "/quit" | "/clear" | "/rewind" | "/reset-shell" => false,
            _ => !self.changes_model(),
        }
    }
}

pub fn parse(text: &str) -> Option<Invocation> {
    let (name, args) = text
        .trim()
        .split_once(char::is_whitespace)
        .unwrap_or((text.trim(), ""));
    let name = if name == AUTO_HANDOFF {
        AUTO_HANDOFF
    } else {
        find(name)?.name
    };
    Some(Invocation {
        name,
        args: args.trim().to_owned(),
    })
}

fn help(args: &str) -> Result<String> {
    let mut text = String::from("### Polytoken commands\n");
    let entries = if args.is_empty() {
        COMMANDS
    } else {
        let name = format!("/{}", args.trim_start_matches('/'));
        std::slice::from_ref(find(&name).ok_or(Error::UnknownCommand)?)
    };
    for spec in entries {
        text.push_str(&format!("\n- `{}", spec.name));
        if !spec.hint.is_empty() {
            text.push_str(&format!(" {}", spec.hint));
        }
        text.push('`');
        if !spec.alias.is_empty() {
            text.push_str(&format!(" (`{}`)", spec.alias));
        }
        text.push_str(&format!(" — {}", spec.description));
    }
    Ok(text)
}

fn confirmation(name: &str, args: &str) -> Option<String> {
    let action = match name {
        "/quit" => "Stop the daemon for this session, including for other attached clients?",
        "/reset-shell" => "Discard changes to this session's shell environment?",
        "/clear" => "Clear the working context of this Polytoken session?",
        "/goal" if args.split_whitespace().next() == Some("clear") => "Clear the current goal?",
        "/todo" if args.split_whitespace().any(|s| s == "delete") => {
            "Delete this todo from Polytoken?"
        }
        "/feedback" if !args.is_empty() => {
            "Send this feedback text to Polytoken's external reporting service? No logs or screenshots will be attached."
        }
        _ => return None,
    };
    Some(format!("{action}\n\n{name} {args}"))
}

async fn form(
    session: &crate::Session<'_>,
    message: &str,
    properties: Value,
    key: &str,
) -> Result<Option<String>> {
    if !session
        .capabilities
        .elicitation
        .as_ref()
        .is_some_and(|e| e.form.is_some())
    {
        return Err(Error::ConfirmationUnavailable);
    }
    let request: acp::CreateElicitationRequest = serde_json::from_value(json!({
        "sessionId":session.id, "mode":"form", "message":message,
        "requestedSchema":{"type":"object","properties":properties,"required":[key]}
    }))?;
    let client: &ConnectionTo<Client> = &session.client;
    let response = serde_json::to_value(client.send_request(request).block_task().await?)?;
    if response["action"] != "accept" {
        return Ok(None);
    }
    Ok(response["content"][key].as_str().map(str::to_owned))
}

async fn confirmed(session: &crate::Session<'_>, message: &str) -> Result<bool> {
    let selected = form(
        session,
        message,
        json!({"decision":{"type":"string","title":"Decision (required)",
        "oneOf":[{"const":"no","title":"Cancel"},{"const":"yes","title":"Confirm"}]}}),
        "decision",
    )
    .await?;
    Ok(selected.as_deref() == Some("yes"))
}

async fn rewind(session: &crate::Session<'_>, args: &str) -> Result<String> {
    let items = history::snapshot(session.daemon, session.id).await?;
    let choices: Vec<_> = items
        .iter()
        .rev()
        .filter_map(|item| {
            if item["type"] != "user" || (!item["kind"].is_null() && item["kind"] != "human") {
                return None;
            }
            let id = item["prompt_id"].as_str()?;
            let text: String = item["content"]
                .as_str()
                .unwrap_or("[image]")
                .chars()
                .take(100)
                .collect();
            Some(json!({"const":id,"title":format!("{text} · {id}")}))
        })
        .collect();
    if choices.is_empty() {
        return Err(Error::NoPrompts);
    }
    let target = if args.is_empty() {
        let Some(target) = form(
            session,
            "Choose the first prompt to discard.",
            json!({"target":{"type":"string","title":"Prompt (required)","oneOf":choices}}),
            "target",
        )
        .await?
        else {
            return Ok("Rewind cancelled.".into());
        };
        target
    } else {
        args.to_owned()
    };
    let row = choices
        .iter()
        .find(|v| v["const"] == target)
        .ok_or(Error::UnknownPrompt)?;
    let question = format!(
        "Discard this prompt and everything after it from the conversation, todos and flags? Files will not be restored.\n\n{}",
        row["title"].as_str().unwrap_or_default()
    );
    if !confirmed(session, &question).await? {
        return Ok("Rewind cancelled.".into());
    }
    commands::rewind(session.daemon, RewindTarget::Prompt(&target)).await?;
    Ok("Polytoken rewound. Reload this thread to refresh the editor transcript.".into())
}

async fn export(daemon: &Daemon, id: &str) -> Result<String> {
    let state = daemon.get("/state").await?;
    let dir = std::path::Path::new(
        state["session_dir"]
            .as_str()
            .ok_or(Error::MissingSessionDirectory)?,
    );
    if !dir.is_absolute() || dir.file_name().and_then(|s| s.to_str()) != Some(id) {
        return Err(Error::UnknownSessionDirectory);
    }
    let output = dir
        .parent()
        .ok_or(Error::MissingSessionsRoot)?
        .join(format!("export-{id}-{}.html", uuid::Uuid::new_v4()));
    let status = polytoken_core::cli_command()
        .args(["export-session", id, "--output-file"])
        .arg(&output)
        .stdin(std::process::Stdio::null())
        .output()
        .await?
        .status;
    if !status.success() {
        return Err(Error::ExportFailed);
    }
    Ok(format!("Exported to `{}`", output.display()))
}

pub async fn execute(session: &crate::Session<'_>, call: &Invocation) -> Result<Outcome> {
    let daemon = session.daemon;
    let name = call.name;
    let args = call.args.as_str();
    if !args.is_empty() && find(name).is_none_or(|s| s.hint.is_empty()) {
        return Err(Error::UnexpectedArguments { name: name.into() });
    }
    if let Some(question) = confirmation(name, args)
        && !confirmed(session, &question).await?
    {
        return Ok(Outcome::Message("Command cancelled.".into()));
    }
    let message = match name {
        "/help" => help(args)?,
        "/refresh" => "Refreshed session state and selectors.".into(),
        "/rewind" => rewind(session,args).await?,
        "/export-session" => export(daemon,session.id).await?,
        "/feedback" if args.is_empty() => "Use `/feedback TEXT` for a text-only report. For logs or screenshots, use `/feedback` in the Polytoken TUI.".into(),
        "/feedback" => commands::report_feedback(daemon, args).await?.into(),
        "/license" => "[License agreement](https://docs.polytoken.dev/legal/license-agreement/) · [Privacy policy](https://docs.polytoken.dev/legal/privacy-policy/) · [Open-source licenses](https://docs.polytoken.dev/legal/open-source-licenses/)".into(),
        "/theme" => "Polytoken themes affect the terminal only. Use Zed's theme selector for the editor, or `/theme` in the Polytoken TUI.".into(),
        "/inputdebug" => "The adapter receives submitted prompts, not keystrokes. Run `/inputdebug` in the Polytoken TUI to inspect terminal input.".into(),
        AUTO_HANDOFF => {
            let (_,state) = daemon.control(Method::POST,"/adventurous-handoff",None).await?;
            format!("Automatic plan handoff: {}",state["enabled"].as_bool().ok_or(Error::MissingHandoffState)?)
        }
        "/model"|"/model-option"|"/facet"|"/permissions"|"/mcp" => settings_commands::run(daemon,name,args).await?,
        "/fyi" if args=="close" => "Status notices and the title suffix are hidden. Use `/fyi open` to show them again.".into(),
        "/fyi" if args=="open" => inspect_commands::run(daemon,name,"").await?,
        "/subagents" => return Ok(Outcome::Subagents(daemon.get("/jobs").await?)),
        "/jobs" => return Ok(inspect_commands::jobs(daemon,args).await?),
        "/model-refs"|"/pins"|"/todo"|"/fyi"|"/lsp"|"/plugins"|"/version" => inspect_commands::run(daemon,name,args).await?,
        _ => return Ok(lifecycle::run(daemon,name,args).await?),
    };
    Ok(Outcome::Message(message))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn blocked_goal_reports_the_reason() {
        let (severity,text) = notice(&json!({"type":"goal_driver_update","transition":"blocked",
            "goal":{"summary":"Ship it","terminal_reason":{"kind":"blocked","detail":"Needs review"}}})).unwrap();
        assert_eq!(severity, acp::NoticeSeverity::Warning);
        assert_eq!(text, "Goal blocked: Ship it — Needs review");
    }

    #[test]
    fn exact_commands_and_aliases() {
        for spec in COMMANDS {
            assert_eq!(parse(spec.name).unwrap().name, spec.name);
            if !spec.alias.is_empty() {
                assert_eq!(parse(spec.alias).unwrap().name, spec.name);
            }
        }
        for ordinary in ["", "Please /quit", "/goalkeeper", "/home/me", "//clear"] {
            assert!(parse(ordinary).is_none());
        }
        assert_eq!(parse("/goal set do\nmore").unwrap().args, "set do\nmore");
        assert!(confirmation(parse("/exit").unwrap().name, "").is_some());
    }

    #[test]
    fn only_destructive_commands_and_external_feedback_require_confirmation() {
        for text in [
            "/mcp petal enable",
            "/mcp acp disable",
            "/permissions standard",
            "/permission autonomous",
            "/permissions bypass",
            "/permission bypass_plus",
            "/goal set build",
            "/goal resume",
            "/reload",
            "/export-session",
            AUTO_HANDOFF,
        ] {
            let call = parse(text).unwrap();
            assert!(confirmation(call.name, &call.args).is_none(), "{text}");
        }
        for text in [
            "/new",
            "/exit",
            "/reset-shell",
            "/goal clear",
            "/todos delete 1",
            "/feedback report",
        ] {
            let call = parse(text).unwrap();
            assert!(confirmation(call.name, &call.args).is_some(), "{text}");
        }
    }

    #[test]
    #[ignore = "requires polytoken on PATH"]
    fn advertised_commands_match_installed_polytoken() {
        let output = std::process::Command::new("polytoken")
            .args(["print", "slash-commands"])
            .output()
            .unwrap();
        assert!(output.status.success());
        let catalog: Value = serde_json::from_slice(&output.stdout).unwrap();
        let mut expected = vec![
            "/pins".to_owned(),
            "/subagents".to_owned(),
            "/model-refs".to_owned(),
        ];
        for command in catalog["commands"].as_array().unwrap() {
            expected.push(command["canonical"].as_str().unwrap().to_owned());
            expected.extend(
                command["aliases"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|a| a.as_str().unwrap().to_owned()),
            );
        }
        let wire = serde_json::to_value(advertisement(&Value::Null)).unwrap();
        let mut actual: Vec<_> = wire["availableCommands"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| format!("/{}", c["name"].as_str().unwrap()))
            .collect();
        actual.sort();
        expected.sort();
        assert_eq!(actual, expected);
    }
}
