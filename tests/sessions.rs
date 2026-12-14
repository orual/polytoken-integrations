//! Opt-in end-to-end check against the installed CLI and an offline model fixture.
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

struct Project(tempfile::TempDir);

impl Project {
    fn command(&self, exe: &str) -> Command {
        let mut command = Command::new(exe);
        let dir = self.0.path();
        command
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("HOME", dir)
            .env("XDG_RUNTIME_DIR", dir)
            .env("TMPDIR", dir)
            .env("POLYTOKEN_DATA_PATH", dir.join("data"))
            .current_dir(dir);
        command
    }

    fn pid(&self, id: &str) -> Option<u64> {
        let output = self
            .command("polytoken")
            .args(["sessions", "--format", "json"])
            .output()
            .unwrap();
        assert!(output.status.success());
        let rows: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
        rows.iter()
            .find(|row| row["session_id"] == id)
            .and_then(|row| row["pid"].as_u64())
    }

    fn stop(&self, id: &str) {
        let output = self
            .command("polytoken")
            .args(["reap", "--force", id])
            .output()
            .unwrap();
        if !output.status.success() {
            // With a child job the daemon's dispatch shutdown can take longer
            // than reap's five-second grace period. Check for actual exit.
            for _ in 0..20 {
                if self.pid(id).is_none() {
                    return;
                }
                thread::sleep(Duration::from_millis(250));
            }
            panic!(
                "Test daemon {id} did not exit: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
}

struct Editor {
    process: Child,
    messages: mpsc::Receiver<Value>,
    updates: Vec<Value>,
}

impl Drop for Editor {
    fn drop(&mut self) {
        self.process.stdin.take();
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

impl Editor {
    fn open(project: &Project) -> Self {
        let mut process = project
            .command(env!("CARGO_BIN_EXE_polytoken-attach-acp"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let (tx, messages) = mpsc::channel();
        let out = process.stdout.take().unwrap();
        thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                if tx
                    .send(serde_json::from_str(&line.unwrap()).unwrap())
                    .is_err()
                {
                    break;
                }
            }
        });
        let mut editor = Self {
            process,
            messages,
            updates: vec![],
        };
        editor.request(
            "initialize",
            json!({"protocolVersion":1,"clientCapabilities":{"session":{"notices":{},"compaction":{}},"plan":{},"subagents":{},"elicitation":{"form":{}}}}),
        );
        editor
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        self.updates.clear();
        let request = json!({"jsonrpc":"2.0","method":method,"id":1,"params":params});
        writeln!(self.process.stdin.as_mut().unwrap(), "{request}").unwrap();
        loop {
            let msg = self
                .messages
                .recv_timeout(Duration::from_secs(20))
                .expect("missing ACP reply");
            if msg["method"] == "session/update" {
                self.updates.push(msg["params"]["update"].clone());
            } else if msg["method"] == "elicitation/create" {
                let review = &msg["params"];
                if review["requestedSchema"]["properties"]["decision"]["oneOf"][0]["const"] == "no"
                {
                    // Exercise confirmation without permitting external submissions.
                    let message = review["message"].as_str().unwrap();
                    let approve = message.ends_with("/goal set fixture goal")
                        || message.ends_with("/goal clear")
                        || message.trim_end().ends_with("/export-session");
                    let response = json!({"jsonrpc":"2.0","id":msg["id"],"result":{
                        "action":"accept","content":{"decision":if approve {"yes"} else {"no"}}
                    }});
                    writeln!(self.process.stdin.as_mut().unwrap(), "{response}").unwrap();
                    continue;
                }
                assert!(
                    review["message"]
                        .as_str()
                        .unwrap()
                        .contains("# Revised fixture")
                );
                assert!(self.updates.iter().any(|update| {
                    update["plan"]["content"] == "# Revised fixture"
                        && update["plan"]["path"].is_string()
                }));
                let response = json!({"jsonrpc":"2.0","id":msg["id"],"result":{
                    "action":"accept","content":{"decision":"implement_current_context"}
                }});
                writeln!(self.process.stdin.as_mut().unwrap(), "{response}").unwrap();
            } else if msg["method"] == "session/request_permission" {
                // Only the fixture edit in the temporary project is expected.
                let call = msg["params"]["toolCall"].to_string();
                assert!(call.contains("sample.txt") || call.contains("sample.png"));
                let response = json!({"jsonrpc":"2.0","id":msg["id"],"result":{
                    "outcome":{"outcome":"selected","optionId":"grant"}
                }});
                writeln!(self.process.stdin.as_mut().unwrap(), "{response}").unwrap();
            } else {
                assert!(msg["error"].is_null(), "{method}: {msg}");
                return msg["result"].clone();
            }
        }
    }
}

fn mock_model(root: &Path, calls: Vec<(&'static str, Value)>) {
    // Sandboxed test runners can deny the daemon's directory fchmod.
    configure_model(root, calls, false);
}

fn configure_model(root: &Path, calls: Vec<(&'static str, Value)>, scratch: bool) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let dir = root.join(".config/polytoken");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("config.yaml"),
        format!(
            r#"
defaults: {{full: mocktest}}
daemon:
  scratch_space: {scratch}
  goal_driver: {{max_continuations_per_goal: 0}}
  retry: {{max_retries: 2, base_delay_ms: 100}}
providers:
  mock:
    kind: {{type: custom_anthropic_compatible}}
    url: http://{}
    auth: {{type: static_key, key: unused}}
models:
  mocktest:
    provider: mock
    provider_name: test
    supports_vision: true
    class: full
    variant: claude
    context_window: 100000
    max_output_tokens_per_turn: 4096
  second:
    provider: mock
    provider_name: second
    class: full
    variant: claude
    context_window: 100000
    max_output_tokens_per_turn: 4096
"#,
            server.server_addr()
        ),
    )
    .unwrap();
    thread::spawn(move || {
        let events = [
            json!({"type":"message_start","message":{"id":"msg_test","role":"assistant","type":"message","model":"test","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"fixture answer"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
            json!({"type":"message_stop"}),
        ];
        let mut responses = calls.into_iter().enumerate().map(|(index, (name, input))| {
            let mut call = events.clone();
            call[1]["content_block"] =
                json!({"type":"tool_use","id":format!("toolu_{index}"),"name":name,"input":{}});
            call[2]["delta"] = json!({"type":"input_json_delta","partial_json":input.to_string()});
            call[4]["delta"]["stop_reason"] = json!("tool_use");
            call
        });
        let mut reported_progress = false;
        let mut unavailable = true;
        while let Ok(Some(mut request)) = server.recv_timeout(Duration::from_secs(30)) {
            // Background title inference must not consume the next scripted tool.
            let payload: Value = serde_json::from_reader(request.as_reader()).unwrap();
            if unavailable && payload["messages"].to_string().contains("retry fixture") {
                unavailable = false;
                request.respond(tiny_http::Response::from_string(
                    r#"{"type":"error","error":{"type":"api_error","message":"temporary provider failure"}}"#
                ).with_status_code(503)).unwrap();
                continue;
            }
            let tools = payload["tools"].as_array().map_or(&[][..], Vec::as_slice);
            let response = if !reported_progress
                && tools.iter().any(|t| t["name"] == "progress_update")
            {
                reported_progress = true;
                let mut call = events.clone();
                call[1]["content_block"] = json!({"type":"tool_use","id":"child_progress","name":"progress_update","input":{}});
                call[2]["delta"] = json!({"type":"input_json_delta","partial_json":r#"{"phase":"investigating"}"#});
                call[4]["delta"]["stop_reason"] = json!("tool_use");
                call
            } else if !tools.is_empty() && !tools.iter().any(|t| t["name"] == "_infer_title") {
                responses.next().unwrap_or_else(|| events.clone())
            } else {
                events.clone()
            };
            let body: String = response
                .iter()
                .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap()))
                .collect();
            let _ = request.respond(
                tiny_http::Response::from_string(body).with_header(
                    "Content-Type: text/event-stream"
                        .parse::<tiny_http::Header>()
                        .unwrap(),
                ),
            );
        }
    });
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn transient_provider_failure() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    mock_model(root, vec![]);
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    let reply = editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":"retry fixture"}]}),
    );
    let updates = std::mem::take(&mut editor.updates);
    drop(editor);
    project.stop(id);
    assert_eq!(reply["stopReason"], "end_turn");
    let notices = updates
        .iter()
        .filter(|u| u["sessionUpdate"] == "notice")
        .collect::<Vec<_>>();
    assert!(
        notices.iter().any(|n| n["title"]
            .as_str()
            .is_some_and(|s| s.contains("retry 1/2") && s.contains("503"))),
        "{notices:?}"
    );
    assert!(
        updates
            .iter()
            .any(|u| u["content"]["text"] == "fixture answer")
    );
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn pinned_files() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    fs::write(root.join("sample.txt"), "fixture").unwrap();
    mock_model(
        root,
        vec![(
            "flag_important",
            json!({"path":"sample.txt","mode":"included"}),
        )],
    );
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":"Take notes and pin sample.txt"}]}),
    );
    let updates = std::mem::take(&mut editor.updates);
    editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":"/pins"}]}),
    );
    let listing = std::mem::take(&mut editor.updates);
    // Panel changes must be visible without another prompt or daemon event.
    for (value, event) in [("hidden", "plan_removed"), ("pins", "plan_update")] {
        let response = editor.request(
            "session/set_config_option",
            json!({"sessionId":id,"configId":"panel","value":value}),
        );
        assert!(
            response["configOptions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|o| o["id"] == "panel" && o["currentValue"] == value)
        );
        while !editor.updates.iter().any(|u| u["sessionUpdate"] == event) {
            let msg = editor
                .messages
                .recv_timeout(Duration::from_secs(5))
                .expect("missing panel change");
            editor.updates.push(msg["params"]["update"].clone());
        }
    }
    drop(editor);
    project.stop(id);
    assert!(
        updates
            .iter()
            .any(|u| u["locations"][0]["path"] == json!(root.join("sample.txt")))
    );
    assert!(
        updates
            .iter()
            .any(|u| u["plan"]["path"] == json!(root.join("sample.txt"))
                && u["plan"]["content"]
                    .as_str()
                    .is_some_and(|s| s.contains("Included: `sample.txt`"))),
        "{updates:?}"
    );
    assert!(listing.iter().any(|u| {
        u["content"]["text"]
            .as_str()
            .is_some_and(|s| s.contains("Included: `sample.txt`"))
    }));
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn scratch_write() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    configure_model(
        root,
        vec![(
            "scratch_file_write",
            json!({"path":"notes.md","content":"working notes"}),
        )],
        true,
    );
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":"Take notes"}]}),
    );
    let updates = std::mem::take(&mut editor.updates);
    drop(editor);
    project.stop(id);
    assert!(!root.join("notes.md").exists());
    assert!(
        updates
            .iter()
            .any(|u| u["toolCallId"] == "toolu_0" && u["status"] == "completed"),
        "{updates:?}"
    );
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn image_previews() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    fs::write(root.join("sample.png"), STANDARD.decode(png).unwrap()).unwrap();
    mock_model(root, vec![("file_read", json!({"path":"sample.png"}))]);
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[
            {"type":"text","text":"Compare the two images."},
            {"type":"image","mimeType":"image/png","data":png}
        ]}),
    );
    let has_preview = |updates: &[Value]| {
        updates.iter().any(|u| {
            u["content"].as_array().is_some_and(|entries| {
                entries
                    .iter()
                    .any(|e| e["content"]["type"] == "image" && e["content"]["data"] == png)
            })
        })
    };
    let live = std::mem::take(&mut editor.updates);
    drop(editor);
    let mut editor = Editor::open(&project);
    editor.request(
        "session/load",
        json!({"cwd":root,"mcpServers":[],"sessionId":id}),
    );
    let replay = std::mem::take(&mut editor.updates);
    drop(editor);
    project.stop(id);
    assert!(has_preview(&live), "Missing live tool image: {live:?}");
    assert!(
        has_preview(&replay),
        "Missing replayed tool image: {replay:?}"
    );
    assert!(
        replay
            .iter()
            .any(|u| u["sessionUpdate"] == "user_message_chunk" && u["content"]["data"] == png),
        "Missing prompt image: {replay:?}"
    );
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn slash_commands() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    mock_model(root, vec![]);
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    let mut notices = Vec::new();
    let mut menu = false;
    let mut run = |text: &str| {
        let reply = editor.request(
            "session/prompt",
            json!({"sessionId":id,"prompt":[{"type":"text","text":text}]}),
        );
        assert_eq!(reply["stopReason"], "end_turn");
        for update in &editor.updates {
            if update["sessionUpdate"] == "notice" {
                notices.push(update["title"].as_str().unwrap().to_owned());
            }
            if update["sessionUpdate"] == "available_commands_update" {
                menu = update["availableCommands"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|c| c["name"] == "goal");
            }
        }
        editor
            .updates
            .iter()
            .filter_map(|u| u["content"]["text"].as_str())
            .collect::<String>()
    };
    for (command, expected) in [
        ("/help", "/goal"),
        ("/goal", "No active goal"),
        ("/version", "Daemon version"),
        ("/models", "mocktest"),
        ("/model second", "second"),
        ("/model", "current: second"),
        ("/facet plan", "plan"),
        ("/facet execute", "execute"),
        ("/permissions", "Permission monitor"),
        ("/plugins", "plugin"),
        ("/lsp", "Language servers"),
        ("/model-options", "Model request options"),
        ("/mcp", "MCP"),
        ("/refresh", "Refreshed"),
        ("/todos", "No todos"),
        ("/pins", "No pinned files"),
        ("/jobs", "No retained jobs"),
        ("/subagents", "No subagents"),
        ("/fyi", "No conversation updates"),
        ("/title Testing", "Testing"),
        ("/star-session", "starred"),
        ("/new", "cancelled"),
        ("/goal set fixture goal", "Goal set."),
        ("/goal", "fixture goal"),
        ("/goal pause", "Goal paused."),
        ("/goal", "Goal (paused)"),
        ("/goal resume", "Goal resumed."),
        ("/goal clear", "Goal clear"),
        ("/goal", "No active goal"),
        ("/export-session", "Exported to"),
        ("/detach", "Detached"),
    ] {
        let output = run(command);
        assert!(output.contains(expected), "{command}: {output}");
        if !command.starts_with("/goal set") && command != "/goal resume" {
            assert!(!output.contains("fixture answer"));
        } else {
            assert!(output.contains("fixture answer"));
        }
    }
    drop(editor);
    project.stop(id);
    assert!(menu);
    assert!(
        !notices.iter().any(|s| s.starts_with("Model: second")),
        "{notices:?}"
    );
    assert!(
        notices
            .iter()
            .any(|s| s.starts_with("Goal ") && s.contains("fixture goal")),
        "{notices:?}"
    );
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn new_list_load_and_resume() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    mock_model(
        root,
        vec![
            ("conversation_update", json!({"text":"Checking the build."})),
            (
                "file_write",
                json!({"path":"sample.txt","content":"edited\n"}),
            ),
            ("conversation_update", json!({"text":"Build checked."})),
        ],
    );
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    let first_pid = project.pid(id).unwrap();
    let original_mode = new["configOptions"][0]["currentValue"].clone();
    let notifications = new["configOptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "notifications")
        .unwrap();
    assert_eq!(notifications["currentValue"], "important");
    assert_eq!(notifications["options"].as_array().unwrap().len(), 4);
    let mut switched_model = false;
    let mut select = |editor: &mut Editor, option: &str, value: &str| {
        let response = editor.request(
            "session/set_config_option",
            json!({"sessionId":id,"configId":option,"value":value}),
        );
        assert!(
            response["configOptions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|o| o["id"] == option && o["currentValue"] == value),
            "{response}"
        );
        switched_model |= editor
            .updates
            .iter()
            .any(|u| u["sessionUpdate"] == "notice" && u["title"] == "Model: second");
    };
    select(&mut editor, "notifications", "all");
    select(&mut editor, "model", "second");
    select(&mut editor, "mode", "plan");
    select(&mut editor, "mode", original_mode.as_str().unwrap());
    let params = json!({"cwd":root,"mcpServers":[],"sessionId":id});
    let prompt = json!({"sessionId":id,"prompt":[{"type":"text","text":"fixture question"}]});
    assert_eq!(
        editor.request("session/prompt", prompt.clone())["stopReason"],
        "end_turn"
    );
    assert!(
        editor
            .updates
            .iter()
            .any(|u| u["sessionUpdate"] == "usage_update"
                && u["size"].as_u64().is_some_and(|n| n > 0)
                && u["used"].is_u64())
    );
    let has_status = |editor: &Editor| {
        let titles: Vec<_> = editor
            .updates
            .iter()
            .filter(|u| u["sessionUpdate"] == "tool_call")
            .filter_map(|u| u["title"].as_str()?.strip_prefix("Status: "))
            .collect();
        titles == ["Checking the build.", "Build checked."]
    };
    assert!(
        has_status(&editor),
        "missing live status: {:?}",
        editor.updates
    );
    let notices: Vec<_> = editor
        .updates
        .iter()
        .filter(|u| u["sessionUpdate"] == "notice")
        .map(|u| u["title"].as_str().unwrap())
        .collect();
    assert!(
        notices.ends_with(&["Checking the build.", "Build checked."]),
        "{notices:?}"
    );
    assert!(
        switched_model || notices.contains(&"Model: second"),
        "{notices:?}"
    );
    let title = editor
        .updates
        .iter()
        .rev()
        .find(|u| u["sessionUpdate"] == "session_info_update")
        .and_then(|u| u["title"].as_str())
        .unwrap_or_default();
    assert!(
        title.ends_with("Build checked.") && !title.contains("Checking the build."),
        "title: {title}"
    );
    let has_edit = |editor: &Editor| {
        editor.updates.iter().any(|u| {
            let diff = &u["content"][0];
            diff["type"] == "diff"
                && diff["path"] == root.join("sample.txt").to_str().unwrap()
                && diff["newText"] == "edited\n"
        })
    };
    assert!(has_edit(&editor), "no edit: {:?}", editor.updates);
    assert_eq!(
        fs::read_to_string(root.join("sample.txt")).unwrap(),
        "edited\n"
    );
    drop(editor);

    let mut editor = Editor::open(&project);
    let list = editor.request("session/list", json!({"cwd":root}));
    assert_eq!(list["sessions"][0]["sessionId"], id);
    let elsewhere = editor.request("session/list", json!({"cwd":root.join(".config")}));
    assert_eq!(elsewhere["sessions"], json!([]));
    editor.request("session/load", params.clone());
    assert!(
        !editor
            .updates
            .iter()
            .any(|u| u["sessionUpdate"] == "notice")
    );
    assert!(
        has_edit(&editor),
        "missing edit replay: {:?}",
        editor.updates
    );
    assert!(
        has_status(&editor),
        "missing replayed status: {:?}",
        editor.updates
    );
    assert_eq!(project.pid(id), Some(first_pid));
    for text in ["fixture question", "fixture answer"] {
        assert!(
            editor.updates.iter().any(|u| u["content"]["text"] == text),
            "{:?}",
            editor.updates
        );
    }
    drop(editor);
    project.stop(id);
    assert_eq!(project.pid(id), None);
    let mut editor = Editor::open(&project);
    let list = editor.request("session/list", json!({"cwd":root}));
    assert_eq!(list["sessions"][0]["sessionId"], id);
    editor.request("session/resume", params);
    assert_ne!(project.pid(id).unwrap(), first_pid);
    assert!(editor.updates.iter().all(|u| matches!(
        u["sessionUpdate"].as_str(),
        Some("session_info_update" | "available_commands_update")
    )));
    assert_eq!(
        editor.request("session/prompt", prompt)["stopReason"],
        "end_turn"
    );
    drop(editor);
    project.stop(id);
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn delegation_links_and_progress() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    mock_model(
        root,
        vec![(
            "subagent",
            json!({"subagent_type":"critic","name":"edge-case-review","prompt":"Review the fixture"}),
        )],
    );
    let agents = root.join(".config/polytoken/subagents");
    fs::create_dir_all(&agents).unwrap();
    fs::write(
        agents.join("critic.md"),
        "---\nname: critic\npolytoken:\n  tools: []\n---\nReview the fixture.\n",
    )
    .unwrap();
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":"Delegate review"}]}),
    );
    let link = |updates: &[Value]| {
        updates.iter().find_map(|u| {
            u["content"]
                .as_array()?
                .iter()
                .find(|c| c["type"] == "session")?["sessionId"]
                .as_str()
                .map(str::to_owned)
        })
    };
    let child = link(&editor.updates).expect("delegation should link to its child");
    assert!(editor.updates.iter().any(|u| {
        u["sessionId"] == child
            && u["title"]
                .as_str()
                .is_some_and(|t| t.starts_with("edge-case-review · critic"))
    }));
    assert!(
        editor
            .updates
            .iter()
            .any(|u| u["sessionUpdate"] == "session_message"
                && u["recipientSessionId"] == child
                && u["senderSessionId"] == id)
    );
    while !editor
        .updates
        .iter()
        .any(|u| u["sessionId"] == child && u["state"]["state"] == "idle")
    {
        let msg = editor
            .messages
            .recv_timeout(Duration::from_secs(10))
            .unwrap();
        editor.updates.push(msg["params"]["update"].clone());
    }
    assert!(editor.updates.iter().any(|u| {
        u["content"]["text"]
            .as_str()
            .is_some_and(|text| text.contains("Phase: investigating"))
    }));
    // No additional session/prompt: Polytoken starts its own notification
    // turn after the child finishes, with a different prompt_id.
    loop {
        let msg = editor
            .messages
            .recv_timeout(Duration::from_secs(10))
            .expect("missing notification-driven parent response");
        if msg["params"]["sessionId"] == id
            && msg["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
            && msg["params"]["update"]["content"]["text"] == "fixture answer"
        {
            break;
        }
    }
    let check_index = |editor: &mut Editor| {
        editor.request(
            "session/prompt",
            json!({"sessionId":id,"prompt":[{"type":"text","text":"/subagents"}]}),
        );
        assert_eq!(link(&editor.updates).as_ref(), Some(&child));
        assert!(editor.updates.iter().any(|u| u["title"] == "Subagents (1)"
            && u["content"].to_string().contains("edge-case-review")));
        assert!(
            !editor
                .updates
                .iter()
                .any(|u| u["sessionUpdate"] == "session_message")
        );
    };
    check_index(&mut editor);
    drop(editor);
    let mut editor = Editor::open(&project);
    editor.request(
        "session/load",
        json!({"cwd":root,"mcpServers":[],"sessionId":id}),
    );
    let replay = link(&editor.updates);
    let child_replayed = editor
        .updates
        .iter()
        .any(|u| u["senderSessionId"] == id && u["recipientSessionId"] == child);
    check_index(&mut editor);
    drop(editor);
    project.stop(id);
    assert_eq!(replay, Some(child));
    assert!(child_replayed);
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn plan_review_and_todos() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    mock_model(
        root,
        vec![
            ("write_plan", json!({"content":"# Initial fixture"})),
            (
                "edit_plan",
                json!({"old_string":"Initial","new_string":"Revised"}),
            ),
            ("handoff_plan", json!({"facet":"execute"})),
            (
                "todo_create",
                json!({"title":"Build fixture","description":"Create a sample"}),
            ),
            ("todo_update", json!({"id":1,"status":"in_progress"})),
            ("todo_complete", json!({"id":1})),
        ],
    );
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    editor.request(
        "session/set_config_option",
        json!({"sessionId":id,"configId":"mode","value":"plan"}),
    );
    let reply = editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":"Plan and implement"}]}),
    );
    let updates = std::mem::take(&mut editor.updates);
    drop(editor);
    project.stop(id);
    assert_eq!(reply["stopReason"], "end_turn");
    let plans: Vec<_> = updates
        .iter()
        .filter(|u| u["sessionUpdate"] == "plan_update")
        .map(|u| &u["plan"])
        .collect();
    assert!(
        plans
            .iter()
            .any(|p| p["content"] == "# Initial fixture" && p["path"].is_string()),
        "{plans:?}"
    );
    let path = plans
        .iter()
        .find(|p| p["content"] == "# Initial fixture")
        .unwrap()["path"]
        .as_str()
        .unwrap();
    for label in ["Plan written", "Plan updated"] {
        assert!(
            updates.iter().any(|u| u["content"]["text"]
                .as_str()
                .is_some_and(|s| s.contains(label) && s.contains(&format!("](<{path}>)")))),
            "{label}: {updates:?}"
        );
    }
    assert!(
        plans
            .iter()
            .any(|p| p["content"] == "# Revised fixture" && p["path"].is_string()),
        "{plans:?}"
    );
    let statuses: Vec<_> = plans
        .iter()
        .filter_map(|p| p["entries"][0]["status"].as_str())
        .collect();
    assert_eq!(
        statuses,
        ["pending", "in_progress", "completed"],
        "{plans:?}"
    );
    let mode = updates.iter().rev().find_map(|u| {
        u["configOptions"]
            .as_array()?
            .iter()
            .find(|o| o["id"] == "mode")
    });
    assert_eq!(mode.unwrap()["currentValue"], "execute");
}
