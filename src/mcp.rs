//! Per-attachment stdio and HTTP MCP broker. Polytoken launches the same binary in
//! relay mode. Only the socket address crosses the daemon process boundary.
use agent_client_protocol::v1::schema::{McpServer, McpServerHttp, McpServerStdio};
use http::{HeaderName, HeaderValue};
use iddqd::{BiHashItem, BiHashMap, IdOrdItem, IdOrdMap, bi_upcast, id_upcast};
use rmcp::{
    ErrorData, RoleClient, RoleServer, ServerHandler, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResult, ClientRequest, GetPromptRequestParams,
        GetPromptResult, ListPromptsResult, ListResourceTemplatesResult, ListResourcesResult,
        ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams, ReadResourceResult,
        Request, ServerCapabilities, ServerInfo, ServerResult, Tool,
    },
    service::{RequestContext, RunningService},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{BTreeSet, HashMap},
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

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Lock(#[from] std::fs::TryLockError),
    #[error(transparent)]
    Persist(#[from] tempfile::PathPersistError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Uuid(#[from] uuid::Error),
    #[error(transparent)]
    Timeout(#[from] tokio::time::error::Elapsed),
    #[error("Could not initialize MCP client")]
    ClientInitialize(#[from] Box<rmcp::service::ClientInitializeError>),
    #[error("Could not initialize MCP server")]
    ServerInitialize(#[from] Box<rmcp::service::ServerInitializeError>),
    #[error(transparent)]
    Service(#[from] rmcp::ServiceError),
    #[error(transparent)]
    Join(#[from] tokio::task::JoinError),
    #[error(transparent)]
    RouteLength(#[from] std::num::TryFromIntError),
    #[error("Unsafe bridge directory")]
    UnsafeDirectory,
    #[error("Missing session")]
    MissingSession,
    #[error("Missing PID")]
    MissingPid,
    #[error("Missing start time")]
    MissingStartTime,
    #[error("Invalid MCP bridge record")]
    InvalidRecord,
    #[error("Missing MCP socket ID")]
    MissingSocketId,
    #[error("Unexpected MCP socket entry")]
    UnexpectedSocket,
    #[error("Only stdio and HTTP MCP servers are supported")]
    UnsupportedServer,
    #[error("MCP commands must be absolute paths")]
    RelativeCommand,
    #[error("Invalid HTTP MCP server URL")]
    InvalidServerUrl,
    #[error("Invalid HTTP MCP header")]
    InvalidHeader,
    #[error("Invalid MCP server name")]
    InvalidServerName,
    #[error("Duplicate MCP server name")]
    DuplicateServerName,
    #[error("Cannot bind session MCP socket: {0}")]
    BindSocket(#[source] std::io::Error),
    #[error("Unexpected MCP peer")]
    UnexpectedPeer,
    #[error("Invalid bridge route")]
    InvalidRoute,
    #[error("Ambiguous MCP tool name; use dedicated routes")]
    AmbiguousToolName,
    #[error("Expected --mcp-bridge --server NAME or --mcp-bridge --remaining [EXCLUDED ...]")]
    Usage,
    #[error("Unexpected MCP broker")]
    UnexpectedBroker,
}

type Result<T, E = Error> = std::result::Result<T, E>;

enum ServerTransport {
    Stdio(McpServerStdio),
    Http {
        url: String,
        headers: HashMap<HeaderName, HeaderValue>,
    },
}

struct CatalogServer {
    name: String,
    transport: ServerTransport,
}

impl CatalogServer {
    fn from_acp(server: McpServer) -> Result<Self> {
        match server {
            McpServer::Stdio(server) => {
                if !server.command.is_absolute() {
                    return Err(Error::RelativeCommand);
                }
                if !valid_name(&server.name) {
                    return Err(Error::InvalidServerName);
                }
                let name = server.name.clone();
                Ok(Self {
                    name,
                    transport: ServerTransport::Stdio(server),
                })
            }
            McpServer::Http(McpServerHttp {
                name, url, headers, ..
            }) => {
                if !valid_name(&name) {
                    return Err(Error::InvalidServerName);
                }
                let parsed = reqwest::Url::parse(&url).map_err(|_| Error::InvalidServerUrl)?;
                if !matches!(parsed.scheme(), "http" | "https") {
                    return Err(Error::InvalidServerUrl);
                }
                let mut parsed_headers = HashMap::with_capacity(headers.len());
                for header in headers {
                    let header_name = HeaderName::from_bytes(header.name.as_bytes())
                        .map_err(|_| Error::InvalidHeader)?;
                    let header_value =
                        HeaderValue::from_str(&header.value).map_err(|_| Error::InvalidHeader)?;
                    parsed_headers.insert(header_name, header_value);
                }
                Ok(Self {
                    name,
                    transport: ServerTransport::Http {
                        url,
                        headers: parsed_headers,
                    },
                })
            }
            _ => Err(Error::UnsupportedServer),
        }
    }
}

impl IdOrdItem for CatalogServer {
    type Key<'a> = &'a str;

    fn key(&self) -> &str {
        &self.name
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
    if !(meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0) {
        return Err(Error::UnsafeDirectory);
    }
    Ok(dir)
}

// The daemon's authenticated identity changes on restart, even for a resume.
fn record(dir: &Path, health: &serde_json::Value) -> Result<PathBuf> {
    let key = (
        health["session_id"].as_str().ok_or(Error::MissingSession)?,
        health["pid"].as_u64().ok_or(Error::MissingPid)?,
        health["started_at"]
            .as_str()
            .ok_or(Error::MissingStartTime)?,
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
        if !(meta.is_file()
            && meta.uid() == unsafe { libc::geteuid() }
            && meta.mode() & 0o077 == 0
            && meta.len() <= 65536)
        {
            return Err(Error::InvalidRecord);
        }
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        let mut data = String::new();
        file.read_to_string(&mut data)?;
        let mut lines = data.lines();
        let tag = lines.next().ok_or(Error::MissingSocketId)?;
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
            if !meta.file_type().is_socket() {
                return Err(Error::UnexpectedSocket);
            }
            fs::remove_file(&socket)?;
        }
        Ok(Some((Self::listen(cwd, servers, socket, file)?, routes)))
    }

    fn listen(cwd: &Path, servers: Vec<McpServer>, socket: PathBuf, file: File) -> Result<Self> {
        let mut catalog = IdOrdMap::new();
        for server in servers {
            let entry = CatalogServer::from_acp(server)?;
            if catalog.insert_unique(entry).is_err() {
                return Err(Error::DuplicateServerName);
            }
        }
        let listener = UnixListener::bind(&socket).map_err(Error::BindSocket)?;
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
    if stream.peer_cred()?.uid() != unsafe { libc::geteuid() } {
        return Err(Error::UnexpectedPeer);
    }
    let route: Route = tokio::time::timeout(Duration::from_secs(5), async {
        let mut bytes = vec![0; stream.read_u16().await? as usize];
        stream.read_exact(&mut bytes).await?;
        Ok::<_, Error>(serde_json::from_slice(&bytes)?)
    })
    .await??;
    // Record only the names of relay entries that actually reached this socket.
    let name = match &route {
        Route::Server(name) => name.as_str(),
        Route::Remaining(_) => "acp",
    };
    if !valid_name(name) {
        return Err(Error::InvalidRoute);
    }
    registry.write_all(format!("{name}\n").as_bytes())?;
    let mut aggregate = Aggregate::default();
    match route {
        Route::Server(name) => {
            if let Some(server) = catalog.get(name.as_str()) {
                match &server.transport {
                    ServerTransport::Stdio(stdio) => {
                        // Dedicated stdio routes preserve the entire MCP protocol verbatim.
                        let mut child = spawn(stdio, cwd)?;
                        let (mut rx, mut tx) = stream.split();
                        let mut stdin = child.stdin.take().unwrap();
                        let mut stdout = child.stdout.take().unwrap();
                        tokio::select! {
                            result = copy(&mut rx, &mut stdin) => result?,
                            result = copy(&mut stdout, &mut tx) => result?,
                        };
                        return Ok(());
                    }
                    ServerTransport::Http { url, headers } => {
                        let client = tokio::time::timeout(
                            Duration::from_secs(10),
                            connect_http(url, headers),
                        )
                        .await??;
                        HttpProxy { client }
                            .serve(stream.into_split())
                            .await
                            .map_err(Box::new)?
                            .waiting()
                            .await?;
                        return Ok(());
                    }
                }
            }
        }
        Route::Remaining(excluded) => {
            let connections =
                catalog
                    .iter()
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
        .await
        .map_err(Box::new)?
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

async fn connect_http(
    url: &str,
    headers: &HashMap<HeaderName, HeaderValue>,
) -> Result<RunningService<RoleClient, ()>> {
    let config = StreamableHttpClientTransportConfig::with_uri(url).custom_headers(headers.clone());
    let transport = StreamableHttpClientTransport::from_config(config);
    Ok(().serve(transport).await.map_err(Box::new)?)
}

fn map_service_error(err: rmcp::ServiceError) -> ErrorData {
    match err {
        rmcp::ServiceError::McpError(error) => error,
        _ => ErrorData::internal_error("Bridged MCP server unavailable", None),
    }
}

async fn forward_call_tool(
    client: &RunningService<RoleClient, ()>,
    request: CallToolRequestParams,
    context: &RequestContext<RoleServer>,
) -> Result<CallToolResult, ErrorData> {
    let unavailable = || ErrorData::internal_error("Bridged MCP server unavailable", None);
    let mut call = client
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
            Ok(Err(err)) => Err(map_service_error(err)),
            _ => Err(unavailable()),
        }
    }
}

struct HttpProxy {
    client: RunningService<RoleClient, ()>,
}

impl ServerHandler for HttpProxy {
    fn get_info(&self) -> ServerInfo {
        self.client
            .peer_info()
            .map(|info| info.as_ref().clone())
            .unwrap_or_else(|| {
                ServerInfo::new(ServerCapabilities::builder().enable_tools().build())
            })
    }

    async fn list_tools(
        &self,
        request: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        self.client
            .list_tools(request)
            .await
            .map_err(map_service_error)
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        forward_call_tool(&self.client, request, &context).await
    }

    async fn list_resources(
        &self,
        request: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        self.client
            .list_resources(request)
            .await
            .map_err(map_service_error)
    }

    async fn list_resource_templates(
        &self,
        request: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, ErrorData> {
        self.client
            .list_resource_templates(request)
            .await
            .map_err(map_service_error)
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResult, ErrorData> {
        self.client
            .read_resource(request)
            .await
            .map_err(map_service_error)
    }

    async fn list_prompts(
        &self,
        request: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListPromptsResult, ErrorData> {
        self.client
            .list_prompts(request)
            .await
            .map_err(map_service_error)
    }

    async fn get_prompt(
        &self,
        request: GetPromptRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<GetPromptResult, ErrorData> {
        self.client
            .get_prompt(request)
            .await
            .map_err(map_service_error)
    }
}

struct Backend {
    name: String,
    client: RunningService<RoleClient, ()>,
    _child: Option<Child>,
}

impl Backend {
    async fn connect(server: &CatalogServer, cwd: &Path) -> Result<(Self, Vec<Tool>)> {
        let (client, child) = match &server.transport {
            ServerTransport::Stdio(stdio) => {
                let mut child = spawn(stdio, cwd)?;
                let client =
                    ().serve((child.stdout.take().unwrap(), child.stdin.take().unwrap()))
                        .await
                        .map_err(Box::new)?;
                (client, Some(child))
            }
            ServerTransport::Http { url, headers } => (connect_http(url, headers).await?, None),
        };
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
            if self.tools.insert_unique(route).is_err() {
                return Err(Error::AmbiguousToolName);
            }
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
        forward_call_tool(&self.backends[route.backend].client, request, &context).await
    }
}

pub async fn run(args: Vec<String>) -> Result<()> {
    let route = match args.as_slice() {
        [flag, name] if flag == "--server" => Route::Server(name.clone()),
        [flag, excluded @ ..] if flag == "--remaining" => Route::Remaining(excluded.to_vec()),
        _ => return Err(Error::Usage),
    };
    let Some(path) = std::env::var_os(SOCKET) else {
        // Ordinary non-ACP sessions have no tools to expose.
        Aggregate::default()
            .serve(rmcp::transport::stdio())
            .await
            .map_err(Box::new)?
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
    if stream.peer_cred()?.uid() != unsafe { libc::geteuid() } {
        return Err(Error::UnexpectedBroker);
    }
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

    #[test]
    fn validates_http_and_rejects_unsupported_mcp_servers() {
        use agent_client_protocol::v1::schema::{HttpHeader, McpServerSse};

        let mut command = Command::new("polytoken");
        let invalid_url = McpServer::Http(McpServerHttp::new("albedo", "not-a-url"));
        assert!(matches!(
            Bridge::prepare(&mut command, Path::new("/"), vec![invalid_url]),
            Err(Error::InvalidServerUrl)
        ));

        let non_http = McpServer::Http(McpServerHttp::new("albedo", "file:///etc/passwd"));
        assert!(matches!(
            Bridge::prepare(&mut command, Path::new("/"), vec![non_http]),
            Err(Error::InvalidServerUrl)
        ));

        let invalid_header = McpServer::Http(
            McpServerHttp::new("albedo", "http://127.0.0.1:9999/mcp")
                .headers(vec![HttpHeader::new("bad header", "value")]),
        );
        assert!(matches!(
            Bridge::prepare(&mut command, Path::new("/"), vec![invalid_header]),
            Err(Error::InvalidHeader)
        ));

        let sse = McpServer::Sse(McpServerSse::new("legacy", "http://127.0.0.1:9999/sse"));
        assert!(matches!(
            Bridge::prepare(&mut command, Path::new("/"), vec![sse]),
            Err(Error::UnsupportedServer)
        ));

        let dup_stdio = McpServer::Stdio(McpServerStdio::new("albedo", "/unused"));
        let dup_http = McpServer::Http(McpServerHttp::new("albedo", "http://127.0.0.1:9999/mcp"));
        assert!(matches!(
            Bridge::prepare(&mut command, Path::new("/"), vec![dup_stdio, dup_http]),
            Err(Error::DuplicateServerName)
        ));
    }

    async fn connect_bridge_client(socket: &Path, route: &Route) -> RunningService<RoleClient, ()> {
        use tokio::io::AsyncWriteExt;

        let mut stream = UnixStream::connect(socket)
            .await
            .expect("bridge socket must accept connection");
        let bytes = serde_json::to_vec(route).expect("route must serialize");
        stream
            .write_all(&u16::try_from(bytes.len()).unwrap().to_be_bytes())
            .await
            .expect("route length write must succeed");
        stream
            .write_all(&bytes)
            .await
            .expect("route payload write must succeed");
        ().serve(stream.into_split())
            .await
            .expect("MCP client handshake over bridge must succeed")
    }

    #[tokio::test]
    async fn bridges_http_mcp_server_over_remaining_and_dedicated_routes() {
        use agent_client_protocol::v1::schema::HttpHeader;
        use serde_json::{Value, json};
        use std::sync::atomic::{AtomicBool, Ordering};

        let server = Arc::new(
            tiny_http::Server::http("127.0.0.1:0").expect("local HTTP test server must bind"),
        );
        let addr = server.server_addr().to_ip().expect("IP address expected");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let server_thread = server.clone();

        let handle = std::thread::spawn(move || {
            while !stop_thread.load(Ordering::Relaxed) {
                let Ok(Some(mut request)) = server_thread.recv_timeout(Duration::from_millis(20))
                else {
                    continue;
                };
                let auth = request
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("Authorization"))
                    .map(|h| h.value.as_str().to_owned());
                if auth.as_deref() != Some("Bearer test-token") {
                    let _ = request.respond(tiny_http::Response::empty(401));
                    continue;
                }
                if *request.method() != tiny_http::Method::Post {
                    let _ = request.respond(tiny_http::Response::empty(405));
                    continue;
                }
                let mut body = String::new();
                request
                    .as_reader()
                    .read_to_string(&mut body)
                    .expect("HTTP request body must be UTF-8");
                let msg: Value = serde_json::from_str(&body).expect("JSON-RPC body expected");
                let Some(id) = msg.get("id").cloned() else {
                    let _ = request.respond(tiny_http::Response::empty(202));
                    continue;
                };
                let result = match msg["method"].as_str() {
                    Some("initialize") => json!({
                        "protocolVersion": "2025-03-26",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "albedo-test", "version": "1.0.0"}
                    }),
                    Some("tools/list") => json!({
                        "tools": [{
                            "name": "python",
                            "description": "Run Python",
                            "inputSchema": {"type": "object", "properties": {"code": {"type": "string"}}}
                        }]
                    }),
                    Some("tools/call") => {
                        let code = msg["params"]["arguments"]["code"]
                            .as_str()
                            .unwrap_or_default();
                        json!({
                            "content": [{"type": "text", "text": format!("ran:{code}")}],
                            "isError": false
                        })
                    }
                    other => panic!("unexpected JSON-RPC method: {other:?}"),
                };
                let payload = json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string();
                let response = tiny_http::Response::from_string(payload).with_header(
                    tiny_http::Header::from_bytes("Content-Type", "application/json")
                        .expect("valid header"),
                );
                let _ = request.respond(response);
            }
        });

        let http_server = McpServer::Http(
            McpServerHttp::new("albedo", format!("http://{addr}/mcp"))
                .headers(vec![HttpHeader::new("Authorization", "Bearer test-token")]),
        );
        let mut command = Command::new("polytoken");
        let bridge = Bridge::prepare(&mut command, Path::new("/"), vec![http_server])
            .expect("HTTP MCP bridge prepare must succeed")
            .expect("bridge must be created");

        // Catch-all --remaining route prefixes tool names with the server name.
        let remaining = connect_bridge_client(&bridge.socket, &Route::Remaining(vec![])).await;
        let tools = remaining
            .list_all_tools()
            .await
            .expect("remaining route must list tools");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name.as_ref(), "albedo_python");
        let call = remaining
            .call_tool(CallToolRequestParams::new("albedo_python").with_arguments(
                serde_json::from_value(json!({"code": "1+1"})).expect("object args"),
            ))
            .await
            .expect("remaining route tool call must succeed");
        assert_eq!(
            call.content[0].as_text().map(|t| t.text.as_str()),
            Some("ran:1+1")
        );
        let _ = remaining.cancel().await;

        // Dedicated --server route preserves server info and unprefixed tool names.
        let dedicated =
            connect_bridge_client(&bridge.socket, &Route::Server("albedo".to_owned())).await;
        assert_eq!(
            dedicated
                .peer_info()
                .map(|i| i.server_info.name.clone())
                .as_deref(),
            Some("albedo-test")
        );
        let tools = dedicated
            .list_all_tools()
            .await
            .expect("dedicated route must list tools");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name.as_ref(), "python");
        let call = dedicated
            .call_tool(CallToolRequestParams::new("python").with_arguments(
                serde_json::from_value(json!({"code": "2+2"})).expect("object args"),
            ))
            .await
            .expect("dedicated route tool call must succeed");
        assert_eq!(
            call.content[0].as_text().map(|t| t.text.as_str()),
            Some("ran:2+2")
        );
        let _ = dedicated.cancel().await;

        drop(bridge);
        stop.store(true, Ordering::Relaxed);
        handle.join().expect("test HTTP server thread must exit");
    }
}
