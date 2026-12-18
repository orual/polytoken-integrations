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

pub mod attribution;
pub mod commands;
pub mod comments;
pub mod decisions;
pub mod history;
pub mod history_images;
pub mod permissions;
pub mod plans;
pub mod questions;
pub mod settings;
pub mod tool_detail;

#[derive(Debug, Deserialize)]
pub struct Summary {
    pub session_id: String,
    pub project_path: Option<PathBuf>,
    pub effective_title: Option<String>,
    pub last_activity_at: String,
    pub has_metadata: bool,
    pub is_live: bool,
    #[serde(default)]
    pub starred: bool,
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

// Remote extension hosts often inherit a PATH that omits the installer’s
// default directory. Never change the environment of the shared Node process.
pub fn cli_path() -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let home = std::env::home_dir();
    std::env::split_paths(&path)
        .chain(home.iter().map(|dir| dir.join(".local/bin")))
        .chain(home.iter().map(|dir| dir.join("bin")))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("polytoken"))
        .find(|file| {
            file.is_file() && rustix::fs::access(file, rustix::fs::Access::EXEC_OK).is_ok()
        })
}

pub fn cli_command() -> Command {
    Command::new(cli_path().unwrap_or_else(|| "polytoken".into()))
}

#[derive(Debug, Default)]
pub struct Launch {
    pub existing: Option<String>,
    pub model: Option<String>,
    pub facet: Option<String>,
}

impl Launch {
    pub async fn start(&self, cwd: &Path, command: &mut Command) -> Result<String> {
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

    pub async fn list(&self, cwd: Option<&Path>) -> Result<Vec<Summary>> {
        let root = cwd.map(Path::canonicalize).transpose()?;
        let output = cli_command()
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

    pub async fn resume<T>(
        &self,
        id: &str,
        cwd: &Path,
        prepare: impl FnOnce(&mut Command) -> Result<T>,
    ) -> Result<Option<T>> {
        // Validate against the saved project before allowing `continue` to run
        // any project-specific startup logic.
        let row = self
            .list(Some(cwd))
            .await?
            .into_iter()
            .find(|row| row.session_id == id)
            .context("No matching session in this project")?;
        if row.is_live {
            return Ok(None);
        }
        let mut command = cli_command();
        let prepared = prepare(&mut command)?;
        let output = command
            .args(["continue", "--no-attach", "--", id])
            .stdin(std::process::Stdio::null())
            .output()
            .await?;
        check_scratch_startup(&output)?;
        if !output.status.success()
            && String::from_utf8_lossy(&output.stderr).contains("(retry_hint=recent_daemon_exit)")
        {
            bail!("Daemon exited recently. Retry in five seconds. (retry_hint=recent_daemon_exit)");
        }
        ensure!(
            output.status.success(),
            "Could not resume {id}; check `polytoken sessions`"
        );
        ensure!(
            started_id(std::str::from_utf8(&output.stdout)?)? == id,
            "Unexpected resumed session"
        );
        Ok(Some(prepared))
    }

    pub async fn connect(&self, cwd: &Path, requested: Option<&str>) -> Result<(String, Daemon)> {
        ensure!(
            cwd.is_absolute() && cwd.is_dir(),
            "Expected an absolute project directory"
        );
        let id = match (requested, self.existing.as_ref()) {
            (Some(id), _) => {
                self.resume(id, cwd, |_| Ok(())).await?;
                id.to_owned()
            }
            (None, Some(id)) => id.clone(),
            (None, None) => self.start(cwd, &mut cli_command()).await?,
        };
        let daemon = Daemon::attach(&id, cwd)
            .await
            .with_context(|| format!("Could not connect to Polytoken session {id}"))?;
        Ok((id, daemon))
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
pub struct LiveSession {
    pub session_id: String,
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
    pub root: PathBuf,
    client: Client,
    port: u16,
    token: String,
    health: Value,
}

enum ReceiptPolicy {
    Once,
    RecoverPrompt,
}

impl LiveSession {
    pub async fn list() -> Result<Vec<Self>> {
        let output = cli_command()
            .args(["sessions", "--format", "json"])
            .output()
            .await
            .context("Cannot run polytoken")?;
        ensure!(output.status.success(), "Failed to list Polytoken sessions");
        Ok(serde_json::from_slice(&output.stdout)?)
    }

    pub async fn connect(&self, cwd: &Path) -> Result<Daemon> {
        ensure!(
            cwd.is_absolute() && cwd.canonicalize()? == self.project_path.canonicalize()?,
            "Editor and Polytoken project roots must match"
        );
        let mut daemon = Daemon {
            root: cwd.canonicalize()?,
            client: Daemon::client_builder().build()?,
            port: self.port.context("Missing daemon port")?,
            token: credential(
                self.credential_file_path
                    .as_deref()
                    .context("No local daemon credential")?,
            )?,
            health: Value::Null,
        };
        let health = daemon.get("/health").await?;
        ensure!(
            health["session_id"] == self.session_id,
            "Daemon session ID mismatch"
        );
        daemon.health = health;
        Ok(daemon)
    }
}

impl Daemon {
    pub async fn attach(id: &str, cwd: &Path) -> Result<Self> {
        LiveSession::list()
            .await?
            .into_iter()
            .find(|s| s.session_id == id)
            .context("Session not running")?
            .connect(cwd)
            .await
    }

    pub fn health(&self) -> &Value {
        &self.health
    }

    pub async fn set_client_context(&self, context: Value) -> Result<Value> {
        Self::json(self.request(Method::POST, "/client-context").json(&context)).await
    }

    fn client_builder() -> reqwest::ClientBuilder {
        Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(5))
    }

    fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        self.request_with(&self.client, method, path)
    }

    fn request_with(&self, client: &Client, method: Method, path: &str) -> reqwest::RequestBuilder {
        client
            .request(method, format!("http://127.0.0.1:{}{path}", self.port))
            .bearer_auth(&self.token)
    }

    pub async fn events(&self) -> Result<Response> {
        // The daemon sends SSE comments every 25s. Count bytes before parsing
        // discards those comments. Foreground shells can be silent indefinitely.
        let client = Self::client_builder()
            .read_timeout(Duration::from_secs(75))
            .build()?;
        let response = tokio::time::timeout(
            Duration::from_secs(10),
            self.request_with(&client, Method::GET, "/events")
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

    pub async fn get(&self, path: &str) -> Result<Value> {
        Self::json(self.request(Method::GET, path)).await
    }

    pub async fn search_files(&self, query: &str) -> Result<Value> {
        Self::json(
            self.request(Method::GET, "/files")
                .query(&[("query", query), ("limit", "30")]),
        )
        .await
    }

    pub async fn configure(&self, path: &str, body: Value) -> Result<Value> {
        self.control(Method::POST, path, Some(body))
            .await
            .map(|(_, body)| body)
    }

    /// Control routes have their own schemas, including empty and queued
    /// acknowledgements. Do not add prompt operation fields to these requests.
    pub async fn control(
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

    pub async fn terminate_if_unattached(&self) -> Result<()> {
        let (_, reply) = self
            .control(Method::POST, "/terminate?only_if_unattached=true", None)
            .await?;
        ensure!(
            reply["status"] == "terminating",
            "Unexpected shutdown response"
        );
        Ok(())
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

    pub async fn snapshot(&self) -> Result<Value> {
        self.get("/sync").await
    }

    pub async fn withdraw_newest(&self, revision: u64) -> Result<Value> {
        let (_, response) = self
            .control(
                Method::DELETE,
                "/turn/input/newest",
                Some(json!({"expected_queue_revision": revision, "content": ""})),
            )
            .await?;
        response
            .get("dequeued_item")
            .filter(|item| item["content"].is_string())
            .cloned()
            .context("The message is no longer queued")
    }

    pub async fn jobs(&self) -> Result<Value> {
        self.get("/jobs").await
    }

    pub async fn local_shell(&self, command: &str, shared_with_agent: bool) -> Result<Value> {
        ensure!(!command.trim().is_empty(), "Empty shell command");
        // The response arrives when the foreground command exits, not on admission.
        let response = self
            .request(Method::POST, "/local-shell")
            .json(&json!({ "command": command, "shared_with_agent": shared_with_agent }))
            .send()
            .await
            .context("Lost the shell response. Check the command's effects before retrying")?;
        match response.status() {
            reqwest::StatusCode::OK => Ok(response.json().await?),
            reqwest::StatusCode::CONFLICT => {
                bail!("Wait for the current turn before sharing output")
            }
            reqwest::StatusCode::UNPROCESSABLE_ENTITY => {
                bail!("Shell mode requires a foreground command without a trailing &")
            }
            status => bail!("Shell request failed ({status}). Check before retrying"),
        }
    }

    pub async fn delete_todo(&self, id: u64) -> Result<()> {
        self.control(Method::DELETE, &format!("/todos/{id}"), None)
            .await?;
        Ok(())
    }

    pub async fn cancel_job(&self, handle: &str) -> Result<()> {
        validate_handle(handle)?;
        self.control(Method::POST, &format!("/job/{handle}/cancel"), None)
            .await?;
        Ok(())
    }

    pub async fn job_output(
        &self,
        handle: &str,
        channel: &str,
        offset: Option<u64>,
        limit: Option<u64>,
    ) -> Result<Value> {
        validate_handle(handle)?;
        ensure!(
            matches!(channel, "stdout" | "stderr"),
            "Invalid output channel"
        );
        ensure!(
            offset.is_none_or(|value| value <= u32::MAX as u64),
            "Invalid output offset"
        );
        let limit = limit.unwrap_or(32 * 1024);
        ensure!(limit <= 32 * 1024, "Output limit exceeds 32 KiB");
        let mut request = self
            .request(Method::GET, &format!("/job/{handle}/output"))
            .query(&[("channel", channel)]);
        if let Some(offset) = offset {
            request = request.query(&[("offset", offset)]);
        }
        request = request.query(&[("limit", limit)]);
        Self::json(request).await
    }

    pub async fn subagent_history(
        &self,
        handle: &str,
        offset: Option<u64>,
        limit: Option<u64>,
    ) -> Result<Value> {
        validate_handle(handle)?;
        ensure!(
            offset.is_none_or(|value| value <= u32::MAX as u64),
            "Invalid history offset"
        );
        let limit = limit.unwrap_or(128);
        ensure!(limit <= 128, "History limit exceeds 128 items");
        let mut request = self.request(Method::GET, &format!("/subagent/{handle}/history"));
        if let Some(offset) = offset {
            request = request.query(&[("offset", offset)]);
        }
        request = request.query(&[("limit", limit)]);
        Self::json(request).await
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
        // A delayed retry could queue a prompt that requires an independent turn.
        self.post_synced("/prompt", body, snapshot, ReceiptPolicy::Once)
            .await
    }

    pub async fn post(&self, path: &str, body: Value) -> Result<Value> {
        // A human may take longer to answer than the daemon's operation window.
        let policy = if path == "/prompt" {
            ReceiptPolicy::RecoverPrompt
        } else {
            ReceiptPolicy::Once
        };
        self.post_synced(path, body, self.get("/sync").await?, policy)
            .await
    }

    async fn post_synced(
        &self,
        path: &str,
        mut body: Value,
        snapshot: Value,
        policy: ReceiptPolicy,
    ) -> Result<Value> {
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
        let unconfirmed = if path == "/prompt" {
            "Delivery unknown. Check the transcript and queue before resending"
        } else {
            "Daemon response lost. Check Polytoken before retrying"
        };
        // A lost receipt can only be recovered with the original signed window,
        // epoch, operation ID and payload. Never re-sync or fall back to legacy.
        let recover = !window.is_null() && matches!(policy, ReceiptPolicy::RecoverPrompt);
        let mut replay = false;
        let (status, bytes) = loop {
            let response = self
                .request(Method::POST, path)
                .json(&body)
                .timeout(Duration::from_secs(15))
                .send()
                .await;
            let error = match response {
                Ok(response) => {
                    let status = response.status();
                    if !status.is_success() {
                        ensure!(
                            !replay && !status.is_server_error(),
                            "{unconfirmed} ({status})"
                        );
                        bail!("Daemon returned {status}");
                    }
                    match response.bytes().await {
                        Ok(bytes) => break (status, bytes),
                        Err(error) => error,
                    }
                }
                Err(error) => error,
            };
            if !recover || replay || error.is_connect() {
                return Err(error).context(unconfirmed);
            }
            replay = true;
        };
        // Plugin-owned questions can still return an empty 200 with an operation context.
        if path.starts_with("/interrogative/") && status == 200 && bytes.is_empty() {
            return Ok(Value::Null);
        }
        let reply: Value = serde_json::from_slice(&bytes).context(unconfirmed)?;
        if !window.is_null() {
            let result = &reply["operation_result"];
            ensure!(
                result["operation"] == operation
                    && result["window_id"] == window["window_id"]
                    && result["daemon_epoch"] == snapshot["daemon_epoch"]
                    && result["status"] == "completed",
                "{unconfirmed}: daemon did not confirm operation"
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

fn validate_handle(handle: &str) -> Result<()> {
    ensure!(
        !handle.is_empty()
            && handle != "."
            && handle != ".."
            && handle
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-' | b'.')),
        "Invalid job handle"
    );
    Ok(())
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
    fn job_handles_cannot_change_the_request_target() {
        assert!(validate_handle("worker:thinker-name").is_ok());
        for handle in [
            "",
            ".",
            "..",
            "../jobs",
            "x?channel=stderr",
            "x%2f..",
            "x#y",
            "x\\y",
        ] {
            assert!(validate_handle(handle).is_err(), "{handle:?}");
        }
    }

    #[tokio::test]
    async fn job_monitoring_uses_authenticated_read_only_routes() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("local listener");
        let port = listener.local_addr().expect("listener address").port();
        let server = std::thread::spawn(move || {
            let responses = [
                r#"[{"handle":"worker:one","kind":"subagent"}]"#,
                r#"{"handle":"worker:one","channel":"stderr","offset":4,"limit":2,"total":6,"content":"ok"}"#,
                r#"[{"role":"assistant","content":"hello"}]"#,
            ];
            let mut requests = Vec::new();
            for body in responses {
                let (mut stream, _) = listener.accept().expect("client connection");
                let mut request = [0; 4096];
                let n = stream.read(&mut request).expect("HTTP request");
                requests.push(String::from_utf8_lossy(&request[..n]).into_owned());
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
            client: Client::builder().no_proxy().build().expect("HTTP client"),
            port,
            token: "test-token".to_owned(),
            health: Value::Null,
        };
        assert_eq!(
            daemon.jobs().await.expect("jobs")[0]["handle"],
            "worker:one"
        );
        let page = daemon
            .job_output("worker:one", "stderr", Some(4), Some(2))
            .await
            .expect("output page");
        assert_eq!(page["content"], "ok");
        let history = daemon
            .subagent_history("worker:one", Some(3), Some(5))
            .await
            .expect("subagent history");
        assert_eq!(history[0]["content"], "hello");
        assert!(
            daemon
                .job_output("../jobs", "stdout", None, None)
                .await
                .is_err()
        );
        assert!(
            daemon
                .job_output("worker:one", "stdout&limit=1", None, None)
                .await
                .is_err()
        );
        assert!(
            daemon
                .job_output("x", "stdout", Some(u32::MAX as u64 + 1), None)
                .await
                .is_err()
        );
        assert!(
            daemon
                .job_output("x", "stdout", None, Some(32769))
                .await
                .is_err()
        );
        assert!(daemon.subagent_history("x", None, Some(129)).await.is_err());
        assert!(
            daemon
                .subagent_history("x", Some(u32::MAX as u64 + 1), None)
                .await
                .is_err()
        );

        let requests = server.join().expect("server thread");
        assert!(requests[0].starts_with("GET /jobs HTTP/1.1\r\n"));
        assert!(requests[1].starts_with(
            "GET /job/worker:one/output?channel=stderr&offset=4&limit=2 HTTP/1.1\r\n"
        ));
        assert!(
            requests[2]
                .starts_with("GET /subagent/worker:one/history?offset=3&limit=5 HTTP/1.1\r\n")
        );
        for request in requests {
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("authorization: bearer test-token\r\n")
            );
        }
    }
}
