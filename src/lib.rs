mod activity;
mod compaction;
mod config;
mod daemon;
use polytoken_core::{PromptId, decisions};
mod history;
mod lifecycle;
mod mcp;
mod permissions;
mod petal;
mod plans;
mod presentation;
mod project_memory;
use polytoken_core::questions;
mod retries;
mod slash;
mod snapshot;
mod tools;
mod wrapper;

pub use wrapper::{Error as PetalError, run as run_petal};
pub use {
    config::Error as ConfigError, daemon::Error as LaunchError, history::Error as HistoryError,
    mcp::Error as McpError, permissions::Error as PermissionError,
    petal::Error as PetalConfigError, project_memory::Error as ProjectMemoryError,
};

use agent_client_protocol::{
    Agent, Client, Error, Stdio,
    schema::ProtocolVersion,
    v1::{ConnectionTo, schema as acp},
};
use daemon::{Daemon, Launch};
use eventsource_stream::Eventsource;
use futures::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use slash::{inspect, settings};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};
use tokio::{
    sync::{Mutex, mpsc},
    task::JoinSet,
};

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum AdapterError {
    #[error(transparent)]
    Protocol(#[from] Error),
    #[error(transparent)]
    Core(#[from] polytoken_core::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Launch(#[from] LaunchError),
    #[error(transparent)]
    History(#[from] HistoryError),
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error(transparent)]
    Permission(#[from] PermissionError),
    #[error(transparent)]
    Decision(#[from] decisions::Error),
    #[error(transparent)]
    Question(#[from] questions::Error),
    #[error(transparent)]
    Mcp(#[from] McpError),
    #[error(transparent)]
    Petal(#[from] PetalConfigError),
    #[error("Cannot resolve project root: {0}")]
    ProjectRoot(#[from] std::io::Error),
    #[error("Expected an inline PNG, JPEG, GIF or WebP image")]
    InvalidImage,
    #[error("Unsupported prompt content")]
    UnsupportedContent,
    #[error("Empty prompt")]
    EmptyPrompt,
    #[error("Editor does not support forms")]
    FormsUnavailable,
    #[error("Unsupported form")]
    UnsupportedForm,
    #[error("Wrong daemon session")]
    SessionMismatch,
    #[error("Another client started a turn; prompt queued. Check Polytoken before retrying.")]
    PromptQueued,
    #[error("Missing prompt ID")]
    MissingPromptId,
    #[error("Missing queued operation")]
    MissingOperation,
    #[error("Missing command responder")]
    MissingCommandResponder,
    #[error("Missing prompt responder")]
    MissingPromptResponder,
    #[error("Disconnected; check the TUI before retrying")]
    Disconnected,
    #[error("Daemon event stream failed: {0}")]
    Stream(#[from] eventsource_stream::EventStreamError<reqwest::Error>),
    #[error("Wrong session stream")]
    WrongStream,
    #[error("Missing event type")]
    MissingEventType,
    #[error("Lost daemon events; check the TUI")]
    Discontinuity,
    #[error("Invalid text delta")]
    InvalidTextDelta,
    #[error("Missing question ID")]
    MissingQuestionId,
    #[error("Invalid question ID")]
    InvalidQuestionId,
    #[error("Initialize before opening a session")]
    NotInitialized,
    #[error("Project root must be absolute")]
    RelativeProjectRoot,
    #[error("Session belongs to another project")]
    ProjectMismatch,
    #[error("Failed to load selectors for {id}: {source}")]
    Selectors {
        id: String,
        #[source]
        source: ConfigError,
    },
    #[error("Session already attached")]
    AlreadyAttached,
}

type Result<T, E = AdapterError> = std::result::Result<T, E>;
type Reply = agent_client_protocol::v1::Responder<acp::PromptResponse>;

const QUEUE_LIMIT: usize = 8;

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcNotification,
)]
#[notification(method = "_albedo/background_turn")]
#[serde(rename_all = "camelCase")]
struct BackgroundTurn {
    session_id: String,
    turn_id: String,
    #[serde(flatten)]
    state: BackgroundState,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum BackgroundState {
    Running,
    Attached,
    Text { text: String },
    Completed,
    Failed,
    Cancelled,
}

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcNotification,
)]
#[notification(method = "_albedo/cancel_background_turn")]
#[serde(rename_all = "camelCase")]
struct CancelBackgroundTurn {
    session_id: String,
    turn_id: String,
}

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_session/steering", response = SteeringOutcome)]
#[serde(rename_all = "camelCase")]
struct SteeringRequest {
    session_id: String,
    prompt: Vec<acp::ContentBlock>,
}

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcResponse,
)]
#[serde(tag = "outcome", rename_all = "camelCase")]
enum SteeringOutcome {
    Injected,
    PromptRequired,
}

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_albedo/steering_supported", response = Value)]
#[serde(rename_all = "camelCase")]
struct SteeringSupportedRequest {
    session_id: String,
}

fn steering_capability() -> acp::Meta {
    serde_json::Map::from_iter([("steering".into(), json!({"supported": true}))])
}

type SteeringReply = agent_client_protocol::v1::Responder<SteeringOutcome>;

struct Turn {
    id: PromptId,
    reply: Box<Reply>,
}

type ConfigReply = agent_client_protocol::v1::Responder<acp::SetSessionConfigOptionResponse>;

enum Queued {
    Prompt {
        body: Value,
        reply: Box<Reply>,
        goal_changed: bool,
        continue_active: bool,
    },
    Switch(slash::Invocation, Box<Reply>),
    Config(acp::SetSessionConfigOptionRequest, Box<ConfigReply>),
}

impl Queued {
    fn reject(self, err: Error) -> Result<(), Error> {
        match self {
            Self::Prompt { reply, .. } | Self::Switch(_, reply) => reply.respond_with_error(err),
            Self::Config(_, reply) => reply.respond_with_error(err),
        }
    }

    fn cancel(self) -> Result<()> {
        match self {
            Self::Prompt { reply, .. } | Self::Switch(_, reply) => {
                reply.respond(acp::PromptResponse::new(acp::StopReason::Cancelled))?;
            }
            Self::Config(_, reply) => reply.respond_with_error(Error::request_cancelled())?,
        }
        Ok(())
    }
}

enum Command {
    Enqueue(Queued),
    Slash(slash::Invocation, Box<Reply>),
    Steer(Value, Box<SteeringReply>),
    Cancel,
    CancelBackground(PromptId),
}

impl Command {
    fn send(self, tx: &mpsc::Sender<Self>) -> Result<(), Error> {
        let Err(rejected) = tx.try_send(self) else {
            return Ok(());
        };
        let err = Error::internal_error().data("Session unavailable");
        match rejected.into_inner() {
            Self::Enqueue(item) => item.reject(err),
            Self::Slash(_, reply) => reply.respond_with_error(err),
            Self::Steer(_, reply) => reply.respond_with_error(err),
            Self::Cancel | Self::CancelBackground(_) => Err(err),
        }
    }
}

fn prompt_body(blocks: Vec<acp::ContentBlock>) -> Result<Value> {
    let mut text = Vec::new();
    let mut images = Vec::new();
    for block in blocks {
        match block {
            acp::ContentBlock::Text(part) if !part.text.is_empty() => text.push(part.text),
            acp::ContentBlock::Text(_) => {}
            acp::ContentBlock::ResourceLink(link) => text.push(link.uri),
            acp::ContentBlock::Image(image) => {
                if !matches!(
                    image.mime_type.as_str(),
                    "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                ) || image.data.is_empty()
                {
                    return Err(AdapterError::InvalidImage);
                }
                images.push(json!({"media_type":image.mime_type, "data":image.data}));
            }
            _ => return Err(AdapterError::UnsupportedContent),
        }
    }
    let text = text.join("\n\n");
    if text.trim().is_empty() && images.is_empty() {
        return Err(AdapterError::EmptyPrompt);
    }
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
) -> Result<(), Error> {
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
        return Ok(permissions::answer(&event, response)?);
    }
    if !forms {
        return Err(AdapterError::FormsUnavailable);
    }
    let decision = matches!(
        event["interrogative_type"].as_str(),
        Some("goal_proposal" | "plan_handoff")
    );
    let params = if decision {
        decisions::form(&session, &event)
    } else {
        questions::form(&session, &event)
    }
    .ok_or(AdapterError::UnsupportedForm)?;
    let request = serde_json::from_value::<acp::CreateElicitationRequest>(params)?;
    let response = serde_json::to_value(client.send_request(request).block_task().await?)?;
    if decision {
        Ok(decisions::answer(&event, &response)?)
    } else {
        Ok(questions::answer(&event, &response)?)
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

    async fn cancel(&self, target: Option<&PromptId>) -> Result<Option<PromptId>> {
        match self.daemon.cancel(target).await {
            Ok(cancelled) => Ok(cancelled),
            Err(err) => {
                self.status(
                    "cancel",
                    acp::NoticeSeverity::Warning,
                    format!(
                        "Could not confirm cancellation: {err}. Check Polytoken before retrying."
                    ),
                )?;
                Ok(None)
            }
        }
    }

    fn background(&self, id: &str, state: BackgroundState) -> Result<()> {
        self.client.send_notification(BackgroundTurn {
            session_id: self.id.to_owned(),
            turn_id: id.to_owned(),
            state,
        })?;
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
        if let Some(update) = status_update(self.show_notice(kind, &severity), severity, text) {
            self.notify(update)?;
        }
        Ok(())
    }

    async fn refresh_config(&self) -> Result<()> {
        let options = config::options(self.daemon).await?;
        self.notify(acp::SessionUpdate::ConfigOptionUpdate(
            acp::ConfigOptionUpdate::new(options),
        ))
    }

    async fn steer(&self, turn: &mut Turn, body: Value) -> Result<SteeringOutcome> {
        let snapshot = self.daemon.get("/sync").await?;
        let active = &snapshot["turn"];
        if active.is_null() || active["phase"] == "idle" {
            return Ok(SteeringOutcome::PromptRequired);
        }
        if active["prompt_id"] != turn.id.0 || active["cancel_requested"] == true {
            return Err(Error::invalid_params()
                .data("The active Polytoken prompt changed")
                .into());
        }
        let accepted = self.daemon.prompt(body, snapshot).await?;
        if accepted["session_id"] != self.id {
            return Err(AdapterError::SessionMismatch);
        }
        // If the native turn finished between /sync and admission, its new
        // prompt already owns this input. Follow it without posting it again.
        if accepted["queued_item"].is_null() {
            turn.id = PromptId(
                accepted["prompt_id"]
                    .as_str()
                    .ok_or(AdapterError::MissingPromptId)?
                    .to_owned(),
            );
        }
        Ok(SteeringOutcome::Injected)
    }

    async fn submit(&self, body: Value, snapshot: Value) -> Result<PromptId> {
        let accepted = self.daemon.prompt(body, snapshot).await?;
        if accepted["session_id"] != self.id {
            return Err(AdapterError::SessionMismatch);
        }
        if !accepted["queued_item"].is_null() {
            return Err(AdapterError::PromptQueued);
        }
        Ok(PromptId(
            accepted["prompt_id"]
                .as_str()
                .ok_or(AdapterError::MissingPromptId)?
                .to_owned(),
        ))
    }

    async fn dispatch(
        &self,
        queue: &mut VecDeque<Queued>,
        snapshot: polytoken_core::Result<Value>,
    ) -> Result<Option<Turn>> {
        let item = queue.pop_front().ok_or(AdapterError::MissingOperation)?;
        let snapshot = match snapshot {
            Ok(snapshot) => snapshot,
            Err(err) => {
                item.reject(error(err))?;
                for pending in queue.drain(..) {
                    pending.cancel()?;
                }
                return Ok(None);
            }
        };
        // Resolve a selection against the catalogue and assignments at the
        // head of the queue, not those in effect when the user picked it.
        match item {
            Queued::Prompt {
                body,
                reply,
                goal_changed,
                ..
            } => {
                match self.submit(body, snapshot).await {
                    Ok(id) => return Ok(Some(Turn { id, reply })),
                    Err(err) if goal_changed => {
                        self.message(&format!("Goal changed, but the prompt could not be confirmed: {err}. Check `/goal` before retrying."))?;
                        reply.respond(acp::PromptResponse::new(acp::StopReason::EndTurn))?;
                    }
                    Err(err) => reply.respond_with_error(error(err))?,
                }
                return Ok(None);
            }
            Queued::Switch(call, reply) => {
                match settings::run(self.daemon, call.name, &call.args).await {
                    Ok(text) => {
                        self.message(&text)?;
                        reply.respond(acp::PromptResponse::new(acp::StopReason::EndTurn))?;
                        return Ok(None);
                    }
                    Err(err) => reply.respond_with_error(error(err))?,
                }
            }
            Queued::Config(request, reply) => match config::set(self.daemon, request).await {
                Ok(options) => {
                    reply.respond(acp::SetSessionConfigOptionResponse::new(options))?;
                    return Ok(None);
                }
                Err(err) => reply.respond_with_error(error(err))?,
            },
        }
        // Do not send later prompts to a provider the user just switched away from.
        for pending in queue.drain(..) {
            pending.cancel()?;
        }
        Ok(None)
    }

    // Keep one subscription across turns: a worker may finish after its parent.
    async fn run(
        &self,
        events: reqwest::Response,
        mut commands: mpsc::Receiver<Command>,
        replayed_children: history::Children,
        background: &mut Option<PromptId>,
    ) -> Result<()> {
        let mut stream = events.bytes_stream().eventsource();
        let mut turn: Option<Turn> = None;
        let stream_background = self
            .capabilities
            .meta
            .as_ref()
            .is_some_and(|meta| meta.get("albedo.backgroundTurn") == Some(&Value::Bool(true)));
        let mut queue = VecDeque::<Queued>::new();
        let mut next_attempt = tokio::time::Instant::now();
        let mut activity = activity::Activity::new(&self.daemon.root);
        activity.seed_children(self.id, replayed_children.native);
        activity.petal = replayed_children.petal;
        let mut display = DisplayState::default();
        let mut preferences = self.daemon.display.subscribe();
        let mut journal = JoinSet::new();
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(300));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        self.refresh_state(&mut activity, &mut display).await?;
        let mut cancelling: Option<PromptId> = None;
        let mut settled = None;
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
                // A turn outcome may arrive before Polytoken releases its slot.
                // Only retry the idle check, never a submitted POST.
                _ = tokio::time::sleep_until(next_attempt), if turn.is_none() && local_reply.is_none() && !queue.is_empty() && commands.is_empty() => {
                    match self.daemon.idle_snapshot().await.transpose() {
                        Some(snapshot) => turn = self.dispatch(&mut queue,snapshot).await?,
                        None => next_attempt = tokio::time::Instant::now() + std::time::Duration::from_millis(300),
                    }
                    continue;
                }
                _ = tick.tick(), if automatic && journal.is_empty() && activity.petal.monitoring() => {
                    let pending = activity.petal.pending();
                    let root = self.daemon.root.clone();
                    let parent = self.id.to_owned();
                    journal.spawn_blocking(move || petal::journal::poll(&root, petal::journal::Parent::Native(&parent), pending));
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
                            if local_reply.is_some() || ((turn.is_some() || !queue.is_empty()) && !call.while_busy()) {
                                responder.respond_with_error(Error::invalid_params().data("Wait for the current operation to finish"))?;
                            } else {
                                local_reply = Some(responder);
                                local.push(async move {
                                    let result = slash::execute(self,&call).await;
                                    (call,result)
                                });
                            }
                        }
                        Some(Command::Enqueue(item)) if queue.len() >= QUEUE_LIMIT => {
                            item.reject(Error::invalid_params().data("Session queue full; request not submitted"))?;
                        }
                        Some(Command::Enqueue(item @ Queued::Prompt { continue_active: true, .. }))
                            if stream_background && turn.is_none()
                            && queue.is_empty() && cancelling.is_none() && local_reply.is_none() => {
                            // The daemon may emit the outcome before releasing the active slot.
                            let snapshot = self.daemon.get("/sync").await;
                            if let Ok(snapshot) = snapshot
                                && snapshot["turn"]["phase"].as_str().is_some_and(|phase| phase != "idle")
                                && let Some(id) = snapshot["turn"]["prompt_id"].as_str()
                                && !id.is_empty() && settled.as_deref() != Some(id)
                                && let Queued::Prompt { reply, .. } = item
                            {
                                if background.as_ref().is_some_and(|active| active.0 == id) {
                                    self.background(id, BackgroundState::Attached)?;
                                    *background = None;
                                }
                                turn = Some(Turn { id: PromptId(id.to_owned()), reply });
                            } else {
                                queue.push_back(item);
                            }
                        }
                        Some(Command::Enqueue(item)) => queue.push_back(item),
                        Some(Command::Steer(body, reply)) => {
                            let outcome = match turn.as_mut() {
                                Some(turn) if cancelling.is_none() => self.steer(turn, body).await,
                                Some(_) => Err(Error::request_cancelled().into()),
                                None => Ok(SteeringOutcome::PromptRequired),
                            };
                            reply.respond_with_result(outcome.map_err(error))?;
                        }
                        Some(Command::CancelBackground(id)) => {
                            if background.as_ref() == Some(&id) && turn.is_none() && cancelling.is_none() {
                                cancelling = self.cancel(Some(&id)).await?;
                            }
                        }
                        Some(Command::Cancel) => {
                            let local_only = local_reply.is_some() || !queue.is_empty();
                            if let Some(responder) = local_reply.take() {
                                local.clear();
                                responder.respond(acp::PromptResponse::new(acp::StopReason::Cancelled))?;
                            }
                            for queued in queue.drain(..) {
                                queued.cancel()?;
                            }
                            if cancelling.is_none() && (turn.is_some() || !local_only) {
                                cancelling = self.cancel(turn.as_ref().map(|t| &t.id)).await?;
                                if cancelling.is_some() {
                                    forms.abort_all();
                                    pending.clear();
                                }
                            }
                        }
                    }
                    continue;
                }
                Some((call,result)) = local.next(), if !local.is_empty() => {
                    let responder = local_reply.take().ok_or(AdapterError::MissingCommandResponder)?;
                    let outcome = result.unwrap_or_else(|err| slash::Outcome::Message(format!("{}: {err:#}",call.name)));
                    match outcome {
                        slash::Outcome::Subagents(jobs) => {
                            let update = inspect::subagents(self.id, activity.handles(self.id), &jobs, self.capabilities.subagents.is_some(), &activity.petal);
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
                            queue.push_front(Queued::Prompt{body:json!({"content":text}),reply:responder,goal_changed:true,continue_active:false});
                        }
                        slash::Outcome::Detach(message) => {
                            self.message(&message)?;
                            responder.respond(acp::PromptResponse::new(acp::StopReason::EndTurn))?;
                            if let Some(active) = turn.take() {
                                active.reply.respond(acp::PromptResponse::new(acp::StopReason::Cancelled))?;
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
                frame = stream.next() => frame.ok_or(AdapterError::Disconnected)??,
            };
            let envelope: Value = serde_json::from_str(&frame.data)?;
            if envelope["session_id"] != self.id {
                return Err(AdapterError::WrongStream);
            }
            let event = &envelope["event"];
            let kind = event["type"]
                .as_str()
                .ok_or(AdapterError::MissingEventType)?;
            if kind == "stream_discontinuity" {
                return Err(AdapterError::Discontinuity);
            }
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
            let current = turn.as_ref().is_some_and(|t| event["prompt_id"] == t.id.0);
            let unsolicited = event["prompt_id"]
                .as_str()
                .filter(|id| stream_background && !child && !current && !id.is_empty());
            if let Some(id) = unsolicited
                && matches!(kind, "message_start" | "content_block_delta")
                && background.as_ref().is_none_or(|active| active.0 != id)
            {
                self.background(id, BackgroundState::Running)?;
                *background = Some(PromptId(id.to_owned()));
            }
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
                "notifications_drained" if !child && turn.is_none() => {
                    self.status(
                        kind,
                        acp::NoticeSeverity::Info,
                        "Polytoken is following up on background activity.".into(),
                    )?;
                }
                "content_block_delta" if !child && event["delta"]["type"] == "text" => {
                    let text = event["delta"]["text"]
                        .as_str()
                        .ok_or(AdapterError::InvalidTextDelta)?;
                    if let Some(id) = unsolicited {
                        self.background(
                            id,
                            BackgroundState::Text {
                                text: text.to_owned(),
                            },
                        )?;
                    } else {
                        self.message(text)?;
                    }
                }
                "interrogative_withdrawn" => {
                    if let Some(handle) =
                        pending.remove(event["interrogative_id"].as_str().unwrap_or_default())
                    {
                        handle.abort();
                    }
                }
                "ask_user_question" | "interrogative" if cancelling.is_none() => {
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
                        .ok_or(AdapterError::MissingQuestionId)?;
                    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
                        return Err(AdapterError::InvalidQuestionId);
                    }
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
                "turn_outcome_v1" | "session_idle" if !child => {
                    next_attempt = tokio::time::Instant::now();
                    let cancelled = cancelling
                        .as_ref()
                        .is_some_and(|id| event["prompt_id"] == id.0);
                    if cancelled {
                        cancelling = None;
                    }
                    if kind == "session_idle" && !cancelled {
                        continue;
                    }
                    if let Some(id) = event["prompt_id"].as_str() {
                        settled = Some(id.to_owned());
                    }
                    if let Some(id) = unsolicited
                        && background.as_ref().is_some_and(|active| active.0 == id)
                    {
                        let state = match event["outcome"].as_str() {
                            _ if cancelled => BackgroundState::Cancelled,
                            Some("completed") => BackgroundState::Completed,
                            Some("cancelled") => BackgroundState::Cancelled,
                            _ => BackgroundState::Failed,
                        };
                        self.background(id, state)?;
                        *background = None;
                    }
                    if !current {
                        continue;
                    }
                    if !cancelled
                        && kind == "turn_outcome_v1"
                        && event["outcome"] == "completed"
                        && let Some(next) =
                            event["superseded_by"].as_str().filter(|id| !id.is_empty())
                        && let Some(turn) = turn.as_mut()
                        && turn.id.0 != next
                    {
                        turn.id = PromptId(next.to_owned());
                        continue;
                    }
                    let result =
                        match event["outcome"].as_str() {
                            _ if cancelled => Ok(acp::StopReason::Cancelled),
                            Some("completed") => Ok(acp::StopReason::EndTurn),
                            Some("cancelled") => Ok(acp::StopReason::Cancelled),
                            _ => Err(Error::internal_error()
                                .data("Turn failed; inspect the Polytoken TUI")),
                        };
                    turn.take()
                        .ok_or(AdapterError::MissingPromptResponder)?
                        .reply
                        .respond_with_result(result.map(acp::PromptResponse::new))?;
                }
                _ => {}
            }
        }
    }
}

fn error(err: impl std::fmt::Display) -> Error {
    Error::internal_error().data(err.to_string())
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
            .ok_or(AdapterError::NotInitialized)?;
        if !cwd.is_absolute() {
            return Err(AdapterError::RelativeProjectRoot);
        }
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
                if root != path {
                    return Err(AdapterError::ProjectMismatch);
                }
                if matches!(mode, Open::Load(_)) {
                    history::replay(&daemon, id, &client, caps).await?;
                }
                return Ok((id.to_owned(), config::options(&daemon).await?));
            }
        }
        let (id, daemon, events) = self.launch.connect(cwd, requested, servers).await?;
        let options = config::options(&daemon)
            .await
            .map_err(|source| AdapterError::Selectors {
                id: id.clone(),
                source,
            })?;
        let children = if matches!(mode, Open::Load(_)) {
            history::replay(&daemon, &id, &client, caps).await?
        } else {
            history::Children::default()
        };
        let (tx, rx) = mpsc::channel(QUEUE_LIMIT);
        let daemon = Arc::new(daemon);
        {
            let mut sessions = self.sessions.lock().await;
            if sessions.contains_key(&id) {
                return Err(AdapterError::AlreadyAttached);
            }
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
            let session = Session {
                id: &session_id,
                client: connection,
                daemon: &daemon,
                capabilities: &capabilities,
            };
            let mut background = None;
            let result = session.run(events, rx, children, &mut background).await;
            bridge.sessions.lock().await.remove(&session_id);
            if let Some(id) = background {
                let _ = session.background(&id.0, BackgroundState::Failed);
            }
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

pub async fn run_adapter() -> Result<()> {
    if std::env::args().skip(1).eq(["--print-petal-config"]) {
        return Ok(petal::print_config().await?);
    }
    if std::env::args().nth(1).as_deref() == Some("--mcp-bridge") {
        return Ok(mcp::run(std::env::args().skip(2).collect()).await?);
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
    let stop = bridge.clone();
    let steer = bridge.clone();
    let steering_supported = bridge.clone();
    Agent
        .v1()
        .name("polytoken-attach-acp")
        .on_receive_request(
            async move |req: acp::InitializeRequest, responder, _| {
                let _ = init.capabilities.set(req.client_capabilities);
                responder.respond(
                    acp::InitializeResponse::new(ProtocolVersion::V1)
                        .meta(steering_capability())
                        .agent_capabilities(
                            acp::AgentCapabilities::new()
                                .load_session(true)
                                .mcp_capabilities(acp::McpCapabilities::new().http(true))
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
                            acp::NewSessionResponse::new(id)
                                .config_options(options)
                                .meta(steering_capability())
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
                    .map(|(_, options)| {
                        acp::LoadSessionResponse::new()
                            .config_options(options)
                            .meta(steering_capability())
                    })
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
                            acp::ResumeSessionResponse::new()
                                .config_options(options)
                                .meta(steering_capability())
                        })
                        .map_err(error),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: acp::SetSessionConfigOptionRequest, responder, _| {
                if config::changes_model(&req.config_id.0) {
                    let Some(tx) = configure.sender(&req.session_id.0).await else {
                        return responder.respond_with_error(Error::invalid_params());
                    };
                    return Command::Enqueue(Queued::Config(req, Box::new(responder))).send(&tx);
                }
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
                    if command.changes_model() {
                        Command::Enqueue(Queued::Switch(command, Box::new(responder)))
                    } else {
                        Command::Slash(command, Box::new(responder))
                    }
                } else {
                    let continue_active =
                        matches!(req.prompt.as_slice(), [acp::ContentBlock::Text(_)])
                            && req.meta.as_ref().is_some_and(|meta| {
                                meta.get("albedo.continueActiveTurn") == Some(&Value::Bool(true))
                            });
                    match prompt_body(req.prompt) {
                        Ok(body) => Command::Enqueue(Queued::Prompt {
                            body,
                            reply: Box::new(responder),
                            goal_changed: false,
                            continue_active,
                        }),
                        Err(err) => {
                            return responder
                                .respond_with_error(Error::invalid_params().data(err.to_string()));
                        }
                    }
                };
                command.send(&tx)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: SteeringSupportedRequest, responder, _| {
                if steering_supported.sender(&req.session_id).await.is_none() {
                    return responder.respond_with_error(Error::invalid_params());
                }
                responder.respond(json!({"supported": true}))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: SteeringRequest, responder, _| {
                let Some(tx) = steer.sender(&req.session_id).await else {
                    return responder.respond_with_error(Error::invalid_params());
                };
                match prompt_body(req.prompt) {
                    Ok(body) => Command::Steer(body, Box::new(responder)).send(&tx),
                    Err(err) => {
                        responder.respond_with_error(Error::invalid_params().data(err.to_string()))
                    }
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |req: CancelBackgroundTurn, _| {
                if let Some(tx) = stop.sender(&req.session_id).await {
                    tx.send(Command::CancelBackground(PromptId(req.turn_id)))
                        .await
                        .map_err(|_| Error::internal_error())?;
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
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

fn status_update(
    show_notice: bool,
    severity: acp::NoticeSeverity,
    text: String,
) -> Option<acp::SessionUpdate> {
    if show_notice {
        Some(acp::SessionUpdate::Notice(acp::Notice::new(severity, text)))
    } else if matches!(
        severity,
        acp::NoticeSeverity::Warning | acp::NoticeSeverity::Error
    ) {
        Some(acp::SessionUpdate::AgentMessageChunk(
            acp::ContentChunk::new(format!("\n\n{text}\n\n").into()),
        ))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn question_form_matches_acp_schema() {
        let event = json!({"type":"ask_user_question","payload":{"questions":[
            {"id":"q","question":"Choose","mode":"single_select","options":[{"id":"a","label":"A"}]}
        ]}});
        let form = questions::form("session", &event).expect("valid question");
        let request: agent_client_protocol::v1::schema::CreateElicitationRequest =
            serde_json::from_value(form).expect("form matches ACP");
        assert_eq!(
            serde_json::to_value(request).expect("serializable ACP request")["sessionId"],
            "session"
        );
    }

    #[test]
    fn filtered_statuses_only_fall_back_to_chat_for_warnings_and_errors() {
        use acp::NoticeSeverity::{Error, Info, Warning};
        let (severity, text) = slash::notice(&json!({
            "type":"permission_monitor_switch","to_monitor":{"type":"standard"}
        }))
        .unwrap();
        assert!(status_update(false, severity, text).is_none());
        assert!(status_update(false, Info, "background activity".into()).is_none());
        assert!(matches!(
            status_update(true, Info, "visible".into()),
            Some(acp::SessionUpdate::Notice(_))
        ));
        for severity in [Warning, Error] {
            assert!(matches!(
                status_update(false, severity, "problem".into()),
                Some(acp::SessionUpdate::AgentMessageChunk(_))
            ));
        }
    }

    #[test]
    fn prompt_keeps_history_and_the_live_request_separate() {
        let body = prompt_body(vec![
            "<conversation-so-far>Earlier turn</conversation-so-far>".into(),
            "".into(),
            "Read the latest result.".into(),
        ])
        .unwrap();
        assert_eq!(
            body["content"],
            "<conversation-so-far>Earlier turn</conversation-so-far>\n\nRead the latest result."
        );
    }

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
