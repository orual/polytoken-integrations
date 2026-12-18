//! Transparent ACP v1 proxy for `petal acp`. Only the editor sees the extra
//! views. Petal retains ownership of session IDs, permissions and delivery.
use crate::{
    activity::{link, params},
    agy,
    config::SubagentDisplay,
    petal, petal_journal as journal, project_memory,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    path::PathBuf,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    process::Command,
    task::JoinSet,
};
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Session queue full; request not submitted")]
    QueueFull,
    #[error(transparent)]
    ProjectMemory(#[from] project_memory::Error),
    #[error("Cannot start petal acp: {0}")]
    StartPetal(#[source] std::io::Error),
    #[error("Petal proxy I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("Invalid ACP JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Petal exited unsuccessfully: {0}")]
    PetalExit(std::process::ExitStatus),
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Default)]
struct Monitor {
    known: HashSet<String>,
    children: petal::Children,
    agy: agy::Watch,
}

fn agy_id(route: &str) -> Option<Uuid> {
    let [account, _, native] = serde_json::from_str::<[String; 3]>(route).ok()?;
    (account == "antigravity").then(|| Uuid::parse_str(&native).ok())?
}

impl Monitor {
    fn poll(&mut self, cwd: &std::path::Path, editor: &str, inner: bool) -> Vec<Value> {
        let Ok(route) = journal::route(cwd, editor) else {
            return vec![];
        };
        let mut updates = Vec::new();
        let mut parents = Vec::new();
        if let Some(id) = agy_id(&route) {
            parents.push((editor.to_owned(), id));
        }
        if !inner {
            if let Ok(new) = journal::discover(cwd, &route, &self.known) {
                for (id, task) in new {
                    self.known.insert(id.clone());
                    updates.extend(self.children.discover(editor, id, task));
                }
            }
            if self.children.monitoring() {
                let pages =
                    journal::poll(cwd, journal::Parent::Route(&route), self.children.pending());
                updates.extend(
                    self.children
                        .apply_journal(editor, pages, SubagentDisplay::Native),
                );
            }
            for id in &self.known {
                if let Some(native) = agy_id(id)
                    && let Some(child) = self.children.session_for(id)
                {
                    parents.push((child.to_owned(), native));
                }
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            updates.extend(self.agy.poll(&PathBuf::from(home), cwd, &parents));
        }
        updates
    }
}

struct Root {
    cwd: PathBuf,
    generation: u64,
    inner: bool,
    monitor: Option<Monitor>,
    busy: usize,
    queued: VecDeque<Value>,
    dirty: bool,
}

struct Request {
    method: String,
    session: String,
    cwd: PathBuf,
    switch: bool,
}

#[derive(Default)]
struct Drain {
    next: Option<Value>,
    cancelled: VecDeque<Value>,
}

fn model_switch(msg: &Value) -> bool {
    let p = &msg["params"];
    match msg["method"].as_str() {
        Some("session/set_model") => true,
        Some("session/set_config_option") => p["configId"]
            .as_str()
            .is_some_and(crate::config::changes_model),
        Some("session/prompt") => matches!(p["prompt"].as_array().map(Vec::as_slice), Some([block])
            if block["type"]=="text" && block["text"].as_str().and_then(crate::slash::parse).is_some_and(|cmd|cmd.changes_model())),
        _ => false,
    }
}

#[derive(Debug, PartialEq)]
enum Dispatch {
    Forward,
    Modified,
    Queued,
}

#[derive(Default)]
struct Proxy {
    v1: bool,
    children: bool,
    memory: bool,
    requests: HashMap<String, Request>,
    roots: HashMap<String, Root>,
    generation: u64,
    // Native and synthesized session announcements share the same directory.
    entries: BTreeMap<String, (String, String, String)>,
    native_index: HashSet<String>,
    advertised: HashSet<String>,
}

fn update(p: Value) -> Value {
    json!({"jsonrpc":"2.0","method":"session/update","params":p})
}

fn commands(children: bool) -> Vec<Value> {
    let mut commands = vec![
        json!({"name":"project-search","description":"Search this project's Petal archive locally","input":{"hint":"TEXT"}}),
    ];
    if children {
        commands.push(json!({"name":"subagents","description":"Open delegated threads"}));
    }
    commands
}

fn has_inner(options: &Value) -> bool {
    options
        .as_array()
        .is_some_and(|items| items.iter().any(|o| o["id"] == "petal_monitoring"))
}

impl Proxy {
    fn index(&self, parent: &str) -> Value {
        let mut card = json!({"sessionUpdate":"tool_call","toolCallId":format!("directory:{}",Uuid::new_v4()),
            "kind":"other","status":"completed","content":[]});
        let mut stack = vec![(parent, 0)];
        let mut seen = HashSet::new();
        while let Some((id, depth)) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            for (child, (owner, title, status)) in &self.entries {
                if owner != id {
                    continue;
                }
                let indent = "↳ ".repeat(depth.min(8));
                card["content"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"type":"content","content":{
                    "type":"text","text":format!("{indent}**{title}** · {status}")}}));
                link(&mut card, child);
                stack.push((child, depth + 1));
            }
        }
        if seen.len() == 1 {
            return json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"No subagents observed yet."}});
        }
        card["title"] = json!(format!("Subagents ({})", seen.len() - 1));
        card
    }

    fn track(&mut self, p: &Value) {
        let u = &p["update"];
        if u["sessionUpdate"] != "subagent_update" {
            return;
        }
        let (Some(parent), Some(id)) = (p["sessionId"].as_str(), u["sessionId"].as_str()) else {
            return;
        };
        let entry = self
            .entries
            .entry(id.to_owned())
            .or_insert_with(|| (parent.to_owned(), "Subagent".into(), "unknown".into()));
        if let Some(title) = u["title"].as_str() {
            entry.1 = title.to_owned();
        }
        if let Some(state) = u["state"]["stopReason"]
            .as_str()
            .or_else(|| u["state"]["state"].as_str())
        {
            entry.2 = if state == "end_turn" {
                "completed"
            } else {
                state
            }
            .replace('_', " ");
        }
    }

    // Petal can dispatch concurrent requests out of order. Serialize prompts
    // and model changes, but never hold notifications or permission replies.
    fn enqueue(&mut self, msg: &mut Value, switch: bool) -> Result<bool> {
        if msg["method"] != "session/prompt" && !switch {
            return Ok(false);
        }
        let p = &msg["params"];
        let Some(root) = p["sessionId"]
            .as_str()
            .and_then(|id| self.roots.get_mut(id))
        else {
            return Ok(false);
        };
        if root.busy == 0 {
            return Ok(false);
        }
        if root.inner
            && let Some([block]) = p["prompt"].as_array().map(Vec::as_slice)
            && block["type"] == "text"
            && let Some(cmd) = block["text"].as_str().and_then(crate::slash::parse)
            && cmd.while_busy()
        {
            return Ok(false);
        }
        if root.queued.len() >= crate::QUEUE_LIMIT {
            return Err(Error::QueueFull);
        }
        root.queued.push_back(msg.take());
        Ok(true)
    }

    fn cancel_queued(&mut self, msg: &Value) -> VecDeque<Value> {
        if matches!(
            msg["method"].as_str(),
            Some("session/cancel" | "session/close" | "session/delete")
        ) && let Some(id) = msg["params"]["sessionId"].as_str()
            && let Some(root) = self.roots.get_mut(id)
        {
            return std::mem::take(&mut root.queued);
        }
        VecDeque::new()
    }

    fn client(&mut self, msg: &mut Value) -> Result<Dispatch> {
        let Some(method) = msg["method"].as_str().map(str::to_owned) else {
            return Ok(Dispatch::Forward);
        };
        if msg["id"].is_null() {
            return Ok(Dispatch::Forward);
        }
        let switch = model_switch(msg);
        if self.enqueue(msg, switch)? {
            return Ok(Dispatch::Queued);
        }
        let p = &mut msg["params"];
        if method == "initialize" {
            self.v1 = p["protocolVersion"] == 1;
            self.children = self.v1 && p["clientCapabilities"]["subagents"].is_object();
        }
        if !self.v1 {
            return Ok(Dispatch::Forward);
        }
        let session = p["sessionId"].as_str().unwrap_or_default().to_owned();
        let cwd = PathBuf::from(p["cwd"].as_str().unwrap_or_default());
        let mut action = Dispatch::Forward;
        match method.as_str() {
            "session/new" | "session/load" | "session/resume" | "session/fork" => {
                if self.memory {
                    project_memory::inject(p, &cwd)?;
                    action = Dispatch::Modified;
                }
            }
            _ if method == "session/prompt" || switch => {
                if let Some(root) = self.roots.get_mut(&session) {
                    root.busy += 1;
                }
            }
            "session/close"
            | "session/delete"
            | "session/set_config_option"
            | "session/set_model" => {}
            _ => return Ok(Dispatch::Forward),
        }
        self.requests.insert(
            msg["id"].to_string(),
            Request {
                method,
                session,
                cwd,
                switch,
            },
        );
        Ok(action)
    }

    fn upstream(&mut self, msg: &mut Value, extra: &mut Vec<Value>, drain: &mut Drain) -> bool {
        if !self.v1 {
            return false;
        }
        if msg["method"] == "session/update" {
            let p = &mut msg["params"];
            self.track(p);
            let Some(id) = p["sessionId"].as_str().map(str::to_owned) else {
                return false;
            };
            let u = &mut p["update"];
            if u["sessionUpdate"] == "available_commands_update"
                && let Some(list) = u["availableCommands"].as_array_mut()
            {
                self.advertised.insert(id.clone());
                self.native_index.remove(&id);
                if list.iter().any(|c| c["name"] == "subagents") {
                    self.native_index.insert(id.clone());
                }
                for cmd in commands(self.children) {
                    if !list.iter().any(|c| c["name"] == cmd["name"]) {
                        list.push(cmd);
                    }
                }
                return true;
            }
            if u["sessionUpdate"] == "config_option_update"
                && let Some(root) = self.roots.get_mut(&id)
            {
                root.inner = has_inner(&u["configOptions"]);
                root.dirty = true;
            }
            return false;
        }
        // Server-initiated requests can reuse a client-side ID.
        if msg.get("method").is_some() {
            return false;
        }
        let Some(req) = self.requests.remove(&msg["id"].to_string()) else {
            return false;
        };
        if req.method == "session/prompt" || req.switch {
            if let Some(root) = self.roots.get_mut(&req.session) {
                root.busy = root.busy.saturating_sub(1);
                root.dirty = true;
                if req.switch && !msg["error"].is_null() {
                    drain.cancelled = std::mem::take(&mut root.queued);
                } else if root.busy == 0 {
                    drain.next = root.queued.pop_front();
                }
            }
            if req.method == "session/prompt" {
                return false;
            }
        }
        if msg.get("result").is_none() {
            return false;
        }
        let result = &msg["result"];
        match req.method.as_str() {
            "session/new" | "session/load" | "session/resume" | "session/fork" => {
                let id = result["sessionId"]
                    .as_str()
                    .unwrap_or(&req.session)
                    .to_owned();
                if !req.cwd.is_absolute() || id.is_empty() {
                    return false;
                }
                self.generation += 1;
                let previous = self.roots.remove(&id);
                self.roots.insert(
                    id.clone(),
                    Root {
                        cwd: req.cwd,
                        generation: self.generation,
                        inner: has_inner(&result["configOptions"]),
                        monitor: Some(Monitor::default()),
                        busy: previous.as_ref().map_or(0, |root| root.busy),
                        queued: previous.map(|root| root.queued).unwrap_or_default(),
                        dirty: true,
                    },
                );
                if !self.advertised.contains(&id) {
                    extra.push(params(&id,json!({"sessionUpdate":"available_commands_update","availableCommands":commands(self.children)})));
                }
            }
            "session/close" | "session/delete" => {
                self.roots.remove(&req.session);
            }
            _ => {
                if let Some(root) = self.roots.get_mut(&req.session) {
                    if result["configOptions"].is_array() {
                        root.inner = has_inner(&result["configOptions"]);
                    }
                    root.dirty = true;
                }
            }
        }
        false
    }

    async fn local(&self, msg: &Value) -> Option<Value> {
        if !self.v1 || msg["method"] != "session/prompt" || msg["id"].is_null() {
            return None;
        }
        let p = &msg["params"];
        let id = p["sessionId"].as_str()?;
        let root = self.roots.get(id)?;
        let [block] = p["prompt"].as_array()?.as_slice() else {
            return None;
        };
        if block["type"] != "text" {
            return None;
        }
        let text = block["text"].as_str()?.trim();
        if self.children && text == "/subagents" && !self.native_index.contains(id) {
            return Some(params(id, self.index(id)));
        }
        let (cmd, q) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
        if cmd != "/project-search" {
            return None;
        }
        let query = q.trim().to_owned();
        let cwd = root.cwd.clone();
        let result = tokio::task::spawn_blocking(move || {
            journal::search(&cwd, &query).inspect_err(|e| {
                eprintln!("Petal project search: {e}");
                let mut source = std::error::Error::source(e);
                while let Some(cause) = source {
                    eprintln!("  caused by: {cause}");
                    source = cause.source();
                }
            })
        })
        .await
        .ok()
        .and_then(std::result::Result::ok)
        .unwrap_or_else(|| {
            "Project search unavailable. Use /project-search TEXT with a local Petal archive."
                .into()
        });
        Some(params(
            id,
            json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":result}}),
        ))
    }
}

async fn cancel_replies(
    out: &mut (impl AsyncWrite + Unpin),
    requests: VecDeque<Value>,
) -> Result<()> {
    for request in requests {
        let response = if request["method"] == "session/prompt" {
            json!({"jsonrpc":"2.0","id":request["id"],"result":{"stopReason":"cancelled"}})
        } else {
            json!({"jsonrpc":"2.0","id":request["id"],"error":agent_client_protocol::Error::request_cancelled()})
        };
        send(out, &response.to_string()).await?;
    }
    Ok(())
}

async fn send(out: &mut (impl AsyncWrite + Unpin), line: &str) -> Result<()> {
    out.write_all(line.as_bytes()).await?;
    out.write_all(b"\n").await?;
    out.flush().await?;
    Ok(())
}

async fn emit(
    proxy: &mut Proxy,
    out: &mut (impl AsyncWrite + Unpin),
    items: Vec<Value>,
) -> Result<()> {
    for p in items {
        proxy.track(&p);
        let u = &p["update"];
        let title = if u["sessionUpdate"] == "subagent_update" && u["title"].is_string() {
            Some(
                json!({"sessionId":u["sessionId"],"update":{"sessionUpdate":"session_info_update","title":u["title"]}}),
            )
        } else {
            None
        };
        send(out, &update(p).to_string()).await?;
        if let Some(title) = title {
            send(out, &update(title).to_string()).await?;
        }
    }
    Ok(())
}

pub async fn run() -> Result<()> {
    let mut args = std::env::args().skip(1).collect::<Vec<_>>();
    if let [flag, cwd] = args.as_slice()
        && flag == "--memory-server"
    {
        return Ok(project_memory::serve(cwd.into()).await?);
    }
    let memory = args.first().is_some_and(|s| s == "--project-memory");
    if memory {
        args.remove(0);
    }
    if args
        .iter()
        .any(|arg| matches!(arg.as_str(), "-h" | "--help"))
    {
        println!(
            "Usage: petal-acp [--project-memory] [MODEL] [PETAL FLAGS]\n\n\
             --project-memory  Give models read-only access to this project's Petal history.\n\
             Other arguments are passed to `petal acp`. See `petal acp --help` for flags."
        );
        return Ok(());
    }
    let mut proxy = Proxy {
        memory,
        ..Default::default()
    };
    let mut child = Command::new("petal")
        .arg("acp")
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(Error::StartPetal)?;
    let mut upstream = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut input = BufReader::new(tokio::io::stdin()).lines();
    let mut sink = child.stdin.take().unwrap();
    let mut out = tokio::io::stdout();
    let mut jobs = JoinSet::new();
    let mut tick = tokio::time::interval(Duration::from_millis(350));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            line=input.next_line()=>{
                let Some(line)=line? else {break};
                let mut msg:Value=serde_json::from_str(&line)?;
                if let Some(p)=proxy.local(&msg).await {
                    send(&mut out,&update(p).to_string()).await?;
                    send(&mut out,&json!({"jsonrpc":"2.0","id":msg["id"],"result":{"stopReason":"end_turn"}}).to_string()).await?;
                    continue;
                }
                let cancelled = proxy.cancel_queued(&msg);
                match proxy.client(&mut msg){
                    Ok(Dispatch::Queued)=>continue,
                    Ok(Dispatch::Modified)=>send(&mut sink,&msg.to_string()).await?,
                    Ok(Dispatch::Forward)=>send(&mut sink,&line).await?,
                    Err(e)=>send(&mut out,&json!({"jsonrpc":"2.0","id":msg["id"],"error":{"code":-32602,"message":e.to_string()}}).to_string()).await?,
                }
                cancel_replies(&mut out,cancelled).await?;
            }
            line=upstream.next_line()=>{
                let Some(line)=line? else {break};
                let mut msg:Value=serde_json::from_str(&line)?;
                let mut extra=vec![];
                let mut drain=Drain::default();
                if proxy.upstream(&mut msg,&mut extra,&mut drain){send(&mut out,&msg.to_string()).await?;}
                else {send(&mut out,&line).await?;}
                emit(&mut proxy,&mut out,extra).await?;
                cancel_replies(&mut out,drain.cancelled).await?;
                if let Some(mut queued)=drain.next {
                    proxy.client(&mut queued)?;
                    send(&mut sink,&queued.to_string()).await?;
                }
            }
            _=tick.tick(),if proxy.children=>{
                for (id,root) in &mut proxy.roots {
                    let Some(m)=&root.monitor else {continue};
                    if root.busy==0 && !root.dirty && !m.children.monitoring() && !m.agy.active(){continue}
                    root.dirty=false;
                    let mut monitor=root.monitor.take().unwrap();
                    let (id,cwd,generation,inner)=(id.clone(),root.cwd.clone(),root.generation,root.inner);
                    jobs.spawn_blocking(move||{
                        let updates=monitor.poll(&cwd,&id,inner);
                        (id,generation,monitor,updates)
                    });
                }
            }
            Some(result)=jobs.join_next(),if !jobs.is_empty()=>{
                if let Ok((id,generation,monitor,updates))=result && let Some(root)=proxy.roots.get_mut(&id)
                    && root.generation==generation {
                    root.monitor=Some(monitor);
                    emit(&mut proxy,&mut out,updates).await?;
                }
            }
        }
    }
    drop(sink);
    if let Ok(status) = tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
        let status = status?;
        if !status.success() {
            return Err(Error::PetalExit(status));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_discards_only_older_prompts_for_this_session() {
        let mut proxy = Proxy {
            v1: true,
            ..Default::default()
        };
        let prompt = |id: u64, session: &str| json!({"id":id,"method":"session/prompt","params":{"sessionId":session,"prompt":[{"type":"text","text":"hello"}]}});
        let mut drain = Drain::default();
        for (id, session) in [(1, "a"), (2, "b")] {
            proxy
                .client(&mut json!({"id":id,"method":"session/new","params":{"cwd":"/project"}}))
                .unwrap();
            proxy.upstream(
                &mut json!({"id":id,"result":{"sessionId":session}}),
                &mut vec![],
                &mut drain,
            );
            assert_eq!(
                proxy.client(&mut prompt(id + 2, session)).unwrap(),
                Dispatch::Forward
            );
            assert_eq!(
                proxy.client(&mut prompt(id + 4, session)).unwrap(),
                Dispatch::Queued
            );
        }
        let cancel = json!({"method":"session/cancel","params":{"sessionId":"a"}});
        assert_eq!(proxy.cancel_queued(&cancel), [prompt(5, "a")]);
        assert_eq!(proxy.client(&mut prompt(7, "a")).unwrap(), Dispatch::Queued);
        for (id, expected) in [(3, prompt(7, "a")), (4, prompt(6, "b"))] {
            proxy.upstream(&mut json!({"id":id,"result":{}}), &mut vec![], &mut drain);
            assert_eq!(drain.next.take(), Some(expected));
        }
    }

    #[test]
    fn failed_picker_switch_does_not_forward_prompts_to_previous_model() {
        let mut proxy = Proxy {
            v1: true,
            ..Default::default()
        };
        let mut drain = Drain::default();
        proxy
            .client(&mut json!({"id":1,"method":"session/new","params":{"cwd":"/project"}}))
            .unwrap();
        proxy.upstream(
            &mut json!({"id":1,"result":{"sessionId":"a"}}),
            &mut vec![],
            &mut drain,
        );
        let mut picker = json!({"id":2,"method":"session/set_config_option","params":{"sessionId":"a","configId":"model","value":"other"}});
        let prompt = json!({"id":3,"method":"session/prompt","params":{"sessionId":"a","prompt":[{"type":"text","text":"next"}]}});
        assert_eq!(proxy.client(&mut picker).unwrap(), Dispatch::Forward);
        assert_eq!(proxy.client(&mut prompt.clone()).unwrap(), Dispatch::Queued);
        proxy.upstream(
            &mut json!({"id":2,"error":{"code":-32602,"message":"unknown model"}}),
            &mut vec![],
            &mut drain,
        );
        assert!(drain.next.is_none());
        assert_eq!(drain.cancelled, [prompt]);
        assert_eq!(proxy.roots["a"].busy, 0);
    }

    #[test]
    fn memory_is_explicit_and_preserves_client_servers() {
        for method in [
            "session/new",
            "session/load",
            "session/resume",
            "session/fork",
        ] {
            let mut proxy = Proxy {
                v1: true,
                ..Default::default()
            };
            let original = json!({"method":method,"id":1,"params":{"cwd":"/project","mcpServers":[{"name":"other"}]}});
            let mut msg = original.clone();
            assert_eq!(proxy.client(&mut msg).unwrap(), Dispatch::Forward);
            assert_eq!(msg, original);
            proxy.memory = true;
            assert_eq!(proxy.client(&mut msg).unwrap(), Dispatch::Modified);
            let servers = &msg["params"]["mcpServers"];
            assert_eq!(servers[0]["name"], "other");
            assert_eq!(servers[1]["args"], json!(["--memory-server", "/project"]));
            assert!(proxy.client(&mut msg).is_err());
        }
    }

    #[test]
    fn nested_cards_remain_under_their_delegation() {
        let mut children = petal::Children::default();
        let mut events = children.discover("root", "worker".into(), "task".into());
        let key = crate::activity::child_id("worker", "reader");
        let page = json!({"activities":[
            {"sequence":1,"kind":"tool_call","data":{"toolCallId":key,"title":"Subagent: Reader","status":"in_progress"}},
            {"sequence":2,"kind":"tool_call_update","data":{"toolCallId":key,"status":"completed","content":[{"type":"content","content":{"type":"text","text":"nested answer"}}]}}
        ],"nextAfter":2});
        events.extend(children.apply_journal(
            "root",
            vec![("worker".into(), journal::Read::Page(page))],
            SubagentDisplay::Native,
        ));
        let mut proxy = Proxy::default();
        for event in &events {
            serde_json::from_value::<crate::acp::SessionNotification>(event.clone()).unwrap();
            proxy.track(event);
        }
        let nested = events
            .iter()
            .find(|e| e["update"]["content"]["text"] == "nested answer")
            .unwrap();
        let id = nested["sessionId"].as_str().unwrap();
        assert_eq!(proxy.entries[id].0, children.session_for("worker").unwrap());
        assert_eq!(proxy.entries[id].2, "completed");
        assert!(proxy.index("root").to_string().contains(id));
        assert!(!proxy.index("other").to_string().contains(id));
    }
}
