mod activity;
mod compaction;
mod config;
mod daemon;
mod decisions;
mod edits;
mod history;
mod inspect_commands;
mod lifecycle;
mod mcp;
mod permissions;
mod petal;
mod petal_journal;
mod plans;
mod presentation;
mod questions;
mod retries;
mod settings_commands;
mod slash;
mod snapshot;
mod tools;

use agent_client_protocol::{
    Agent, Client, Error, Stdio,
    schema::ProtocolVersion,
    v1::{ConnectionTo, schema as acp},
};
use anyhow::{Context, Result, bail, ensure};
use daemon::{Daemon, Launch};
use eventsource_stream::Eventsource;
use futures::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};
use tokio::{
    sync::{Mutex, mpsc},
    task::JoinSet,
};

type Reply = agent_client_protocol::v1::Responder<acp::PromptResponse>;

enum Command {
    Prompt(Value, Box<Reply>),
    Slash(slash::Invocation, Box<Reply>),
    Cancel,
}

fn prompt_body(blocks: Vec<acp::ContentBlock>) -> Result<Value> {
    let mut text = String::new();
    let mut images = Vec::new();
    for block in blocks {
        match block {
            acp::ContentBlock::Text(part) => text.push_str(&part.text),
            acp::ContentBlock::ResourceLink(link) => text.push_str(&link.uri),
            acp::ContentBlock::Image(image) => {
                ensure!(
                    matches!(
                        image.mime_type.as_str(),
                        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                    ) && !image.data.is_empty(),
                    "Expected an inline PNG, JPEG, GIF or WebP image"
                );
                images.push(json!({"media_type":image.mime_type, "data":image.data}));
            }
            _ => bail!("Unsupported prompt content"),
        }
    }
    ensure!(
        !text.trim().is_empty() || !images.is_empty(),
        "Empty prompt"
    );
    Ok(json!({"content":text, "images":images}))
}

struct Session<'a> {
    id: &'a str,
    client: ConnectionTo<Client>,
    daemon: &'a Daemon,
    capabilities: &'a acp::ClientCapabilities,
}

/// Zed uses the parent's subagent label on the card, but reads the opened
/// thread's title from the child's own session info. Announce the child first.
fn send_activity(
    client: &ConnectionTo<Client>,
    notification: acp::SessionNotification,
) -> Result<()> {
    let child_title = match &notification.update {
        acp::SessionUpdate::SubagentUpdate(child) => match &child.title {
            agent_client_protocol::schema::MaybeUndefined::Value(title) => {
                Some((child.session_id.clone(), title.clone()))
            }
            _ => None,
        },
        _ => None,
    };
    client.send_notification(notification)?;
    if let Some((id, title)) = child_title {
        client.send_notification(acp::SessionNotification::new(
            id,
            acp::SessionUpdate::SessionInfoUpdate(acp::SessionInfoUpdate::new().title(title)),
        ))?;
    }
    Ok(())
}

async fn ask(
    client: ConnectionTo<Client>,
    session: String,
    event: Value,
    forms: bool,
) -> Result<Value> {
    if matches!(
        event["interrogative_type"].as_str(),
        Some("permission" | "capability")
    ) {
        let request = permissions::request(&session, &event)?;
        let response = client.send_request(request).block_task().await?;
        return permissions::answer(&event, response);
    }
    ensure!(forms, "Editor does not support forms");
    let decision = matches!(
        event["interrogative_type"].as_str(),
        Some("goal_proposal" | "plan_handoff")
    );
    let params = if decision {
        decisions::form(&session, &event)
    } else {
        questions::form(&session, &event)
    }
    .context("Unsupported form")?;
    let request = serde_json::from_value::<acp::CreateElicitationRequest>(params)?;
    let response = serde_json::to_value(client.send_request(request).block_task().await?)?;
    if decision {
        decisions::answer(&event, &response)
    } else {
        questions::answer(&event, &response)
    }
}

#[derive(Default)]
struct DisplayState {
    commands_sent: bool,
    plans: plans::Plans,
    last_summary: Option<String>,
    title: Option<String>,
    usage: Option<acp::UsageUpdate>,
    update_count: Option<usize>,
    hide_updates: bool,
}

impl Session<'_> {
    async fn refresh_state(
        &self,
        activity: &mut activity::Activity,
        display: &mut DisplayState,
    ) -> Result<()> {
        let Ok(state) = self.daemon.get("/state").await else {
            if !display.commands_sent {
                self.notify(slash::advertisement(&Value::Null))?;
            }
            return Ok(());
        };
        if !display.commands_sent {
            self.notify(slash::advertisement(&state))?;
            display.commands_sent = true;
        }
        activity.update_cwd(&state);
        if display.update_count.is_none() {
            for wait in retries::active(&state) {
                self.status("active_backoff", acp::NoticeSeverity::Warning, wait)?;
            }
        }
        display.last_summary = state["latest_compaction_summary"]
            .as_str()
            .map(str::to_owned);
        let usage = presentation::usage(&state);
        if display.usage != usage {
            if let Some(snapshot) = usage.as_ref() {
                self.notify(acp::SessionUpdate::UsageUpdate(snapshot.clone()))?;
            }
            display.usage = usage;
        }
        let prefs = *self.daemon.display.borrow();
        display.plans.panel = prefs.panel;
        for update in display.plans.sync(&state, self.capabilities.plan.is_some()) {
            self.client
                .send_notification(acp::SessionNotification::new(self.id.to_owned(), update))?;
        }
        let updates = state["conversation_updates"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        // Seed from the existing ledger without re-announcing history. One
        // invalidation can cover several updates, including identical text.
        if let Some(previous) = display.update_count.replace(updates.len())
            && !display.hide_updates
            && let Some(fresh) = updates.get(previous..)
            && self.show_notice("conversation_update", &acp::NoticeSeverity::Info)
        {
            for text in fresh.iter().filter_map(|entry| entry["text"].as_str()) {
                self.client
                    .send_notification(acp::SessionNotification::new(
                        self.id.to_owned(),
                        acp::SessionUpdate::Notice(acp::Notice::new(
                            acp::NoticeSeverity::Info,
                            text.to_owned(),
                        )),
                    ))?;
            }
        }
        let latest =
            if display.hide_updates || prefs.status_display == config::StatusDisplay::Inline {
                state["session_title"].as_str().map(str::to_owned)
            } else {
                presentation::session_title(&state)
            };
        if latest != display.title {
            self.client
                .send_notification(acp::SessionNotification::new(
                    self.id.to_owned(),
                    acp::SessionUpdate::SessionInfoUpdate(
                        acp::SessionInfoUpdate::new().title(latest.clone()),
                    ),
                ))?;
            display.title = latest;
        }
        Ok(())
    }

    fn message(&self, text: &str) -> Result<()> {
        let update = acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(text.into()));
        self.client
            .send_notification(acp::SessionNotification::new(self.id.to_owned(), update))?;
        Ok(())
    }

    fn notify(&self, update: acp::SessionUpdate) -> Result<()> {
        self.client
            .send_notification(acp::SessionNotification::new(self.id.to_owned(), update))?;
        Ok(())
    }

    fn show_notice(&self, kind: &str, severity: &acp::NoticeSeverity) -> bool {
        self.capabilities
            .session
            .as_ref()
            .is_some_and(|s| s.notices.is_some())
            && self
                .daemon
                .display
                .borrow()
                .notifications
                .allows(kind, severity)
    }

    fn status(&self, kind: &str, severity: acp::NoticeSeverity, text: String) -> Result<()> {
        if self.show_notice(kind, &severity) {
            self.notify(acp::SessionUpdate::Notice(acp::Notice::new(severity, text)))
        } else {
            self.message(&format!("\n\n{text}\n\n"))
        }
    }

    async fn refresh_config(&self) -> Result<()> {
        let options = config::options(self.daemon).await?;
        self.notify(acp::SessionUpdate::ConfigOptionUpdate(
            acp::ConfigOptionUpdate::new(options),
        ))
    }

    async fn submit(&self, body: Value) -> Result<String> {
        let accepted = self.daemon.post("/prompt", body).await?;
        ensure!(accepted["session_id"] == self.id, "Wrong daemon session");
        ensure!(
            accepted["queued_item"].is_null(),
            "Another client started a turn; prompt queued. Check Polytoken before retrying."
        );
        Ok(accepted["prompt_id"]
            .as_str()
            .context("Missing prompt ID")?
            .to_owned())
    }

    // Keep one subscription across turns: a worker may finish after its parent.
    async fn run(
        &self,
        events: reqwest::Response,
        mut commands: mpsc::Receiver<Command>,
        replayed_children: history::Children,
    ) -> Result<()> {
        let mut stream = events.bytes_stream().eventsource();
        let mut prompt: Option<String> = None;
        let mut reply: Option<Reply> = None;
        let mut activity = activity::Activity::new(&self.daemon.root);
        activity.seed_children(self.id, replayed_children.native);
        activity.petal = replayed_children.petal;
        let mut display = DisplayState::default();
        let mut preferences = self.daemon.display.subscribe();
        let mut journal = JoinSet::new();
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(300));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        self.refresh_state(&mut activity, &mut display).await?;
        let mut cancelling = false;
        let mut forms = JoinSet::new();
        // Keep processing the daemon stream while a command waits for a form.
        let mut local = FuturesUnordered::new();
        let mut local_reply: Option<Box<Reply>> = None;
        let mut pending = std::collections::HashMap::<String, tokio::task::AbortHandle>::new();
        let compactions = self
            .capabilities
            .session
            .as_ref()
            .is_some_and(|s| s.compaction.is_some());
        loop {
            let automatic =
                preferences.borrow().petal_monitoring == config::PetalMonitoring::Automatic;
            let frame = tokio::select! {
                _ = tick.tick(), if automatic && journal.is_empty() && activity.petal.monitoring() => {
                    let pending = activity.petal.pending();
                    let root = self.daemon.root.clone();
                    let parent = self.id.to_owned();
                    journal.spawn_blocking(move || petal_journal::poll(&root, &parent, pending));
                    continue;
                }
                Some(result) = journal.join_next(), if !journal.is_empty() => {
                    if automatic {
                        let display = preferences.borrow().subagent_display;
                        match result {
                            Ok(batch) => for update in activity.petal.apply_journal(self.id, batch, display) {
                                send_activity(&self.client, serde_json::from_value(update)?)?;
                            },
                            Err(_) => activity.petal.stop_monitoring(),
                        }
                    }
                    continue;
                }
                Ok(()) = preferences.changed() => {
                    self.refresh_state(&mut activity, &mut display).await?;
                    continue;
                }
                command = commands.recv() => {
                    match command {
                        None => return Ok(()),
                        Some(Command::Slash(call, responder)) => {
                            if local_reply.is_some() || (reply.is_some() && !call.while_busy()) {
                                responder.respond_with_error(Error::invalid_params().data("Wait for the current operation to finish"))?;
                            } else {
                                local_reply = Some(responder);
                                local.push(async move {
                                    let result = slash::execute(self,&call).await;
                                    (call,result)
                                });
                            }
                        }
                        Some(Command::Prompt(_, responder)) if reply.is_some() || local_reply.is_some() => {
                            responder.respond_with_error(Error::invalid_params().data("Already prompting"))?;
                        }
                        Some(Command::Prompt(body, responder)) => match self.submit(body).await {
                            Ok(id) => {
                                prompt = Some(id);
                                reply = Some(*responder);
                                cancelling = false;
                            }
                            Err(err) => responder.respond_with_error(error(err))?,
                        },
                        Some(Command::Cancel) => if let Some(responder) = local_reply.take() {
                            local.clear();
                            responder.respond(acp::PromptResponse::new(acp::StopReason::Cancelled))?;
                        } else if let Some(id) = &prompt && !cancelling {
                            forms.abort_all();
                            pending.clear();
                            self.daemon.post("/turn/cancel", json!({"prompt_id":id})).await?;
                            cancelling = true;
                        },
                    }
                    continue;
                }
                Some((call,result)) = local.next(), if !local.is_empty() => {
                    let responder = local_reply.take().context("Missing command responder")?;
                    let outcome = result.unwrap_or_else(|err| slash::Outcome::Message(format!("{}: {err:#}",call.name)));
                    match outcome {
                        slash::Outcome::Subagents(jobs) => {
                            let update = inspect_commands::subagents(self.id, activity.handles(self.id), &jobs, self.capabilities.subagents.is_some(), &activity.petal);
                            self.notify(serde_json::from_value(update)?)?;
                            responder.respond(acp::PromptResponse::new(acp::StopReason::EndTurn))?;
                        }
                        slash::Outcome::Image {text, block} => {
                            self.message(&text)?;
                            if self.daemon.display.borrow().image_previews == config::ImagePreviews::On {
                                self.notify(acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(*block)))?;
                            }
                            responder.respond(acp::PromptResponse::new(acp::StopReason::EndTurn))?;
                        }
                        slash::Outcome::Prompt {message,text} => {
                            self.message(&format!("{message}\n\n"))?;
                            match self.submit(json!({"content":text})).await {
                                Ok(id) => {
                                    prompt = Some(id);
                                    reply = Some(*responder);
                                    cancelling = false;
                                }
                                Err(err) => {
                                    self.message(&format!("Goal changed, but the prompt could not be confirmed: {err}. Check `/goal` before retrying."))?;
                                    responder.respond(acp::PromptResponse::new(acp::StopReason::EndTurn))?;
                                }
                            }
                        }
                        slash::Outcome::Detach(message) => {
                            self.message(&message)?;
                            responder.respond(acp::PromptResponse::new(acp::StopReason::EndTurn))?;
                            if let Some(active) = reply.take() {
                                active.respond(acp::PromptResponse::new(acp::StopReason::Cancelled))?;
                            }
                            return Ok(());
                        }
                        slash::Outcome::Message(text) => {
                            if call.name == "/fyi" && matches!(call.args.as_str(), ""|"open"|"close") {
                                display.hide_updates = call.args=="close";
                            }
                            if call.name == "/refresh" {
                                display.plans = plans::Plans::default();
                                display.title = None;
                                display.commands_sent = false;
                                if let Err(err) = self.refresh_config().await {
                                    self.message(&format!("Could not refresh selectors: {err}\n\n"))?;
                                }
                            }
                            if matches!(call.name,"/fyi"|"/refresh"|"/title"|"/rewind"|"/clear"|"/todo") {
                                self.refresh_state(&mut activity,&mut display).await?;
                            }
                            self.message(&text)?;
                            responder.respond(acp::PromptResponse::new(acp::StopReason::EndTurn))?;
                        }
                    }
                    continue;
                }
                Some(response) = forms.join_next(), if !forms.is_empty() => {
                    let Ok((id, reply)) = response else { continue };
                    if pending.remove(&id).is_some() {
                        let path = format!("/interrogative/{id}/respond");
                        match reply {
                            Ok(body) => if self.daemon.post(&path, body).await.is_err() {
                                self.message("\n[Could not confirm the answer. Check the Polytoken TUI.]\n")?;
                            },
                            Err(_) => self.message("\n[Answer the request in the Polytoken TUI.]\n")?,
                        }
                    }
                    continue;
                }
                frame = stream.next() => frame.context("Disconnected; check the TUI before retrying")??,
            };
            let envelope: Value = serde_json::from_str(&frame.data)?;
            ensure!(envelope["session_id"] == self.id, "Wrong session stream");
            let event = &envelope["event"];
            let kind = event["type"].as_str().context("Missing event type")?;
            ensure!(
                kind != "stream_discontinuity",
                "Lost daemon events; check the TUI"
            );
            let child = !event["subagent_handle"].is_null();
            if !child
                && matches!(
                    kind,
                    "facet_switch"
                        | "model_switch"
                        | "model_options_changed"
                        | "daemon_catalog_changed"
                )
                && let Ok(options) = config::options(self.daemon).await
            {
                self.client
                    .send_notification(acp::SessionNotification::new(
                        self.id.to_owned(),
                        acp::SessionUpdate::ConfigOptionUpdate(acp::ConfigOptionUpdate::new(
                            options,
                        )),
                    ))?;
            }
            if !child && kind == "reload_completed" {
                display.commands_sent = false;
            }
            if !display.commands_sent
                || display.plans.needs_refresh(event)
                || !child
                    && matches!(
                        kind,
                        "context_cleared"
                            | "session_rewound"
                            | "session_title_changed"
                            | "model_switch"
                            | "facet_switch"
                            | "turn_outcome_v1"
                            | "session_idle"
                            | "compaction_complete"
                    )
                || kind == "session_state_changed"
                    && event["domains"].as_array().is_some_and(|domains| {
                        domains
                            .iter()
                            .any(|v| v == "cwd" || v == "conversation_updates")
                    })
            {
                self.refresh_state(&mut activity, &mut display).await?;
            }
            // A notification can wake the parent with a new prompt ID after the
            // editor's turn ends. Visibility is session-wide; only the matching
            // turn can resolve the editor's outstanding request.
            let current = prompt.is_some() && event["prompt_id"].as_str() == prompt.as_deref();
            activity.display = *self.daemon.display.borrow();
            for update in activity.updates(self.id, self.capabilities.subagents.is_some(), event) {
                send_activity(&self.client, serde_json::from_value(update)?)?;
            }
            if compactions && let Some(mut update) = compaction::update(event) {
                if let Some(handle) = event["subagent_handle"].as_str() {
                    if self.capabilities.subagents.is_some() {
                        self.client
                            .send_notification(acp::SessionNotification::new(
                                activity::child_id(self.id, handle),
                                update,
                            ))?;
                    }
                } else {
                    if kind == "compaction_complete"
                        && event["summary_length"].as_u64().is_some_and(|n| n > 0)
                        && let Some(summary) = display.last_summary.as_ref()
                        && let acp::SessionUpdate::CompactionUpdate(detail) = &mut update
                    {
                        detail.summary =
                            agent_client_protocol::schema::MaybeUndefined::Value(vec![
                                summary.clone().into(),
                            ]);
                    }
                    self.notify(update)?;
                }
            } else if let Some((severity, text)) = retries::notice(event) {
                self.status(kind, severity, text)?;
            } else if !child && let Some((severity, text)) = slash::notice(event) {
                self.status(kind, severity, text)?;
            }
            match kind {
                "notifications_drained" if !child && !current && prompt.is_none() => {
                    if self.show_notice(kind, &acp::NoticeSeverity::Info) {
                        self.client
                            .send_notification(acp::SessionNotification::new(
                                self.id.to_owned(),
                                acp::SessionUpdate::Notice(acp::Notice::new(
                                    acp::NoticeSeverity::Info,
                                    "Polytoken is following up on background activity.",
                                )),
                            ))?;
                    } else {
                        self.message("\n\n**Background follow-up**\n\n")?;
                    }
                }
                "content_block_delta" if !child && event["delta"]["type"] == "text" => {
                    self.message(
                        event["delta"]["text"]
                            .as_str()
                            .context("Invalid text delta")?,
                    )?;
                }
                "interrogative_withdrawn" => {
                    if let Some(handle) =
                        pending.remove(event["interrogative_id"].as_str().unwrap_or_default())
                    {
                        handle.abort();
                    }
                }
                "ask_user_question" | "interrogative" if !cancelling => {
                    if !child
                        && self.capabilities.plan.is_some()
                        && let Some(update) = display.plans.review(&event["plan_handoff"])
                    {
                        self.client
                            .send_notification(acp::SessionNotification::new(
                                self.id.to_owned(),
                                update,
                            ))?;
                    }
                    let id = event["interrogative_id"]
                        .as_str()
                        .context("Missing question ID")?;
                    ensure!(
                        !id.is_empty() && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'),
                        "Invalid question ID"
                    );
                    let supports_forms = self
                        .capabilities
                        .elicitation
                        .as_ref()
                        .is_some_and(|e| e.form.is_some());
                    if !pending.contains_key(id) {
                        let reply = ask(
                            self.client.clone(),
                            self.id.to_owned(),
                            event.clone(),
                            supports_forms,
                        );
                        let key = id.to_owned();
                        let task = forms.spawn(async move { (key, reply.await) });
                        pending.insert(id.to_owned(), task);
                    }
                }
                "turn_outcome_v1" if !child && current => {
                    let result =
                        match event["outcome"].as_str() {
                            Some("completed") => Ok(acp::StopReason::EndTurn),
                            Some("cancelled") => Ok(acp::StopReason::Cancelled),
                            _ => Err(Error::internal_error()
                                .data("Turn failed; inspect the Polytoken TUI")),
                        };
                    prompt = None;
                    cancelling = false;
                    reply
                        .take()
                        .context("Missing prompt responder")?
                        .respond_with_result(result.map(acp::PromptResponse::new))?;
                }
                _ => {}
            }
        }
    }
}

fn error(err: anyhow::Error) -> Error {
    Error::internal_error().data(format!("{err:#}"))
}

struct Attachment {
    root: PathBuf,
    daemon: Arc<Daemon>,
    tx: mpsc::Sender<Command>,
}

struct Bridge {
    launch: Launch,
    capabilities: OnceLock<acp::ClientCapabilities>,
    sessions: Mutex<HashMap<String, Attachment>>,
}

enum Open<'a> {
    New,
    Load(&'a str),
    Resume(&'a str),
}

impl Bridge {
    async fn open(
        self: &Arc<Self>,
        cwd: &Path,
        mode: Open<'_>,
        servers: Vec<acp::McpServer>,
        client: ConnectionTo<Client>,
    ) -> Result<(String, Vec<acp::SessionConfigOption>)> {
        let caps = self
            .capabilities
            .get()
            .context("Initialize before opening a session")?;
        ensure!(cwd.is_absolute(), "Project root must be absolute");
        let root = cwd.canonicalize()?;
        let requested = match mode {
            Open::New => None,
            Open::Load(id) | Open::Resume(id) => Some(id),
        };
        if let Some(id) = requested {
            let existing = {
                let sessions = self.sessions.lock().await;
                sessions.get(id).map(|s| (s.root.clone(), s.daemon.clone()))
            };
            if let Some((path, daemon)) = existing {
                ensure!(root == path, "Session belongs to another project");
                if matches!(mode, Open::Load(_)) {
                    history::replay(&daemon, id, &client, caps).await?;
                }
                return Ok((id.to_owned(), config::options(&daemon).await?));
            }
        }
        let (id, daemon, events) = self.launch.connect(cwd, requested, servers).await?;
        let options = config::options(&daemon)
            .await
            .with_context(|| format!("Failed to load selectors for {id}"))?;
        let children = if matches!(mode, Open::Load(_)) {
            history::replay(&daemon, &id, &client, caps).await?
        } else {
            history::Children::default()
        };
        let (tx, rx) = mpsc::channel(8);
        let daemon = Arc::new(daemon);
        {
            let mut sessions = self.sessions.lock().await;
            ensure!(!sessions.contains_key(&id), "Session already attached");
            sessions.insert(
                id.clone(),
                Attachment {
                    root,
                    daemon: daemon.clone(),
                    tx,
                },
            );
        }
        let bridge = self.clone();
        let connection = client.clone();
        let session_id = id.clone();
        let capabilities = caps.clone();
        client.spawn(async move {
            let result = Session {
                id: &session_id,
                client: connection,
                daemon: &daemon,
                capabilities: &capabilities,
            }
            .run(events, rx, children)
            .await;
            bridge.sessions.lock().await.remove(&session_id);
            if result.is_err() {
                eprintln!(
                    "Polytoken session {session_id} disconnected. Check its state before retrying."
                );
            }
            Ok(())
        })?;
        Ok((id, options))
    }

    async fn sender(&self, id: &str) -> Option<mpsc::Sender<Command>> {
        self.sessions.lock().await.get(id).map(|s| s.tx.clone())
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    if std::env::args().skip(1).eq(["--print-petal-config"]) {
        return petal::print_config().await;
    }
    if std::env::args().nth(1).as_deref() == Some("--mcp-bridge") {
        return mcp::run(std::env::args().skip(2).collect()).await;
    }
    let bridge = Arc::new(Bridge {
        launch: Launch::parse(std::env::args().skip(1))?,
        capabilities: OnceLock::new(),
        sessions: Mutex::default(),
    });
    let init = bridge.clone();
    let list = bridge.clone();
    let new = bridge.clone();
    let load = bridge.clone();
    let resume = bridge.clone();
    let configure = bridge.clone();
    let run = bridge.clone();
    Agent
        .v1()
        .name("polytoken-attach-acp")
        .on_receive_request(
            async move |req: acp::InitializeRequest, responder, _| {
                let _ = init.capabilities.set(req.client_capabilities);
                responder.respond(
                    acp::InitializeResponse::new(ProtocolVersion::V1).agent_capabilities(
                        acp::AgentCapabilities::new()
                            .load_session(true)
                            .session_capabilities(
                                acp::SessionCapabilities::new()
                                    .list(acp::SessionListCapabilities::new())
                                    .resume(acp::SessionResumeCapabilities::new()),
                            )
                            .prompt_capabilities(acp::PromptCapabilities::new().image(true)),
                    ),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: acp::NewSessionRequest, responder, client| {
                responder.respond_with_result(
                    new.open(&req.cwd, Open::New, req.mcp_servers, client)
                        .await
                        .map(|(id, options)| {
                            acp::NewSessionResponse::new(id).config_options(options)
                        })
                        .map_err(error),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: acp::ListSessionsRequest, responder, _| {
                responder.respond_with_result(list.launch.list(req).await.map_err(error))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: acp::LoadSessionRequest, responder, client| {
                responder.respond_with_result(
                    load.open(
                        &req.cwd,
                        Open::Load(&req.session_id.0),
                        req.mcp_servers,
                        client,
                    )
                    .await
                    .map(|(_, options)| acp::LoadSessionResponse::new().config_options(options))
                    .map_err(error),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: acp::ResumeSessionRequest, responder, client| {
                responder.respond_with_result(
                    resume
                        .open(
                            &req.cwd,
                            Open::Resume(&req.session_id.0),
                            req.mcp_servers,
                            client,
                        )
                        .await
                        .map(|(_, options)| {
                            acp::ResumeSessionResponse::new().config_options(options)
                        })
                        .map_err(error),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: acp::SetSessionConfigOptionRequest, responder, _| {
                let daemon = configure
                    .sessions
                    .lock()
                    .await
                    .get(req.session_id.0.as_ref())
                    .map(|s| s.daemon.clone());
                let Some(daemon) = daemon else {
                    return responder.respond_with_error(Error::invalid_params());
                };
                responder.respond_with_result(
                    config::set(&daemon, req)
                        .await
                        .map(acp::SetSessionConfigOptionResponse::new)
                        .map_err(error),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: acp::PromptRequest, responder, _| {
                let Some(tx) = run.sender(&req.session_id.0).await else {
                    return responder.respond_with_error(Error::invalid_params());
                };
                let command = if let [acp::ContentBlock::Text(text)] = req.prompt.as_slice()
                    && let Some(command) = slash::parse(&text.text)
                {
                    Command::Slash(command, Box::new(responder))
                } else {
                    match prompt_body(req.prompt) {
                        Ok(body) => Command::Prompt(body, Box::new(responder)),
                        Err(err) => {
                            return responder
                                .respond_with_error(Error::invalid_params().data(err.to_string()));
                        }
                    }
                };
                if let Err(err) = tx.try_send(command)
                    && let Command::Prompt(_, responder) | Command::Slash(_, responder) =
                        err.into_inner()
                {
                    return responder
                        .respond_with_error(Error::internal_error().data("Session unavailable"));
                }
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |req: acp::CancelNotification, _| {
                let tx = bridge.sender(&req.session_id.0).await;
                if let Some(tx) = tx {
                    tx.send(Command::Cancel)
                        .await
                        .map_err(|_| Error::internal_error())?;
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_to(Stdio::new())
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_images_preserve_order_with_or_without_text() {
        let image = |mime: &str, data: &str| -> acp::ContentBlock {
            serde_json::from_value(json!({"type":"image","mimeType":mime,"data":data})).unwrap()
        };
        let png = image("image/png", "YWJj");
        assert_eq!(
            prompt_body(vec![png.clone()]).unwrap(),
            json!({"content":"","images":[{"media_type":"image/png","data":"YWJj"}]})
        );
        assert_eq!(
            prompt_body(vec!["Compare".into(), png, image("image/webp", "ZA==")]).unwrap(),
            json!({"content":"Compare","images":[{"media_type":"image/png","data":"YWJj"},{"media_type":"image/webp","data":"ZA=="}]})
        );
        assert!(prompt_body(vec![image("image/svg+xml", "YWJj")]).is_err());
        assert!(prompt_body(vec![image("image/png", "")]).is_err());
    }
}
