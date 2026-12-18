use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::Arc,
};

use eventsource_stream::Eventsource;
use futures::StreamExt;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use polytoken_core::commands::RewindTarget;
use polytoken_core::{Daemon, Launch, LiveSession};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc, watch};

fn js_error(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}

#[napi]
pub fn shell_writes(
    project: String,
    command: String,
    stderr: String,
    cwd: Option<String>,
) -> Result<String> {
    let writes = polytoken_core::attribution::shell_writes(
        Path::new(&project),
        cwd.as_deref().map(Path::new),
        &command,
        &stderr,
    );
    serde_json::to_string(&writes).map_err(js_error)
}

#[napi]
pub async fn index_edits(
    db: String,
    project: String,
    session: String,
    title: String,
    author: String,
    edits: String,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let edits: Vec<polytoken_core::attribution::Edit> =
            serde_json::from_str(&edits).map_err(js_error)?;
        let author = serde_json::from_str(&author).map_err(js_error)?;
        polytoken_core::attribution::replace(
            Path::new(&db),
            &project,
            &session,
            &title,
            &author,
            &edits,
        )
        .map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn index_saved_edits(
    db: String,
    root: String,
    project: String,
    session: String,
    title: String,
) -> Result<bool> {
    tokio::task::spawn_blocking(move || {
        polytoken_core::attribution::index_saved(
            Path::new(&db),
            Path::new(&root),
            &project,
            &session,
            &title,
        )
        .map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn saved_edit_previews(
    root: String,
    project: String,
    session: String,
    path: String,
    worker: Option<String>,
) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        let previews = polytoken_core::attribution::saved_previews(
            Path::new(&root),
            &project,
            &session,
            worker.as_deref(),
            &path,
        )
        .map_err(js_error)?;
        serde_json::to_string(&previews).map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn manage_attribution(db: String, project: String, clear: bool) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        let stats = polytoken_core::attribution::manage_index(Path::new(&db), &project, clear)
            .map_err(js_error)?;
        serde_json::to_string(&stats).map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn match_edits(
    db: String,
    path: String,
    document: String,
    include_partial: Option<bool>,
) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        let lookup = if include_partial.unwrap_or(false) {
            polytoken_core::attribution::candidates
        } else {
            polytoken_core::attribution::lookup
        };
        let hits = lookup(Path::new(&db), &path, &document).map_err(js_error)?;
        serde_json::to_string(&hits).map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn save_comment_anchors(
    db: String,
    project: String,
    session: String,
    anchors: String,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let anchors: Vec<polytoken_core::comments::Anchor> =
            serde_json::from_str(&anchors).map_err(js_error)?;
        polytoken_core::comments::save(Path::new(&db), &project, &session, &anchors)
            .map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn load_comment_anchors(db: String, project: String, session: String) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        let anchors =
            polytoken_core::comments::load(Path::new(&db), &project, &session).map_err(js_error)?;
        serde_json::to_string(&anchors).map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn remove_comment_anchor(
    db: String,
    project: String,
    session: String,
    id: String,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        polytoken_core::comments::remove(Path::new(&db), &project, &session, &id).map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn highlight(language: String, source: String) -> Result<String> {
    if source.len() > 256 * 1024 || language.len() > 64 {
        return Ok("[]".into());
    }
    tokio::task::spawn_blocking(move || {
        let spans = polytoken_highlight::highlight(&language, &source).map_err(js_error)?;
        serde_json::to_string(&spans).map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi(object)]
pub struct RewindPoint {
    pub item_id: String,
    pub call_id: Option<String>,
}

#[napi(object)]
pub struct SessionInfo {
    pub id: String,
    pub project_path: String,
    pub title: String,
    pub updated_at: String,
    pub is_live: bool,
    pub starred: bool,
}

#[napi]
pub async fn list_sessions(project_path: Option<String>) -> Result<Vec<SessionInfo>> {
    let rows = Launch::default()
        .list(project_path.as_deref().map(Path::new))
        .await
        .map_err(js_error)?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let path = row.project_path?;
            let title = row
                .effective_title
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| row.session_id.clone());
            Some(SessionInfo {
                id: row.session_id,
                project_path: path.to_string_lossy().into_owned(),
                title,
                updated_at: row.last_activity_at,
                is_live: row.is_live,
                starred: row.starred,
            })
        })
        .collect())
}

#[napi(object)]
pub struct ActivitySummary {
    pub busy: bool,
    pub attention: bool,
    pub epoch: String,
    pub history_total: u32,
    pub outcome: Option<String>,
}

async fn last_outcome(daemon: &Daemon, id: &str) -> Option<String> {
    // The public summary counts a different projection from /history.
    let first = daemon.get("/history?offset=0&limit=1").await.ok()?;
    let offset = first["total_projected_items"].as_u64()?.checked_sub(1)?;
    let last = if offset == 0 {
        first
    } else {
        let page = daemon
            .get(&format!("/history?offset={offset}&limit=1"))
            .await
            .ok()?;
        if page["history_revision"] != first["history_revision"] {
            return None;
        }
        page
    };
    let item = &last["items"][0];
    if last["session_id"] != id
        || item["type"] != "turn_outcome_v1"
        || !item["superseded_by"].is_null()
    {
        return None;
    }
    match item["outcome"].as_str()? {
        outcome @ ("completed" | "errored" | "cancelled") => Some(outcome.to_owned()),
        _ => None,
    }
}

#[napi]
pub async fn session_activity(
    mut projects: HashMap<String, String>,
    previous: Option<HashMap<String, ActivitySummary>>,
) -> Result<HashMap<String, ActivitySummary>> {
    let live = LiveSession::list().await.map_err(js_error)?;
    let mut previous = previous.unwrap_or_default();
    let targets = live.into_iter().filter_map(move |row| {
        let path = projects.remove(&row.session_id)?;
        let prior = previous.remove(&row.session_id);
        Some((row, path, prior))
    });
    // One registry lookup per sidebar refresh. A slow or exiting daemon
    // must not prevent the other rows from updating.
    let summaries = futures::stream::iter(targets)
        .map(|(row, path, prior)| async move {
            let read = async {
                let daemon = row.connect(Path::new(&path)).await.ok()?;
                let summary = daemon.get("/sync/summary").await.ok()?;
                let mut current = ActivitySummary {
                    busy: summary["busy"].as_bool()?,
                    attention: summary["attention"].as_bool()?,
                    epoch: summary["daemon_epoch"].as_str()?.to_owned(),
                    history_total: summary["history_total_items"].as_u64()?.try_into().ok()?,
                    outcome: None,
                };
                if !current.busy && !current.attention && current.history_total > 0 {
                    current.outcome = match prior {
                        Some(old)
                            if !old.busy
                                && !old.attention
                                && old.epoch == current.epoch
                                && old.history_total == current.history_total =>
                        {
                            old.outcome
                        }
                        _ => last_outcome(&daemon, &row.session_id).await,
                    };
                }
                Some(current)
            };
            let result = tokio::time::timeout(std::time::Duration::from_secs(2), read).await;
            Some((row.session_id, result.ok()??))
        })
        .buffer_unordered(8)
        .filter_map(std::future::ready)
        .collect()
        .await;
    Ok(summaries)
}

#[napi]
pub async fn cli_path() -> Option<String> {
    polytoken_core::cli_path()?
        .into_os_string()
        .into_string()
        .ok()
}

#[napi]
pub async fn create_session(project_path: String) -> Result<Session> {
    let (id, daemon) = Launch::default()
        .connect(Path::new(&project_path), None)
        .await
        .map_err(js_error)?;
    subscribe(id, daemon).await
}

#[napi(object)]
pub struct RetryAfter {
    pub retry_after_ms: u32,
}

#[napi]
pub async fn attach_session(
    project_path: String,
    session_id: String,
) -> Result<Either<Session, RetryAfter>> {
    match Launch::default()
        .connect(Path::new(&project_path), Some(&session_id))
        .await
    {
        Ok((id, daemon)) => subscribe(id, daemon).await.map(Either::A),
        Err(polytoken_core::Error::RecentDaemonExit) => Ok(Either::B(RetryAfter {
            retry_after_ms: 5000,
        })),
        Err(error) => Err(js_error(error)),
    }
}

#[napi]
pub async fn reconnect_session(project_path: String, session_id: String) -> Result<Session> {
    // Retrying a dropped stream must never restart a stopped daemon.
    let daemon = Daemon::attach(&session_id, Path::new(&project_path))
        .await
        .map_err(js_error)?;
    subscribe(session_id, daemon).await
}

#[napi]
pub async fn stop_session(project_path: String, session_id: String) -> Result<()> {
    // Launch::connect would restart a session that stopped after the picker opened.
    let daemon = Daemon::attach(&session_id, Path::new(&project_path))
        .await
        .map_err(js_error)?;
    daemon.terminate_if_unattached().await.map_err(js_error)
}

#[derive(Debug, thiserror::Error)]
enum EventError {
    #[error("Daemon event session ID mismatch")]
    SessionMismatch,
    #[error("Invalid daemon event: {0}")]
    Decode(#[from] serde_json::Error),
    #[error("Daemon event stream failed: {0}")]
    Stream(#[from] eventsource_stream::EventStreamError<reqwest::Error>),
    #[error("Daemon event stream closed")]
    Closed,
}

async fn subscribe(id: String, daemon: Daemon) -> Result<Session> {
    let response = daemon.events().await.map_err(js_error)?;
    let (events_tx, events_rx) = mpsc::channel(64);
    let (detached, mut closed) = watch::channel(false);
    let event_id = id.clone();
    tokio::spawn(async move {
        let mut stream = response.bytes_stream().eventsource();
        loop {
            let event = tokio::select! {
                _ = closed.changed() => break,
                event = stream.next() => event,
            };
            let message = match event {
                Some(Ok(event)) => match serde_json::from_str::<Value>(&event.data) {
                    Ok(value) if value["session_id"] == event_id => Ok(event.data),
                    Ok(_) => Err(EventError::SessionMismatch),
                    Err(error) => Err(EventError::Decode(error)),
                },
                Some(Err(error)) => Err(EventError::Stream(error)),
                None => Err(EventError::Closed),
            };
            let terminal = message.is_err();
            tokio::select! {
                _ = closed.changed() => break,
                result = events_tx.send(message) => if result.is_err() { break },
            }
            if terminal {
                break;
            }
        }
    });
    Ok(Session {
        id,
        daemon: Arc::new(daemon),
        events: Mutex::new(events_rx),
        detached,
    })
}

#[napi]
pub struct Session {
    id: String,
    daemon: Arc<Daemon>,
    events: Mutex<mpsc::Receiver<std::result::Result<String, EventError>>>,
    detached: watch::Sender<bool>,
}

#[napi]
impl Session {
    #[napi(getter)]
    pub fn id(&self) -> String {
        self.id.clone()
    }

    #[napi]
    pub async fn next_event(&self) -> Result<Option<String>> {
        let mut detached = self.detached.subscribe();
        if *detached.borrow() {
            return Ok(None);
        }
        // Serialize consumers so each daemon event is delivered only once.
        let mut events = self.events.lock().await;
        if *detached.borrow() {
            return Ok(None);
        }
        tokio::select! {
            biased;
            _ = detached.changed() => Ok(None),
            event = events.recv() => match event {
                Some(Ok(event)) => Ok(Some(event)),
                Some(Err(error)) => Err(js_error(error)),
                None => Ok(None),
            }
        }
    }

    #[napi]
    pub fn detach(&self) {
        self.detached.send_replace(true);
    }

    #[napi]
    pub async fn snapshot(
        &self,
        known_revision: Option<String>,
        known_total: Option<u32>,
    ) -> Result<String> {
        self.ensure_attached()?;
        let sync = self.daemon.snapshot().await.map_err(js_error)?;
        let state = self.daemon.get("/state").await.map_err(js_error)?;
        // /sync counts a different projection. Check the same revision and
        // total used by /history pagination before reusing rendered rows.
        let unchanged = if let (Some(revision), Some(total)) = (&known_revision, known_total) {
            let page = self
                .daemon
                .get("/history?offset=0&limit=1")
                .await
                .map_err(js_error)?;
            page["session_id"] == self.id
                && page["history_revision"]
                    .as_u64()
                    .is_some_and(|value| value.to_string() == *revision)
                && page["total_projected_items"] == total
        } else {
            false
        };
        let (revision, history) = if unchanged {
            (known_revision, None)
        } else {
            let mut pages = polytoken_core::history::snapshot_pages(&self.daemon, &self.id)
                .await
                .map_err(js_error)?;
            project_history(&mut pages.items);
            (pages.revision.map(|r| r.to_string()), Some(pages.items))
        };
        let model_groups: Vec<_> = state["model_groups"]["groups"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|group| group["name"].as_str())
            .collect();
        serde_json::to_string(&json!({
            "sync": sync,
            "historyRevision": revision,
            "history": history,
            "turnInFlight": state["turn_in_flight"].as_bool().unwrap_or(false),
            "state": {
                "flags": array_or_empty(&state["flags"]),
                "conversation_updates": array_or_empty(&state["conversation_updates"]),
                "todos": array_or_empty(&state["todos"]),
                "active_model": state["active_model"],
                "adventurous_handoff_active": state["adventurous_handoff_active"],
                "available_models": array_or_empty(&state["available_models"]),
                "model_groups": model_groups,
                "available_skills": array_or_empty(&state["available_skills"]),
                "available_subagents": array_or_empty(&state["available_subagents"]),
                "context_usage": state["context_usage"],
                "active_backoff": state["active_backoff"],
                "active_cooldown": state["active_cooldown"],
                "systemic_failure": state["systemic_failure"],
                "source_control": state["source_control"],
                "active_facet": state["active_facet"],
                "session_title": state["session_title"],
                "cwd": state["cwd"],
                "active_plan": state["active_plan"],
                "current_goal": state["current_goal"],
                "session_dir": state["session_dir"],
                "plan_path": polytoken_core::plans::plan_path(&state),
            },
        }))
        .map_err(js_error)
    }

    #[napi]
    pub async fn search_files(&self, query: String) -> Result<String> {
        self.ensure_attached()?;
        let files = self.daemon.search_files(&query).await.map_err(js_error)?;
        serde_json::to_string(&files).map_err(js_error)
    }

    #[napi]
    pub async fn prompt_images(&self) -> Result<String> {
        self.ensure_attached()?;
        let pages = polytoken_core::history::snapshot_pages(&self.daemon, &self.id)
            .await
            .map_err(js_error)?;
        let mut images = polytoken_core::history_images::rehydrate(
            &self.daemon,
            &self.id,
            pages.revision,
            pages.total,
            &pages.items,
        )
        .await;
        let mut prompts = HashMap::<&str, Vec<Value>>::new();
        for (index, item) in pages.items.iter().enumerate() {
            if let Some(image) = images.remove(&index)
                && let Some(id) = item["prompt_id"].as_str()
            {
                prompts.entry(id).or_default().push(image);
            }
        }
        serde_json::to_string(&prompts).map_err(js_error)
    }

    #[napi]
    pub async fn pending_permissions(&self) -> Result<String> {
        self.ensure_attached()?;
        let state = self.daemon.get("/state").await.map_err(js_error)?;
        let pending = pending_interrogatives(&state)?;
        serde_json::to_string(pending).map_err(js_error)
    }

    #[napi]
    pub async fn command(&self, name: String, args: String) -> Result<String> {
        self.ensure_attached()?;
        let outcome = match name.as_str() {
            "goal" | "title" | "star-session" | "compact" | "clear" | "reset-shell"
            | "bg-shell" | "daemon-reload" => {
                polytoken_core::commands::run(&self.daemon, &format!("/{name}"), &args)
                    .await
                    .map_err(js_error)?
            }
            "version" => {
                if !args.trim().is_empty() {
                    return Err(Error::from_reason("version does not take arguments"));
                }
                let version = self.daemon.get("/version").await.map_err(js_error)?;
                let version = version["version"].as_str().unwrap_or("unknown");
                polytoken_core::commands::Outcome::Message(format!(
                    "Daemon version: {version}\nNative adapter version: {}",
                    env!("CARGO_PKG_VERSION")
                ))
            }
            _ => return Err(Error::from_reason("Unsupported command")),
        };
        let (message, prompt) = match outcome {
            polytoken_core::commands::Outcome::Message(message) => (message, None),
            polytoken_core::commands::Outcome::Prompt { message, text } => (message, Some(text)),
        };
        serde_json::to_string(&json!({ "message": message, "prompt": prompt })).map_err(js_error)
    }

    #[napi]
    pub async fn inspect(&self, section: String) -> Result<String> {
        self.ensure_attached()?;
        let path = match section.as_str() {
            "version" => "/version",
            "plugins" => "/plugins",
            "lsp" => "/lsp/status",
            "tools" => "/tools/effective",
            _ => return Err(Error::from_reason("Unknown inspection section")),
        };
        let data = self.daemon.get(path).await.map_err(js_error)?;
        serde_json::to_string(&data).map_err(js_error)
    }

    #[napi]
    pub async fn diagnostics(&self) -> Result<String> {
        self.ensure_attached()?;
        let state = self.daemon.get("/state").await.map_err(js_error)?;
        let catalog = self.daemon.get("/daemon-state").await.map_err(js_error)?;
        let mut providers = BTreeMap::new();
        for model in catalog["models"].as_array().into_iter().flatten() {
            if let Some(provider) = model["provider"].as_str() {
                *providers.entry(provider).or_insert(0usize) += 1;
            }
        }
        // Provider messages may contain response bodies or signed URLs.
        let notices: Vec<_> = state["provider_notices"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|notice| {
                json!({
                    "provider": notice["provider"],
                    "code": notice["code"],
                    "cached": notice["cached_models_available"],
                })
            })
            .collect();
        serde_json::to_string(&json!({
            "providers": providers,
            "notices": notices,
            "servers": array_or_empty(&state["mcp_servers"]),
        }))
        .map_err(js_error)
    }

    #[napi]
    pub async fn change_mcp_server(&self, server: String, action: String) -> Result<()> {
        self.ensure_attached()?;
        polytoken_core::commands::change_mcp_server(&self.daemon, &server, &action)
            .await
            .map_err(js_error)
    }

    #[napi]
    pub async fn plan_handoff(&self, enabled: Option<bool>) -> Result<bool> {
        self.ensure_attached()?;
        polytoken_core::commands::plan_handoff(&self.daemon, enabled)
            .await
            .map_err(js_error)
    }

    #[napi]
    pub async fn notification_autodrain(&self, enabled: Option<bool>) -> Result<String> {
        self.ensure_attached()?;
        let path = "/notification-autodrain";
        let state = match enabled {
            Some(enabled) => {
                self.daemon
                    .configure(path, json!({ "enabled": enabled }))
                    .await
            }
            None => self.daemon.get(path).await,
        }
        .map_err(js_error)?;
        serde_json::to_string(&state).map_err(js_error)
    }

    #[napi]
    pub async fn model_options(&self) -> Result<String> {
        self.ensure_attached()?;
        let state = self.daemon.get("/state").await.map_err(js_error)?;
        let options = &state["model_options"];
        let observed = &options["last_observed"];
        serde_json::to_string(&json!({
            "model": state["active_model"],
            "declarations": options["declarations"],
            "assignments": options["assignments"],
            "defaults": options["defaults"],
            "effective": options["effective"],
            "quarantined": options["quarantined"],
            "lastModel": observed["selection"]["model"],
            "lastStatus": observed["status"],
            "interpretation": observed["normalized_interpretation"],
        }))
        .map_err(js_error)
    }

    #[napi]
    pub async fn set_model_option(
        &self,
        model: String,
        key: String,
        value: Option<Either<bool, String>>,
    ) -> Result<()> {
        self.ensure_attached()?;
        let state = self.daemon.get("/state").await.map_err(js_error)?;
        if state["active_model"] != model {
            return Err(Error::from_reason(
                "Model changed. Select the option again.",
            ));
        }
        let value = match value {
            Some(Either::A(boolean)) => json!(boolean),
            Some(Either::B(name)) => json!(name),
            None => Value::Null,
        };
        let body = if value.is_null() {
            json!({"type": "inherit", "key": key})
        } else {
            json!({"type": "set", "key": key, "value": value})
        };
        self.daemon
            .configure("/model/options", body)
            .await
            .map_err(js_error)?;
        Ok(())
    }

    #[napi]
    pub async fn settings(&self) -> Result<String> {
        self.ensure_attached()?;
        let settings = polytoken_core::settings::get(&self.daemon)
            .await
            .map_err(js_error)?;
        serde_json::to_string(&settings).map_err(js_error)
    }

    #[napi]
    pub async fn set_setting(&self, name: String, value: String) -> Result<()> {
        self.ensure_attached()?;
        polytoken_core::settings::set(&self.daemon, name.parse().map_err(js_error)?, &value)
            .await
            .map_err(js_error)
    }

    #[napi]
    pub async fn jobs(&self) -> Result<String> {
        self.ensure_attached()?;
        let jobs = self.daemon.jobs().await.map_err(js_error)?;
        serde_json::to_string(&jobs).map_err(js_error)
    }

    #[napi]
    pub async fn local_shell(&self, command: String, shared: bool) -> Result<String> {
        let mut detached = self.detached.subscribe();
        self.ensure_attached()?;
        // Dropping the HTTP request stops waiting, not the remote command.
        let output = tokio::select! {
            biased;
            _ = detached.changed() => return Err(Error::from_reason(
                "Lost the shell connection. The command may still be running. Check before retrying.",
            )),
            result = self.daemon.local_shell(&command, shared) => result.map_err(js_error)?,
        };
        serde_json::to_string(&output).map_err(js_error)
    }

    #[napi]
    pub async fn delete_todo(&self, id: f64) -> Result<()> {
        self.ensure_attached()?;
        self.daemon
            .delete_todo(safe_integer(id)?)
            .await
            .map_err(js_error)
    }

    #[napi]
    pub async fn cancel_compaction(&self, id: String) -> Result<()> {
        self.ensure_attached()?;
        let id = uuid::Uuid::parse_str(&id).map_err(js_error)?;
        self.daemon
            .configure(&format!("/compact/{id}/cancel"), Value::Null)
            .await
            .map_err(js_error)?;
        Ok(())
    }

    #[napi]
    pub async fn cancel_job(&self, handle: String) -> Result<()> {
        self.ensure_attached()?;
        self.daemon.cancel_job(&handle).await.map_err(js_error)
    }

    #[napi]
    pub async fn job_output(
        &self,
        handle: String,
        channel: String,
        offset: Option<f64>,
        limit: Option<f64>,
    ) -> Result<String> {
        self.ensure_attached()?;
        let page = self
            .daemon
            .job_output(&handle, &channel, page_number(offset)?, page_number(limit)?)
            .await
            .map_err(js_error)?;
        serde_json::to_string(&page).map_err(js_error)
    }

    #[napi]
    pub async fn subagent_history(
        &self,
        handle: String,
        offset: Option<f64>,
        limit: Option<f64>,
    ) -> Result<String> {
        self.ensure_attached()?;
        let mut items = self
            .daemon
            .subagent_history(&handle, page_number(offset)?, page_number(limit)?)
            .await
            .map_err(js_error)?;
        if let Some(items) = items.as_array_mut() {
            project_history(items);
        }
        serde_json::to_string(&items).map_err(js_error)
    }

    #[napi]
    pub async fn rewind(&self, point: RewindPoint, history_revision: String) -> Result<()> {
        self.ensure_attached()?;
        let idle = self.daemon.idle_snapshot().await.map_err(js_error)?;
        if idle.is_none() {
            return Err(Error::from_reason(
                "Wait for the turn to finish before rewinding",
            ));
        }
        let pages = polytoken_core::history::snapshot_pages(&self.daemon, &self.id)
            .await
            .map_err(js_error)?;
        if pages.revision.map(|revision| revision.to_string()) != Some(history_revision) {
            return Err(Error::from_reason(
                "Session history changed. Select the rewind point again.",
            ));
        }
        let item = pages
            .items
            .iter()
            .find(|item| item["item_id"] == point.item_id)
            .ok_or_else(|| Error::from_reason("Unknown rewind point"))?;
        let target = rewind_target(item, point.call_id.as_deref())?;
        self.ensure_attached()?;
        polytoken_core::commands::rewind(&self.daemon, target)
            .await
            .map_err(js_error)
    }

    #[napi]
    pub async fn prompt(&self, text: String) -> Result<String> {
        self.ensure_attached()?;
        if text.trim().is_empty() {
            return Err(Error::from_reason("Empty prompt"));
        }
        let snapshot = self
            .daemon
            .idle_snapshot()
            .await
            .map_err(js_error)?
            .ok_or_else(|| Error::from_reason("Session is busy"))?;
        let reply = self
            .daemon
            .prompt(json!({"content": text, "images": []}), snapshot)
            .await
            .map_err(js_error)?;
        if reply["session_id"] != self.id || !reply["queued_item"].is_null() {
            return Err(Error::from_reason(
                "Prompt was not admitted as an independent turn; check Polytoken before retrying",
            ));
        }
        reply["prompt_id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Error::from_reason("Missing prompt ID; check Polytoken before retrying"))
    }

    #[napi]
    pub async fn report_feedback(&self, text: String) -> Result<String> {
        self.ensure_attached()?;
        polytoken_core::commands::report_feedback(&self.daemon, &text)
            .await
            .map(String::from)
            .map_err(js_error)
    }

    #[napi]
    pub async fn submit_review(&self, feedback: String) -> Result<bool> {
        if feedback.trim().is_empty() {
            return Err(Error::from_reason("Empty plan review"));
        }
        self.send_feedback(format!(
            "Plan review — please revise the plan:\n\n{feedback}"
        ))
        .await
    }

    #[napi]
    pub async fn send_feedback(&self, content: String) -> Result<bool> {
        Ok(self.send_message(content, None).await?.is_some())
    }

    #[napi]
    pub async fn send_message(
        &self,
        content: String,
        images: Option<String>,
    ) -> Result<Option<String>> {
        self.ensure_attached()?;
        let images: Vec<Value> =
            serde_json::from_str(images.as_deref().unwrap_or("[]")).map_err(js_error)?;
        if content.trim().is_empty() && images.is_empty() {
            return Err(Error::from_reason("Empty message"));
        }
        let reply = self
            .daemon
            .post("/prompt", json!({"content": content, "images": images}))
            .await
            .map_err(js_error)?;
        if reply["session_id"] != self.id || !reply["prompt_id"].is_string() {
            return Err(Error::from_reason(
                "Could not confirm delivery; check the session before retrying",
            ));
        }
        if reply["queued_item"].is_null() {
            return Ok(None);
        }
        let id = reply["queued_item"]["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                Error::from_reason("Delivery unknown. Check the queue before resending.")
            })?;
        Ok(Some(id.to_owned()))
    }

    #[napi]
    pub async fn withdraw_newest(&self, revision: String) -> Result<String> {
        self.ensure_attached()?;
        let revision = revision.parse::<u64>().map_err(js_error)?;
        let item = self
            .daemon
            .withdraw_newest(revision)
            .await
            .map_err(js_error)?;
        serde_json::to_string(&item).map_err(js_error)
    }

    #[napi]
    pub async fn cancel(&self, prompt_id: Option<String>) -> Result<Option<String>> {
        self.ensure_attached()?;
        self.daemon
            .cancel(prompt_id.as_deref())
            .await
            .map_err(js_error)
    }

    #[napi]
    pub async fn answer_permission(&self, id: String, granted: bool) -> Result<()> {
        self.ensure_attached()?;
        let id = uuid::Uuid::parse_str(&id).map_err(js_error)?;
        let state = self.daemon.get("/state").await.map_err(js_error)?;
        let pending = pending_interrogatives(&state)?;
        let found = pending.iter().any(|event| is_permission(event, id));
        if !found {
            return Err(Error::from_reason("No matching pending permission"));
        }
        self.daemon
            .post(
                &format!("/interrogative/{id}/respond"),
                json!({"kind":"permission_answer", "granted":granted}),
            )
            .await
            .map_err(js_error)?;
        Ok(())
    }

    #[napi]
    pub async fn answer_request(&self, id: String, answer_json: String) -> Result<()> {
        self.ensure_attached()?;
        let id = uuid::Uuid::parse_str(&id).map_err(js_error)?;
        let answer: Value = serde_json::from_str(&answer_json).map_err(js_error)?;
        let state = self.daemon.get("/state").await.map_err(js_error)?;
        let pending = pending_interrogatives(&state)?;
        let mut matching = pending.iter().filter(|event| {
            event["interrogative_id"]
                .as_str()
                .and_then(|value| uuid::Uuid::parse_str(value).ok())
                == Some(id)
        });
        let event = matching
            .next()
            .ok_or_else(|| Error::from_reason("No matching pending request"))?;
        if matching.next().is_some() {
            return Err(Error::from_reason("Ambiguous pending request"));
        }
        match (event["type"].as_str(), event["interrogative_type"].as_str()) {
            (Some("ask_user_question"), _)
            | (Some("interrogative"), Some("confirmation" | "clarification")) => {
                polytoken_core::questions::validate_answer(event, &answer).map_err(js_error)?
            }
            (Some("interrogative"), Some("goal_proposal" | "plan_handoff")) => {
                polytoken_core::decisions::validate_answer(event, &answer).map_err(js_error)?
            }
            (Some("interrogative"), Some("permission" | "capability")) => {
                polytoken_core::permissions::validate_answer(event, &answer).map_err(js_error)?
            }
            _ => return Err(Error::from_reason("Unsupported pending request")),
        }
        self.daemon
            .post(&format!("/interrogative/{id}/respond"), answer)
            .await
            .map_err(js_error)?;
        Ok(())
    }
}

fn project_history(items: &mut [Value]) {
    let mut calls = HashMap::new();
    for item in items {
        if item["type"] == "assistant" {
            if let Some(blocks) = item["blocks"].as_array_mut() {
                for block in blocks {
                    match block["type"].as_str() {
                        Some("tool_use") => {
                            if let (Some(id), Some(name)) =
                                (block["id"].as_str(), block["name"].as_str())
                            {
                                calls.insert(id.to_owned(), name.to_owned());
                            }
                            if let Some(input) = block.get_mut("input") {
                                *input = polytoken_core::tool_detail::detail(input);
                            }
                        }
                        Some("tool_result") => project_result(block, &calls),
                        _ => {}
                    }
                }
            }
        } else if item["type"] == "tool_result" {
            if let Some(results) = item["results"].as_array_mut() {
                for result in results {
                    project_result(result, &calls);
                }
            } else {
                project_result(item, &calls);
            }
        }
    }
}

fn project_result(result: &mut Value, calls: &HashMap<String, String>) {
    let name = result["call_id"]
        .as_str()
        .or_else(|| result["tool_use_id"].as_str())
        .and_then(|id| calls.get(id));
    let search = if result["is_error"] == true {
        None
    } else {
        let text = result["content_full"]["text"]
            .as_str()
            .or_else(|| result["live_display"]["text"].as_str())
            .or_else(|| result["content"]["text"].as_str())
            .or_else(|| result["content"].as_str());
        let clean = text.map(|text| polytoken_core::tool_detail::redact(&json!(text)));
        name.and_then(|name| {
            clean
                .as_ref()
                .and_then(Value::as_str)
                .and_then(|text| polytoken_core::tool_detail::search(name, text))
                .map(|search| json!(search))
        })
    };
    if let Some(fields) = result.as_object_mut() {
        for (key, value) in fields.iter_mut() {
            if !matches!(
                key.as_str(),
                "type" | "call_id" | "tool_use_id" | "is_error"
            ) {
                *value = polytoken_core::tool_detail::detail(value);
            }
        }
    }
    if let Some(search) = search {
        result["search"] = search;
    }
}

fn rewind_target<'a>(item: &'a Value, call_id: Option<&'a str>) -> Result<RewindTarget<'a>> {
    // The daemon retains the indexed raw record. Projected offsets can skip internal records.
    let index = item["raw_history_index"]
        .as_u64()
        .and_then(|index| index.checked_sub(1));
    match (item["type"].as_str(), index, call_id) {
        (Some("user"), _, None) if item["kind"].is_null() || item["kind"] == "human" => {
            item["prompt_id"]
                .as_str()
                .map(RewindTarget::Prompt)
                .ok_or_else(|| Error::from_reason("Missing prompt ID"))
        }
        (
            Some(
                "compaction_fencepost"
                | "native_compaction_boundary_v1"
                | "context_cleared"
                | "facet_switch",
            ),
            Some(index),
            None,
        ) => Ok(RewindTarget::Boundary(index)),
        (Some("model_switch" | "model_switch_v1" | "model_switch_v2"), Some(index), None)
            if item["facet_to"].is_string() && item["facet_from"] != item["facet_to"] =>
        {
            Ok(RewindTarget::Boundary(index))
        }
        (Some("assistant"), Some(index), call_id) => {
            let mut tools = item["blocks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|block| block["type"] == "tool_use");
            if let Some(call_id) = call_id {
                if !tools
                    .any(|block| block["name"] == "ask_user_question" && block["id"] == call_id)
                {
                    return Err(Error::from_reason("Unknown question"));
                }
                Ok(RewindTarget::Question { index, call_id })
            } else if tools.next().is_some() {
                Ok(RewindTarget::Boundary(index))
            } else {
                Err(Error::from_reason("Missing tool batch"))
            }
        }
        _ => Err(Error::from_reason("Unsupported rewind point")),
    }
}

fn page_number(value: Option<f64>) -> Result<Option<u64>> {
    value.map(safe_integer).transpose()
}

fn safe_integer(number: f64) -> Result<u64> {
    if number.fract() != 0.0 || !(0.0..=9_007_199_254_740_991.0).contains(&number) {
        return Err(Error::from_reason("Expected a non-negative safe integer"));
    }
    Ok(number as u64)
}

fn array_or_empty(value: &Value) -> Value {
    if value.is_null() {
        json!([])
    } else {
        value.clone()
    }
}

fn pending_interrogatives(state: &Value) -> Result<&[Value]> {
    match state.get("pending_interrogatives") {
        None => Ok(&[]),
        Some(Value::Array(pending)) => Ok(pending),
        Some(_) => Err(Error::from_reason("Invalid pending interrogatives")),
    }
}

fn is_permission(event: &Value, id: uuid::Uuid) -> bool {
    event["type"] == "interrogative"
        && event["interrogative_type"] == "permission"
        && event["interrogative_id"]
            .as_str()
            .and_then(|value| uuid::Uuid::parse_str(value).ok())
            == Some(id)
}

impl Session {
    fn ensure_attached(&self) -> Result<()> {
        if *self.detached.borrow() {
            return Err(Error::from_reason("Session is detached"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_redacts_tool_details_and_projects_search_results() {
        let mut items = vec![
            json!({"type":"assistant","blocks":[
                {"type":"text","text":"ordinary message"},
                {"type":"tool_use","id":"a","name":"grep","input":{"pattern":"needle","authorization":"secret","nested":"{\"api_key\":\"key\"}"}},
                {"type":"tool_use","id":"b","name":"glob","input":{}}
            ]}),
            json!({"type":"tool_result","call_id":"a","content":{"text":"src/a.rs:12:3:needle\ncontext"}}),
            json!({"type":"tool_result","results":[
                {"tool_use_id":"b","content":{"text":"src/a.rs\n\nwalk budget exhausted; results are partial"}},
                {"tool_use_id":"other","content":{"text":"{\"nested\":[{\"password\":\"secret\"}]}"}}
            ]}),
        ];
        project_history(&mut items);
        assert_eq!(items[0]["blocks"][0]["text"], "ordinary message");
        assert_eq!(
            items[0]["blocks"][1]["input"]["authorization"],
            "[redacted]"
        );
        assert_eq!(
            items[0]["blocks"][1]["input"]["nested"],
            r#"{"api_key":"[redacted]"}"#
        );
        assert_eq!(
            items[1]["search"],
            json!({"count":2,"partial":false,"locations":[{"path":"src/a.rs","line":12}]})
        );
        assert_eq!(
            items[2]["results"][0]["search"],
            json!({"count":1,"partial":true,"locations":[]})
        );
        assert_eq!(
            items[2]["results"][1]["content"]["text"],
            r#"{"nested":[{"password":"[redacted]"}]}"#
        );
    }

    #[test]
    fn failed_and_large_searches_do_not_advertise_locations() {
        let mut items = vec![
            json!({"type":"assistant","blocks":[{"type":"tool_use","id":"a","name":"glob","input":{}}]}),
            json!({"type":"tool_result","call_id":"a","is_error":true,"content":{"text":"failure"}}),
            json!({"type":"tool_result","call_id":"a","content":{"text":(0..11).map(|i| format!("{i}.rs")).collect::<Vec<_>>().join("\n")}}),
        ];
        project_history(&mut items);
        assert!(items[1].get("search").is_none());
        assert_eq!(
            items[2]["search"],
            json!({"count":11,"partial":false,"locations":[]})
        );
    }

    #[test]
    fn only_the_pending_permission_can_be_answered() {
        let id = uuid::Uuid::parse_str("134ff91b-d4e1-4eda-9ab7-04a0de50b256")
            .expect("fixture is a UUID");
        let mut event = json!({
            "type": "interrogative",
            "interrogative_type": "permission",
            "interrogative_id": id.to_string(),
        });
        assert!(is_permission(&event, id));
        event["interrogative_type"] = json!("capability");
        assert!(!is_permission(&event, id));
        event["interrogative_type"] = json!("permission");
        event["interrogative_id"] = json!("4c2ee826-89cc-480f-a25f-b43e3ed0e8b3");
        assert!(!is_permission(&event, id));
    }

    #[test]
    fn missing_state_arrays_are_empty_without_hiding_invalid_values() {
        assert_eq!(array_or_empty(&Value::Null), json!([]));
        assert_eq!(array_or_empty(&json!([1])), json!([1]));
        assert_eq!(array_or_empty(&json!("invalid")), json!("invalid"));
        assert!(pending_interrogatives(&json!({})).unwrap().is_empty());
        assert_eq!(
            pending_interrogatives(&json!({"pending_interrogatives": [1]})).unwrap(),
            &[json!(1)]
        );
        assert!(pending_interrogatives(&json!({"pending_interrogatives": null})).is_err());
    }

    #[test]
    fn page_numbers_reject_unsafe_javascript_numbers() {
        assert_eq!(page_number(None).unwrap(), None);
        assert_eq!(page_number(Some(0.0)).unwrap(), Some(0));
        assert_eq!(page_number(Some(42.0)).unwrap(), Some(42));
        for value in [-1.0, 1.5, f64::NAN, f64::INFINITY, 9_007_199_254_740_992.0] {
            assert!(page_number(Some(value)).is_err());
        }
    }
}
