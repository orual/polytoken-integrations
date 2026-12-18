//! Per-attachment stdio MCP broker. Polytoken launches the same binary in
//! relay mode. Only the socket address crosses the daemon process boundary.
use agent_client_protocol::v1::schema::{McpServer, McpServerStdio};
use anyhow::{Context, Result, bail, ensure};
use iddqd::{BiHashItem, BiHashMap, IdOrdItem, IdOrdMap, bi_upcast, id_upcast};
use rmcp::{
    ErrorData, RoleClient, RoleServer, ServerHandler, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResult, ClientRequest, ListToolsResult,
        PaginatedRequestParams, Request, ServerCapabilities, ServerInfo, ServerResult, Tool,
    },
    service::{RequestContext, RunningService},
};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::BTreeSet,
    fs::{self, File, OpenOptions},
    hash::RandomState,
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, copy},
    net::{UnixListener, UnixStream},
    process::{Child, Command},
    task::{JoinHandle, JoinSet},
};

const SOCKET: &str = "POLYTOKEN_ACP_SOCKET";

struct CatalogServer(McpServerStdio);

impl IdOrdItem for CatalogServer {
    type Key<'a> = &'a str;

    fn key(&self) -> &str {
        &self.0.name
    }

    id_upcast!();
}

pub struct Bridge {
    task: JoinHandle<()>,
    socket: PathBuf,
    // Keep the lock through socket removal even if the listener exits early.
    _owner: Arc<File>,
    pending: Option<tempfile::TempPath>,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.task.abort();
        if self.socket.is_absolute() {
            let _ = fs::remove_file(&self.socket);
        }
    }
}

// A new relay launched by a still-running daemon can rendezvous even if the
// original pathname was lost. Linux abstract sockets vanish with their owner;
// on macOS use the same private directory and cleanup as normal sockets.
fn recovery_socket(pid: u32) -> Result<PathBuf> {
    if cfg!(target_os = "linux") {
        let uid = unsafe { libc::geteuid() };
        Ok(PathBuf::from(format!("\0polytoken-acp-{uid}-{pid}")))
    } else {
        Ok(runtime_dir()?.join(format!("recovery-{pid}")))
    }
}

fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
}

fn runtime_dir() -> Result<PathBuf> {
    let uid = unsafe { libc::geteuid() };
    // Unit tests must not create records in the user's login session.
    let base = if cfg!(test) {
        std::env::temp_dir()
    } else {
        std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(std::env::temp_dir)
    };
    let dir = base.canonicalize()?.join(format!("pt-acp-{uid}"));
    if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&dir)
        && e.kind() != std::io::ErrorKind::AlreadyExists
    {
        return Err(e.into());
    }
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0,
        "Unsafe bridge directory"
    );
    Ok(dir)
}

// The daemon's authenticated identity changes on restart, even for a resume.
fn record(dir: &Path, health: &serde_json::Value) -> Result<PathBuf> {
    let key = (
        health["session_id"].as_str().context("Missing session")?,
        health["pid"].as_u64().context("Missing PID")?,
        health["started_at"]
            .as_str()
            .context("Missing start time")?,
        &health["process_start_token"],
    );
    Ok(dir.join(format!(
        "{:x}.bridge",
        Sha256::digest(serde_json::to_vec(&key)?)
    )))
}

impl Bridge {
    pub fn prepare(
        command: &mut Command,
        cwd: &Path,
        servers: Vec<McpServer>,
    ) -> Result<Option<Self>> {
        // Never let a nested or unconfigured session inherit another's relay.
        command.env_remove(SOCKET);
        if servers.is_empty() {
            return Ok(None);
        }
        let dir = runtime_dir()?;
        let (mut file, pending) = tempfile::NamedTempFile::new_in(&dir)?.into_parts();
        file.try_lock()?;
        let tag = uuid::Uuid::new_v4();
        writeln!(file, "{tag}")?;
        let socket = dir.join(tag.simple().to_string());
        let mut bridge = Self::listen(cwd, servers, socket, file)?;
        command.env(SOCKET, &bridge.socket);
        bridge.pending = Some(pending);
        Ok(Some(bridge))
    }

    pub fn publish(&mut self, health: &serde_json::Value) -> Result<()> {
        if let Some(pending) = self.pending.take() {
            pending.persist_noclobber(record(self.socket.parent().unwrap(), health)?)?;
        }
        Ok(())
    }

    pub fn reclaim(
        cwd: &Path,
        servers: Vec<McpServer>,
        health: &serde_json::Value,
    ) -> Result<Option<(Self, BTreeSet<String>)>> {
        let dir = runtime_dir()?;
        let path = record(&dir, health)?;
        let mut file = match OpenOptions::new()
            .read(true)
            .append(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Without a record we cannot tell which configured servers
                // are relays. Wait for an explicit /mcp NAME enable instead.
                let (mut file, temp) = tempfile::NamedTempFile::new_in(&dir)?.into_parts();
                file.try_lock()?;
                writeln!(file, "recovery")?;
                let socket = recovery_socket(serde_json::from_value(health["pid"].clone())?)?;
                let bridge = Self::listen(cwd, servers, socket, file)?;
                temp.persist_noclobber(path)?;
                return Ok(Some((bridge, BTreeSet::new())));
            }
            Err(e) => return Err(e.into()),
        };
        let meta = file.metadata()?;
        ensure!(
            meta.is_file()
                && meta.uid() == unsafe { libc::geteuid() }
                && meta.mode() & 0o077 == 0
                && meta.len() <= 65536,
            "Invalid MCP bridge record"
        );
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        let mut data = String::new();
        file.read_to_string(&mut data)?;
        let mut lines = data.lines();
        let tag = lines.next().context("Missing MCP socket ID")?;
        let routes = lines.filter(|s| valid_name(s)).map(str::to_owned).collect();
        let socket = if tag == "recovery" {
            recovery_socket(serde_json::from_value(health["pid"].clone())?)?
        } else {
            dir.join(uuid::Uuid::parse_str(tag)?.simple().to_string())
        };
        // Only the lock owner may clear an abandoned socket after a crash.
        if socket.is_absolute()
            && let Ok(meta) = socket.symlink_metadata()
        {
            ensure!(meta.file_type().is_socket(), "Unexpected MCP socket entry");
            fs::remove_file(&socket)?;
        }
        Ok(Some((Self::listen(cwd, servers, socket, file)?, routes)))
    }

    fn listen(cwd: &Path, servers: Vec<McpServer>, socket: PathBuf, file: File) -> Result<Self> {
        let mut catalog = IdOrdMap::new();
        for server in servers {
            let McpServer::Stdio(server) = server else {
                bail!("Only stdio MCP servers are supported");
            };
            ensure!(
                server.command.is_absolute(),
                "MCP commands must be absolute paths"
            );
            ensure!(valid_name(&server.name), "Invalid MCP server name");
            ensure!(
                catalog.insert_unique(CatalogServer(server)).is_ok(),
                "Duplicate MCP server name"
            );
        }
        let listener = UnixListener::bind(&socket).context("Cannot bind session MCP socket")?;
        let owner = Arc::new(file);
        let registry = owner.clone();
        let catalog = Arc::new(catalog);
        let cwd = Arc::new(cwd.to_path_buf());
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    Some(_) = connections.join_next(), if !connections.is_empty() => {}
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let catalog = catalog.clone();
                        let cwd = cwd.clone();
                        let registry = registry.clone();
                        connections.spawn(async move {
                            if serve(stream, &catalog, &cwd, &registry).await.is_err() {
                                // Definitions and errors can contain client credentials.
                                eprintln!("MCP bridge connection failed");
                            }
                        });
                    }
                }
            }
        });
        Ok(Self {
            task,
            socket,
            _owner: owner,
            pending: None,
        })
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
enum Route {
    Server(String),
    Remaining(Vec<String>),
}

/// No upstream definition is ever accepted over this socket. The relay
/// selects from the ACP client's catalog, not an arbitrary executable.
async fn serve(
    mut stream: UnixStream,
    catalog: &IdOrdMap<CatalogServer>,
    cwd: &Path,
    mut registry: &File,
) -> Result<()> {
    ensure!(
        stream.peer_cred()?.uid() == unsafe { libc::geteuid() },
        "Unexpected MCP peer"
    );
    let route: Route = tokio::time::timeout(Duration::from_secs(5), async {
        let mut bytes = vec![0; stream.read_u16().await? as usize];
        stream.read_exact(&mut bytes).await?;
        Ok::<_, anyhow::Error>(serde_json::from_slice(&bytes)?)
    })
    .await??;
    // Record only the names of relay entries that actually reached this socket.
    let name = match &route {
        Route::Server(name) => name.as_str(),
        Route::Remaining(_) => "acp",
    };
    ensure!(valid_name(name), "Invalid bridge route");
    registry.write_all(format!("{name}\n").as_bytes())?;
    let mut aggregate = Aggregate::default();
    match route {
        Route::Server(name) => {
            if let Some(CatalogServer(server)) = catalog.get(name.as_str()) {
                // Dedicated routes preserve the entire MCP protocol verbatim.
                let mut child = spawn(server, cwd)?;
                let (mut rx, mut tx) = stream.split();
                let mut stdin = child.stdin.take().unwrap();
                let mut stdout = child.stdout.take().unwrap();
                tokio::select! {
                    result = copy(&mut rx, &mut stdin) => result?,
                    result = copy(&mut stdout, &mut tx) => result?,
                };
                return Ok(());
            }
        }
        Route::Remaining(excluded) => {
            let connections = catalog
                .iter()
                .map(|CatalogServer(server)| server)
                .filter(|s| !excluded.contains(&s.name))
                .map(|server| async move {
                    tokio::time::timeout(Duration::from_secs(10), Backend::connect(server, cwd))
                        .await
                });
            for result in futures::future::join_all(connections).await {
                match result {
                    Ok(Ok((backend, tools))) => aggregate.add(backend, tools)?,
                    _ => eprintln!("An ACP MCP server failed to initialize"),
                }
            }
        }
    }
    aggregate
        .serve(stream.into_split())
        .await?
        .waiting()
        .await?;
    Ok(())
}

fn spawn(server: &McpServerStdio, cwd: &Path) -> Result<Child> {
    let mut command = Command::new(&server.command);
    command.current_dir(cwd).args(&server.args).env_clear();
    for name in ["HOME", "PATH", "LANG", "TMPDIR"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    for var in &server.env {
        command.env(&var.name, &var.value);
    }
    Ok(command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?)
}

struct Backend {
    name: String,
    client: RunningService<RoleClient, ()>,
    _child: Child,
}

impl Backend {
    async fn connect(server: &McpServerStdio, cwd: &Path) -> Result<(Self, Vec<Tool>)> {
        let mut child = spawn(server, cwd)?;
        let client = ().serve((child.stdout.take().unwrap(), child.stdin.take().unwrap())).await?;
        let tools = client.list_all_tools().await?;
        Ok((
            Self {
                name: server.name.clone(),
                client,
                _child: child,
            },
            tools,
        ))
    }
}

struct RoutedTool {
    tool: Tool,
    original: Cow<'static, str>,
    backend: usize,
    position: usize,
}

impl BiHashItem for RoutedTool {
    type K1<'a> = &'a str;
    type K2<'a> = usize;

    fn key1(&self) -> &str {
        &self.tool.name
    }

    fn key2(&self) -> usize {
        self.position
    }

    bi_upcast!();
}

#[derive(Default)]
struct Aggregate {
    backends: Vec<Backend>,
    tools: BiHashMap<RoutedTool, RandomState>,
}

impl Aggregate {
    fn add(&mut self, backend: Backend, tools: Vec<Tool>) -> Result<()> {
        for mut tool in tools {
            let name = format!("{}_{}", backend.name, tool.name);
            let original = std::mem::replace(&mut tool.name, name.into());
            tool.description = Some(format!("{}\nACP bridge: original tool mcp__{}__{}. Use this tool with the same arguments.",
                tool.description.as_deref().unwrap_or_default(), backend.name, original).into());
            // Never let e.g. a_b/c silently shadow a/b_c.
            let route = RoutedTool {
                tool,
                original,
                backend: self.backends.len(),
                position: self.tools.len(),
            };
            ensure!(
                self.tools.insert_unique(route).is_ok(),
                "Ambiguous MCP tool name; use dedicated routes"
            );
        }
        self.backends.push(backend);
        Ok(())
    }
}

impl ServerHandler for Aggregate {
    fn get_info(&self) -> ServerInfo {
        ServerInfo::new(ServerCapabilities::builder().enable_tools().build())
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        // Hash iteration is unordered. The second key preserves the order
        // advertised by each backend without a separate list of tools.
        let tools = (0..self.tools.len())
            .map(|position| {
                let route = self
                    .tools
                    .get2(&position)
                    .expect("tool positions are append-only");
                route.tool.clone()
            })
            .collect();
        Ok(ListToolsResult::with_all_items(tools))
    }

    async fn call_tool(
        &self,
        mut request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let route = self
            .tools
            .get1(request.name.as_ref())
            .ok_or_else(|| ErrorData::invalid_params("Unknown bridged tool", None))?;
        request.name = route.original.clone();
        let unavailable = || ErrorData::internal_error("Bridged MCP server unavailable", None);
        let mut call = self.backends[route.backend]
            .client
            .send_request_with_option(
                ClientRequest::CallToolRequest(Request::new(request)),
                Default::default(),
            )
            .await
            .map_err(|_| unavailable())?;
        tokio::select! {
            _ = context.ct.cancelled() => {
                let _ = call.cancel(None).await;
                Err(ErrorData::internal_error("Cancelled", None))
            }
            response = &mut call.rx => match response {
                Ok(Ok(ServerResult::CallToolResult(result))) => Ok(result),
                Ok(Err(rmcp::ServiceError::McpError(error))) => Err(error),
                _ => Err(unavailable()),
            }
        }
    }
}

pub async fn run(args: Vec<String>) -> Result<()> {
    let route = match args.as_slice() {
        [flag, name] if flag == "--server" => Route::Server(name.clone()),
        [flag, excluded @ ..] if flag == "--remaining" => Route::Remaining(excluded.to_vec()),
        _ => {
            bail!("Expected --mcp-bridge --server NAME or --mcp-bridge --remaining [EXCLUDED ...]")
        }
    };
    let Some(path) = std::env::var_os(SOCKET) else {
        // Ordinary non-ACP sessions have no tools to expose.
        Aggregate::default()
            .serve(rmcp::transport::stdio())
            .await?
            .waiting()
            .await?;
        return Ok(());
    };
    let stream = match UnixStream::connect(path).await {
        Ok(stream) => stream,
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) =>
        {
            UnixStream::connect(recovery_socket(std::os::unix::process::parent_id())?).await?
        }
        Err(e) => return Err(e.into()),
    };
    ensure!(
        stream.peer_cred()?.uid() == unsafe { libc::geteuid() },
        "Unexpected MCP broker"
    );
    let mut stream = stream.into_std()?;
    stream.set_nonblocking(false)?;
    let bytes = serde_json::to_vec(&route)?;
    stream.write_all(&u16::try_from(bytes.len())?.to_be_bytes())?;
    stream.write_all(&bytes)?;
    let mut writer = stream.try_clone()?;
    // A blocked stdin read must not prevent exit when the adapter disconnects.
    std::thread::spawn(move || {
        let _ = pump(std::io::stdin().lock(), &mut writer);
        let _ = writer.shutdown(std::net::Shutdown::Write);
    });
    pump(stream, std::io::stdout().lock())
}

// Flush every chunk: the peer may wait for a response before writing again.
fn pump(mut source: impl std::io::Read, mut sink: impl Write) -> Result<()> {
    let mut buffer = [0; 16384];
    loop {
        let n = source.read(&mut buffer)?;
        if n == 0 {
            return Ok(());
        }
        sink.write_all(&buffer[..n])?;
        sink.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;

    #[tokio::test]
    async fn private_socket_is_scoped_to_one_launch() {
        let prepare = || {
            let mut command = Command::new("polytoken");
            let server = McpServer::Stdio(McpServerStdio::new("demo", "/unused"));
            let bridge = Bridge::prepare(&mut command, Path::new("/"), vec![server])
                .unwrap()
                .unwrap();
            let path = command
                .as_std()
                .get_envs()
                .find(|(key, _)| *key == SOCKET)
                .unwrap()
                .1
                .unwrap();
            (bridge, Path::new(path).to_owned())
        };
        let (first, a) = prepare();
        let (_second, b) = prepare();
        assert_ne!(a, b);
        assert_eq!(a.parent().unwrap().metadata().unwrap().mode() & 0o077, 0);
        drop(first);
        assert!(!a.exists() && b.exists());
    }

    #[test]
    fn rejects_ambiguous_catalog_before_launch() {
        let server = McpServer::Stdio(McpServerStdio::new("demo", "/unused"));
        let mut command = Command::new("polytoken");
        assert!(
            Bridge::prepare(&mut command, Path::new("/"), vec![server.clone(), server]).is_err()
        );
    }

    #[tokio::test]
    async fn active_owner_and_other_daemon_generations_are_not_replaced() {
        let cwd = Path::new("/");
        let servers = || vec![McpServer::Stdio(McpServerStdio::new("demo", "/unused"))];
        let mut health = serde_json::json!({"session_id":uuid::Uuid::new_v4().to_string(), "pid":std::process::id(),"started_at":"original"});
        let mut bridge = Bridge::prepare(&mut Command::new("polytoken"), cwd, servers())
            .unwrap()
            .unwrap();
        bridge.publish(&health).unwrap();
        let dir = bridge.socket.parent().unwrap().to_owned();
        let path = record(&dir, &health).unwrap();
        assert!(Bridge::reclaim(cwd, servers(), &health).unwrap().is_none());
        assert!(bridge.socket.exists());
        health["started_at"] = serde_json::json!("new");
        let (fallback, routes) = Bridge::reclaim(cwd, servers(), &health).unwrap().unwrap();
        assert!(routes.is_empty());
        assert_ne!(fallback.socket, bridge.socket);
        let address = recovery_socket(std::process::id()).unwrap();
        UnixStream::connect(&address).await.unwrap();
        drop(fallback);
        if address.is_absolute() {
            assert!(!address.exists());
        }
        fs::remove_file(record(&dir, &health).unwrap()).unwrap();
        fs::remove_file(path).unwrap();
    }
}
