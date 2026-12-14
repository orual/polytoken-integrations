use agent_client_protocol::v1::schema as acp;
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Method, Response, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::process::Command;

#[derive(Deserialize)]
struct Summary {
    session_id: String,
    project_path: Option<PathBuf>,
    effective_title: Option<String>,
    last_activity_at: String,
    has_metadata: bool,
    is_live: bool,
}

impl Summary {
    fn matches(&self, root: Option<&Path>, pinned: Option<&str>) -> bool {
        self.has_metadata
            && pinned.is_none_or(|id| id == self.session_id)
            && self.project_path.as_deref().is_some_and(|path| {
                path.is_absolute()
                    && path.is_dir()
                    && root.is_none_or(|root| path.canonicalize().is_ok_and(|p| p == root))
            })
    }
}

#[derive(Debug, Default)]
pub struct Launch {
    pub existing: Option<String>,
    model: Option<String>,
    facet: Option<String>,
}

impl Launch {
    pub fn parse(mut args: impl Iterator<Item = String>) -> Result<Self> {
        let mut launch = Self::default();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--model" if launch.model.is_none() => {
                    launch.model = Some(args.next().context("Missing model")?)
                }
                "--facet" if launch.facet.is_none() => {
                    launch.facet = Some(args.next().context("Missing facet")?)
                }
                _ if !arg.starts_with('-') && launch.existing.is_none() => {
                    launch.existing = Some(arg)
                }
                _ => bail!(
                    "Usage: polytoken-attach-acp [SESSION_ID | [--model MODEL] [--facet FACET]]"
                ),
            }
        }
        ensure!(
            launch.existing.is_none() || (launch.model.is_none() && launch.facet.is_none()),
            "Model and facet overrides apply only to new sessions"
        );
        Ok(launch)
    }

    async fn start(&self, cwd: &Path, command: &mut Command) -> Result<String> {
        command
            .arg("--working-dir")
            .arg(cwd)
            .args(["new", "--no-attach"]);
        if let Some(model) = &self.model {
            command.arg(format!("--model={model}"));
        }
        if let Some(facet) = &self.facet {
            command.arg(format!("--facet={facet}"));
        }
        let output = command
            .stdin(std::process::Stdio::null())
            .output()
            .await
            .context("Cannot run polytoken")?;
        check_scratch_startup(&output)?;
        ensure!(
            output.status.success(),
            "Polytoken startup failed ({}). Check `polytoken sessions` before retrying; complete first-run setup in a terminal.",
            output.status
        );
        started_id(std::str::from_utf8(&output.stdout)?).map(str::to_owned)
    }

    async fn summaries(&self, cwd: Option<&Path>) -> Result<Vec<Summary>> {
        let root = cwd.map(Path::canonicalize).transpose()?;
        let output = Command::new("polytoken")
            .args(["sessions", "--all", "--format", "json"])
            .output()
            .await
            .context("Cannot run polytoken")?;
        ensure!(
            output.status.success(),
            "Failed to discover Polytoken history"
        );
        let mut rows: Vec<Summary> = serde_json::from_slice(&output.stdout)?;
        rows.retain(|row| row.matches(root.as_deref(), self.existing.as_deref()));
        Ok(rows)
    }

    pub async fn list(&self, req: acp::ListSessionsRequest) -> Result<acp::ListSessionsResponse> {
        ensure!(req.cursor.is_none(), "Unexpected session cursor");
        let rows = self.summaries(req.cwd.as_deref()).await?;
        let sessions = rows
            .into_iter()
            .filter_map(|row| {
                let title = row
                    .effective_title
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| row.session_id.clone());
                Some(
                    acp::SessionInfo::new(row.session_id, row.project_path?)
                        .title(title)
                        .updated_at(row.last_activity_at),
                )
            })
            .collect();
        Ok(acp::ListSessionsResponse::new(sessions))
    }

    async fn resume(
        &self,
        id: &str,
        cwd: &Path,
        servers: &mut Vec<acp::McpServer>,
    ) -> Result<Option<crate::mcp::Bridge>> {
        // Validate against the saved project before allowing `continue` to run
        // any project-specific startup logic.
        let row = self
            .summaries(Some(cwd))
            .await?
            .into_iter()
            .find(|row| row.session_id == id)
            .context("No matching session in this project")?;
        if row.is_live {
            return Ok(None);
        }
        let mut command = Command::new("polytoken");
        let bridge = crate::mcp::Bridge::prepare(&mut command, cwd, std::mem::take(servers))?;
        let output = command
            .args(["continue", "--no-attach", "--", id])
            .stdin(std::process::Stdio::null())
            .output()
            .await?;
        check_scratch_startup(&output)?;
        ensure!(
            output.status.success(),
            "Could not resume {id}; check `polytoken sessions`"
        );
        ensure!(
            started_id(std::str::from_utf8(&output.stdout)?)? == id,
            "Unexpected resumed session"
        );
        Ok(bridge)
    }

    pub async fn connect(
        &self,
        cwd: &Path,
        requested: Option<&str>,
        mut servers: Vec<acp::McpServer>,
    ) -> Result<(String, Daemon, Response)> {
        ensure!(
            cwd.is_absolute() && cwd.is_dir(),
            "Expected an absolute project directory"
        );
        let (id, bridge) = match (requested, self.existing.as_ref()) {
            (Some(id), _) => (id.to_owned(), self.resume(id, cwd, &mut servers).await?),
            (None, Some(id)) => (id.clone(), None),
            (None, None) => {
                let mut command = Command::new("polytoken");
                let bridge =
                    crate::mcp::Bridge::prepare(&mut command, cwd, std::mem::take(&mut servers))?;
                (self.start(cwd, &mut command).await?, bridge)
            }
        };
        let (daemon, events) = async {
            let daemon = Daemon::attach(&id, cwd, bridge, servers).await?;
            if requested.is_none() && self.existing.is_none() {
                Daemon::json(
                    daemon
                        .request(Method::POST, "/client-context")
                        .json(&json!({"harness_type":"acp","orchestrators":[]})),
                )
                .await?;
            }
            let events = daemon.events().await?;
            Ok::<_, anyhow::Error>((daemon, events))
        }
        .await
        .with_context(|| format!("Could not connect to Polytoken session {id}"))?;
        Ok((id, daemon, events))
    }
}

fn check_scratch_startup(output: &std::process::Output) -> Result<()> {
    ensure!(
        output.status.success()
            || !String::from_utf8_lossy(&output.stderr).contains("scratch directory"),
        "Polytoken could not initialize session scratch space. Check that the daemon can create private directories and set their permissions in session storage."
    );
    Ok(())
}

fn started_id(stdout: &str) -> Result<&str> {
    let mut ids = stdout.lines().filter_map(|line| {
        let (id, port) = line
            .trim()
            .strip_prefix("session_id=")?
            .split_once(" port=")?;
        (!id.is_empty() && !id.contains(char::is_whitespace) && port.parse::<u16>().ok()? != 0)
            .then_some(id)
    });
    let id = ids
        .next()
        .context("Missing launch identity; check `polytoken sessions` before retrying")?;
    ensure!(
        ids.next().is_none(),
        "Ambiguous session launch; check `polytoken sessions`"
    );
    Ok(id)
}

#[derive(Deserialize)]
struct Session {
    session_id: String,
    project_path: PathBuf,
    credential_file_path: Option<PathBuf>,
    port: Option<u16>,
}

fn credential(path: &Path) -> Result<String> {
    ensure!(path.is_absolute(), "Expected absolute credential path");
    let parent = path
        .parent()
        .context("Missing credential directory")?
        .symlink_metadata()?;
    let uid = unsafe { libc::geteuid() };
    ensure!(
        parent.is_dir() && parent.uid() == uid && parent.mode() & 0o077 == 0,
        "Insecure credential directory"
    );
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.uid() == uid && meta.mode() & 0o777 == 0o600 && meta.len() <= 16384,
        "Insecure credential"
    );
    let data: Value = serde_json::from_reader(file)?;
    ensure!(
        data["version"] == 1 && data["kind"] == "polytoken-daemon-credential",
        "Invalid daemon credential"
    );
    Ok(data["token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .context("Missing daemon token")?
        .to_owned())
}

pub struct Daemon {
    _bridge: Option<crate::mcp::Bridge>,
    pub root: PathBuf,
    // Local to this adapter attachment; never mutate another client's preferences.
    pub display: tokio::sync::watch::Sender<crate::config::DisplayOptions>,
    client: Client,
    port: u16,
    token: String,
}

impl Daemon {
    async fn attach(
        id: &str,
        cwd: &Path,
        bridge: Option<crate::mcp::Bridge>,
        servers: Vec<acp::McpServer>,
    ) -> Result<Self> {
        let output = Command::new("polytoken")
            .args(["sessions", "--format", "json"])
            .output()
            .await
            .context("Cannot run polytoken")?;
        ensure!(output.status.success(), "Failed to list Polytoken sessions");
        let sessions: Vec<Session> = serde_json::from_slice(&output.stdout)?;
        let session = sessions
            .into_iter()
            .find(|s| s.session_id == id)
            .context("Session not running")?;
        ensure!(
            cwd.is_absolute() && cwd.canonicalize()? == session.project_path.canonicalize()?,
            "Editor and Polytoken project roots must match"
        );
        let mut daemon = Self {
            _bridge: bridge,
            root: cwd.canonicalize()?,
            display: tokio::sync::watch::Sender::new(Default::default()),
            client: Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .build()?,
            port: session.port.context("Missing daemon port")?,
            token: credential(
                &session
                    .credential_file_path
                    .context("No local daemon credential")?,
            )?,
        };
        let health = daemon.get("/health").await?;
        ensure!(health["session_id"] == id, "Daemon session ID mismatch");
        if let Some(bridge) = &mut daemon._bridge {
            if bridge.publish(&health).is_err() {
                eprintln!("Could not register MCP bridge for future reattachment");
            }
        } else if !servers.is_empty() {
            match crate::mcp::Bridge::reclaim(cwd, servers, &health) {
                Ok(Some((bridge, routes))) => {
                    daemon._bridge = Some(bridge);
                    daemon.reconnect_bridges(routes).await;
                }
                Ok(None) => {}
                Err(_) => eprintln!("Could not reclaim MCP bridge; leaving existing servers alone"),
            }
        }
        Ok(daemon)
    }

    async fn reconnect_bridges(&self, routes: std::collections::BTreeSet<String>) {
        if routes.is_empty() {
            return;
        }
        let Ok(state) = self.get("/state").await else {
            return;
        };
        let bridges = state["mcp_servers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|server| {
                let name = server["server_name"].as_str()?;
                routes
                    .contains(name)
                    .then_some((name, server["status"].as_str()?))
            })
            .collect::<Vec<_>>();
        let disabled = if bridges.iter().any(|(_, status)| *status == "disabled") {
            tokio::time::timeout(Duration::from_secs(5), crate::history::disabled_mcp(self))
                .await
                .ok()
                .and_then(Result::ok)
        } else {
            None
        };
        for (name, status) in bridges {
            let post = async |action: &str| {
                self.control(Method::POST, &format!("/mcp/{name}/{action}"), None)
                    .await
            };
            match status {
                "connected" => {
                    // A dead stdio pipe can still appear connected until the next call.
                    if post("disconnect").await.is_err() {
                        continue;
                    }
                }
                "disconnected" => {}
                // Fail closed when we couldn't verify the user's last choice.
                "disabled" if disabled.as_ref().is_some_and(|names| !names.contains(name)) => {}
                _ => continue,
            }
            if post("reconnect").await.is_err() {
                eprintln!("Could not reconnect MCP bridge {name}");
            }
        }
    }

    fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        self.client
            .request(method, format!("http://127.0.0.1:{}{path}", self.port))
            .bearer_auth(&self.token)
    }

    pub async fn events(&self) -> Result<Response> {
        let response = tokio::time::timeout(
            Duration::from_secs(10),
            self.request(Method::GET, "/events")
                .header("Accept", "text/event-stream")
                .send(),
        )
        .await??;
        ensure!(
            response.status().is_success()
                && response
                    .headers()
                    .get("content-type")
                    .is_some_and(|v| v.as_bytes().starts_with(b"text/event-stream")),
            "Cannot open event stream"
        );
        Ok(response)
    }

    pub(crate) async fn get(&self, path: &str) -> Result<Value> {
        Self::json(self.request(Method::GET, path)).await
    }

    pub(crate) async fn configure(&self, path: &str, body: Value) -> Result<Value> {
        self.control(Method::POST, path, Some(body))
            .await
            .map(|(_, body)| body)
    }

    /// Control routes have their own schemas, including empty and queued
    /// acknowledgements. Do not add prompt operation fields to these requests.
    pub(crate) async fn control(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(reqwest::StatusCode, Value)> {
        let mut request = self.request(method, path);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.timeout(Duration::from_secs(30)).send().await?;
        let status = response.status();
        let bytes = response.bytes().await?;
        if !status.is_success() {
            let error = serde_json::from_slice::<Value>(&bytes).unwrap_or_default();
            let reason = error["message"]
                .as_str()
                .or_else(|| error["code"].as_str())
                .unwrap_or("request rejected");
            bail!(
                "Polytoken returned {status}: {}",
                reason.chars().take(512).collect::<String>()
            );
        }
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)?
        };
        Ok((status, body))
    }

    pub async fn cancel(&self, prompt: Option<&str>) -> Result<Option<String>> {
        // Attached sessions and notification-driven follow-ups can be active
        // without an outstanding ACP request. Never send an untargeted stop.
        let (id, generation) = if let Some(id) = prompt {
            (id.to_owned(), None)
        } else {
            let snapshot = self.get("/sync").await?;
            let turn = &snapshot["turn"];
            if turn.is_null() || turn["phase"] == "idle" {
                return Ok(None);
            }
            let id = turn["prompt_id"]
                .as_str()
                .context("Missing active prompt ID")?;
            let generation = turn["generation"]
                .as_u64()
                .context("Missing turn generation")?;
            (id.to_owned(), Some(generation))
        };
        let target = json!({"prompt_id":id,"generation":generation});
        let reply = Self::json(self.request(Method::POST, "/turn/cancel").json(&target)).await?;
        ensure!(reply["prompt_id"] == id, "Unexpected cancellation target");
        match reply["status"].as_str() {
            Some("cancel_requested") => Ok(Some(id)),
            Some("already_terminal") => Ok(None),
            _ => bail!("Unrecognized cancellation response"),
        }
    }

    pub async fn idle_snapshot(&self) -> Result<Option<Value>> {
        let snapshot = self.get("/sync").await?;
        let turn = &snapshot["turn"];
        // The sync authority can be idle while the turn slot is still
        // locked. Posting in that window admits a coalescible daemon input,
        // not an independent ACP turn with its own outcome.
        if (!turn.is_null() && turn["phase"] != "idle")
            || self.get("/state").await?["turn_in_flight"] == true
        {
            return Ok(None);
        }
        Ok(Some(snapshot))
    }

    pub async fn prompt(&self, body: Value, snapshot: Value) -> Result<Value> {
        self.post_synced("/prompt", body, snapshot).await
    }

    pub async fn post(&self, path: &str, body: Value) -> Result<Value> {
        // A human may take longer to answer than the daemon's operation window.
        self.post_synced(path, body, self.get("/sync").await?).await
    }

    async fn post_synced(&self, path: &str, mut body: Value, snapshot: Value) -> Result<Value> {
        ensure!(
            snapshot["version"] == 1,
            "Unrecognized Polytoken sync protocol"
        );
        let operation = uuid::Uuid::new_v4().to_string();
        let window = &snapshot["operation_window"];
        if !window.is_null() {
            let epoch = snapshot["daemon_epoch"].as_str().context("Missing epoch")?;
            let token = window["token"].as_str().context("Missing window token")?;
            ensure!(window["window_id"].is_string(), "Missing window ID");
            body["operation_context"] =
                json!({"daemon_epoch":epoch,"window":token,"operation":operation});
        }
        let response = self
            .request(Method::POST, path)
            .json(&body)
            .timeout(Duration::from_secs(15))
            .send()
            .await?;
        let status = response.status();
        ensure!(status.is_success(), "Daemon returned {status}");
        let bytes = response.bytes().await?;
        // Plugin-owned questions can still return an empty 200 with an operation context.
        if path.starts_with("/interrogative/") && status == 200 && bytes.is_empty() {
            return Ok(Value::Null);
        }
        let reply: Value = serde_json::from_slice(&bytes)?;
        if !window.is_null() {
            let result = &reply["operation_result"];
            ensure!(
                result["operation"] == operation
                    && result["window_id"] == window["window_id"]
                    && result["daemon_epoch"] == snapshot["daemon_epoch"]
                    && result["status"] == "completed",
                "Daemon did not confirm operation; check Polytoken before retrying"
            );
        }
        Ok(reply)
    }

    async fn json(request: reqwest::RequestBuilder) -> Result<Value> {
        let response = request.timeout(Duration::from_secs(15)).send().await?;
        ensure!(
            response.status().is_success(),
            "Daemon returned {}",
            response.status()
        );
        Ok(response.json().await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_identity_is_unambiguous() {
        assert_eq!(
            started_id("notice\nsession_id=abc-test port=3325\n").unwrap(),
            "abc-test"
        );
        assert!(started_id("session_id=abc port=0").is_err());
        assert!(started_id("session_id=a port=1\nsession_id=b port=2").is_err());
        assert!(started_id("failed").is_err());
    }

    #[test]
    fn attach_never_mutates_startup_options() {
        let parse = |args: &str| Launch::parse(args.split_whitespace().map(str::to_owned));
        assert!(parse("").unwrap().existing.is_none());
        assert_eq!(parse("live").unwrap().existing.as_deref(), Some("live"));
        assert!(parse("--facet plan --model example").is_ok());
        assert!(parse("live --facet plan").is_err());
        assert!(parse("--model").is_err());
        assert!(parse("--auto-approve").is_err());
    }
}
