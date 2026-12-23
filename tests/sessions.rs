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
    titles: std::collections::HashMap<String, String>,
    hello: Value,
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
        Self::launch(project.command(env!("CARGO_BIN_EXE_polytoken-attach-acp")))
    }

    fn launch(command: Command) -> Self {
        Self::launch_with_meta(command, json!({}))
    }

    fn launch_with_meta(mut command: Command, meta: Value) -> Self {
        let mut process = command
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
            titles: Default::default(),
            hello: Value::Null,
        };
        editor.hello = editor.request(
            "initialize",
            json!({"protocolVersion":1,"clientCapabilities":{
                "_meta":meta,
                "session":{"notices":{},"compaction":{}},
                "plan":{},"subagents":{},"elicitation":{"form":{}}
            }}),
        );
        editor
    }

    fn record_update(&mut self, msg: &Value) {
        let params = &msg["params"];
        let update = &params["update"];
        if update["sessionUpdate"] == "session_info_update"
            && let Some(title) = update["title"].as_str()
        {
            self.titles.insert(
                params["sessionId"].as_str().unwrap().to_owned(),
                title.to_owned(),
            );
        }
        self.updates.push(update.clone());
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
                self.record_update(&msg);
            } else if msg["method"] == "elicitation/create" {
                let review = &msg["params"];
                if review["requestedSchema"]["properties"]["decision"]["oneOf"][0]["const"] == "no"
                {
                    // Exercise confirmation without permitting external submissions.
                    let message = review["message"].as_str().unwrap();
                    assert!(
                        message.ends_with("/goal clear") || message.trim_end().ends_with("/clear"),
                        "unexpected confirmation: {message}"
                    );
                    let approve = message.ends_with("/goal clear");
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
                let call = msg["params"]["toolCall"].to_string();
                assert!(
                    [
                        "sample.txt",
                        "sample.png",
                        "mcp__petal__models",
                        "mcp__petal__delegate",
                        "mcp__petal__wait",
                        "mcp__acp__fixture_probe"
                    ]
                    .iter()
                    .any(|expected| call.contains(expected)),
                    "{call}"
                );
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

fn answer_events() -> [Value; 6] {
    [
        json!({"type":"message_start","message":{"id":"msg_test","role":"assistant","type":"message","model":"test","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"fixture answer"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
        json!({"type":"message_stop"}),
    ]
}

fn event_stream(response: &[Value]) -> String {
    response
        .iter()
        .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap()))
        .collect()
}

fn mock_model(
    root: &Path,
    calls: Vec<(&'static str, Value)>,
) -> mpsc::Receiver<tiny_http::Request> {
    // Sandboxed test runners can deny the daemon's directory fchmod.
    configure_model(root, calls, false)
}

fn configure_model(
    root: &Path,
    calls: Vec<(&'static str, Value)>,
    scratch: bool,
) -> mpsc::Receiver<tiny_http::Request> {
    let (hold, held) = mpsc::channel();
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
        let events = answer_events();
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
        let mut held_once = false;
        while let Ok(Some(mut request)) = server.recv_timeout(Duration::from_secs(30)) {
            // Background title inference must not consume the next scripted tool.
            let payload: Value = serde_json::from_reader(request.as_reader()).unwrap();
            let messages = payload["messages"].to_string();
            if unavailable && messages.contains("retry fixture") {
                unavailable = false;
                request.respond(tiny_http::Response::from_string(
                    r#"{"type":"error","error":{"type":"api_error","message":"temporary provider failure"}}"#
                ).with_status_code(503)).unwrap();
                continue;
            }
            let tools = payload["tools"].as_array().map_or(&[][..], Vec::as_slice);
            if !held_once
                && !tools.is_empty()
                && !tools.iter().any(|t| t["name"] == "_infer_title")
                && (messages.contains("hold for interrupt")
                    || (messages.contains("hold background")
                        && messages.contains("fixture answer")))
            {
                held_once = true;
                hold.send(request).unwrap();
                continue;
            }
            if messages.contains("exercise MCP")
                && !tools.is_empty()
                && !tools.iter().any(|t| t["name"] == "_infer_title")
            {
                assert!(
                    tools.iter().any(|t| t["name"] == "mcp__acp__fixture_probe"
                        && t["description"]
                            .as_str()
                            .is_some_and(|d| d.contains("mcp__fixture__probe"))),
                    "Missing original MCP name in the mock model's tool catalog"
                );
                assert!(tools.iter().any(|t| t["name"] == "mcp__petal__models"));
                assert!(!tools.iter().any(|t| t["name"] == "mcp__acp__petal_models"));
            }
            let mut response = if !reported_progress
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
            if response[1]["content_block"]["type"] == "text"
                && messages.contains("report selected model")
            {
                response[2]["delta"]["text"] = payload["model"].clone();
            }
            if response[1]["content_block"]["name"] == "job_block" {
                let id = messages
                    .split_once("backgrounded as job ")
                    .expect("missing background job handle")
                    .1
                    .split_once(". Use")
                    .unwrap()
                    .0;
                let mut args: Value =
                    serde_json::from_str(response[2]["delta"]["partial_json"].as_str().unwrap())
                        .unwrap();
                args["job_id"] = json!(id);
                response[2]["delta"]["partial_json"] = json!(args.to_string());
            }
            let mut response = Vec::from(response);
            if response[1]["content_block"]["type"] == "text" && messages.contains("split answer") {
                response[2]["delta"]["text"] = json!("fixture ");
                response.insert(3, response[2].clone());
                response[3]["delta"]["text"] = json!("answer");
            }
            if response[1]["content_block"]["type"] == "text"
                && messages.contains("steering fixture input")
                && messages.contains("steering fixture tool output")
            {
                assert_eq!(messages.matches("steering fixture input").count(), 1);
                response[2]["delta"]["text"] = json!("answer after steering");
            }
            let body = event_stream(&response);
            let _ = request.respond(
                tiny_http::Response::from_string(body).with_header(
                    "Content-Type: text/event-stream"
                        .parse::<tiny_http::Header>()
                        .unwrap(),
                ),
            );
        }
    });
    held
}

#[test]
#[ignore = "requires polytoken on PATH"]
fn interrupt_then_prompt() {
    exercise_interrupt(Scenario::Provider);
}

#[test]
#[ignore = "requires polytoken on PATH"]
fn resume_continues_active_turn() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    let held = mock_model(root, vec![]);
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    let prompt = |key, text: &str| {
        json!({"jsonrpc":"2.0","id":key,"method":"session/prompt",
            "params":{"sessionId":id,"prompt":[{"type":"text","text":text}]}})
    };
    writeln!(
        editor.process.stdin.as_mut().unwrap(),
        "{}",
        prompt(2, "hold for interrupt")
    )
    .unwrap();
    let request = held.recv_timeout(Duration::from_secs(10)).unwrap();
    drop(editor);

    let mut editor = Editor::launch_with_meta(
        project.command(env!("CARGO_BIN_EXE_polytoken-attach-acp")),
        json!({"albedo.backgroundTurn":true}),
    );
    let params = json!({"cwd":root,"sessionId":id,"mcpServers":[]});
    editor.request("session/resume", params.clone());
    let mut resume = prompt(3, "continuation placeholder");
    resume["params"]["_meta"] = json!({"albedo.continueActiveTurn":true});
    let input = editor.process.stdin.as_mut().unwrap();
    writeln!(input, "{resume}\n{}", prompt(4, "report selected model")).unwrap();
    // Wait for the session loop to handle both prompts before releasing the model.
    editor.request("session/prompt", prompt(1, "/model")["params"].clone());

    let events = answer_events();
    let start = event_stream(&events[..3]);
    let end = event_stream(&events[3..]);
    let mut writer = request.into_writer();
    write!(
        writer,
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{start}",
        start.len() + end.len()
    )
    .unwrap();
    writer.flush().unwrap();
    let mut writer = Some(writer);
    let mut observed = Vec::new();
    while let Ok(msg) = editor.messages.recv_timeout(Duration::from_secs(10)) {
        let update = &msg["params"]["update"];
        if update["sessionUpdate"] == "agent_message_chunk" {
            observed.push(update["content"]["text"].clone());
        } else if msg["id"].is_number() {
            observed.push(json!([msg["id"], msg["result"]["stopReason"]]));
        } else if msg["method"] == "_albedo/background_turn" {
            observed.push(msg["params"].clone());
        } else {
            continue;
        }
        // Withhold message_stop until the client sees the first chunk.
        if let Some(mut writer) = writer.take() {
            writer.write_all(end.as_bytes()).unwrap();
            writer.flush().unwrap();
        }
        if msg["id"] == 4 {
            break;
        }
    }
    drop(writer);
    drop(editor);
    let mut replay = Editor::open(&project);
    replay.request("session/load", params);
    let prompts: Vec<_> = replay
        .updates
        .iter()
        .filter(|u| u["sessionUpdate"] == "user_message_chunk")
        .map(|u| u["content"]["text"].clone())
        .collect();
    drop(replay);
    project.stop(id);
    assert_eq!(
        json!(observed),
        json!(["fixture answer", [3, "end_turn"], "test", [4, "end_turn"]])
    );
    assert_eq!(prompts, ["hold for interrupt", "report selected model"]);
}

#[test]
#[ignore = "requires polytoken on PATH"]
fn steering_reaches_the_next_model_request() {
    exercise_steering(false);
}

#[test]
#[ignore = "requires polytoken and Polytoken test Petal on PATH"]
fn steering_reaches_the_next_model_request_through_petal() {
    exercise_steering(true);
}

fn exercise_steering(through_petal: bool) {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    fs::write(root.join("probe.txt"), "steering fixture tool output").unwrap();
    let held = mock_model(root, vec![]);
    let mut editor = if through_petal {
        let config = root.join("petal.toml");
        let other = root.join("other.py");
        fs::write(&other, r#"
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    if 'id' not in request:
        continue
    result = {'protocolVersion':1,'agentCapabilities':{}} if request['method'] == 'initialize' else {'sessionId':'fixture'}
    print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':result}),flush=True)
"#).unwrap();
        let config_text = include_str!("../petal.example.toml").replace(
            "polytoken-attach-acp",
            env!("CARGO_BIN_EXE_polytoken-attach-acp"),
        );
        fs::write(&config, format!("{config_text}\n[[accounts]]\nname='fixture'\n[[accounts.models]]\nid='fixture/default'\ncommand=['python3',{other:?}]\n")).unwrap();
        let mut command = project.command(env!("CARGO_BIN_EXE_petal-acp"));
        command.arg("--config").arg(config);
        Editor::launch_with_meta(command, json!({"albedo.backgroundTurn":true}))
    } else {
        Editor::launch_with_meta(
            project.command(env!("CARGO_BIN_EXE_polytoken-attach-acp")),
            json!({"albedo.backgroundTurn":true}),
        )
    };
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    if through_petal {
        assert!(id.starts_with("petal-"));
        editor.request(
            "session/set_config_option",
            json!({"sessionId":id,"configId":"model","value":"polytoken/default"}),
        );
    }
    let support = editor.request("_albedo/steering_supported", json!({"sessionId":id}));
    let params = |text: &str| json!({"sessionId":id,"prompt":[{"type":"text","text":text}]});
    writeln!(editor.process.stdin.as_mut().unwrap(), "{}", json!({
        "jsonrpc":"2.0", "id":2, "method":"session/prompt", "params":params("hold for interrupt")
    })).unwrap();
    let request = held.recv_timeout(Duration::from_secs(10)).unwrap();
    let admitted = editor.request("_session/steering", params("steering fixture input"));
    let mut events = answer_events();
    events[1]["content_block"] =
        json!({"type":"tool_use","id":"toolu_steering","name":"file_read","input":{}});
    events[2]["delta"] =
        json!({"type":"input_json_delta","partial_json":r#"{"path":"probe.txt"}"#});
    events[4]["delta"]["stop_reason"] = json!("tool_use");
    request
        .respond(
            tiny_http::Response::from_string(event_stream(&events)).with_header(
                "Content-Type: text/event-stream"
                    .parse::<tiny_http::Header>()
                    .unwrap(),
            ),
        )
        .unwrap();
    let mut text = String::new();
    let mut background = false;
    let terminal = loop {
        let frame = editor
            .messages
            .recv_timeout(Duration::from_secs(10))
            .unwrap();
        if frame["id"] == 2 {
            break frame;
        }
        let update = &frame["params"]["update"];
        if update["sessionUpdate"] == "agent_message_chunk" {
            text.push_str(update["content"]["text"].as_str().unwrap());
        }
        background |= frame["method"] == "_albedo/background_turn";
    };
    let idle = editor.request("_session/steering", params("do not submit"));
    let supports_steering = editor.hello["_meta"]["steering"]["supported"].clone();
    drop(editor);
    let rows = project
        .command("polytoken")
        .args(["sessions", "--format", "json"])
        .output()
        .unwrap();
    let rows: Vec<Value> = serde_json::from_slice(&rows.stdout).unwrap();
    assert_eq!(rows.len(), 1);
    project.stop(rows[0]["session_id"].as_str().unwrap());
    assert_eq!(
        supports_steering,
        if through_petal {
            Value::Null
        } else {
            json!(true)
        }
    );
    assert_eq!(support["supported"], true);
    assert_eq!(admitted["outcome"], "injected");
    assert_eq!(idle["outcome"], "promptRequired");
    assert_eq!(terminal["result"]["stopReason"], "end_turn");
    assert_eq!(text, "answer after steering");
    assert!(!background);
}

#[test]
#[ignore = "requires polytoken on PATH"]
fn interrupt_after_resume() {
    exercise_interrupt(Scenario::Resume);
}

#[test]
#[ignore = "requires polytoken and a shell on PATH"]
fn interrupt_job_block() {
    exercise_interrupt(Scenario::Job);
}

#[test]
#[ignore = "requires polytoken, petal and a shell on PATH"]
fn interrupt_job_block_through_petal() {
    exercise_interrupt(Scenario::PetalJob);
}

#[test]
#[ignore = "requires polytoken and a shell on PATH"]
fn queue_during_job_block() {
    exercise_interrupt(Scenario::Queue);
}

#[test]
#[ignore = "requires polytoken and a shell on PATH"]
fn queue_model_switch() {
    exercise_interrupt(Scenario::Model);
}

#[test]
#[ignore = "requires polytoken, petal and a shell on PATH"]
fn queue_model_switch_through_petal() {
    exercise_interrupt(Scenario::PetalModel);
}

#[derive(PartialEq)]
enum Scenario {
    Provider,
    Resume,
    Job,
    PetalJob,
    Queue,
    Model,
    PetalModel,
}

fn exercise_interrupt(scenario: Scenario) {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    let job = !matches!(scenario, Scenario::Provider | Scenario::Resume);
    let switch = matches!(scenario, Scenario::Model | Scenario::PetalModel);
    let interrupt = !switch && scenario != Scenario::Queue;
    let wait = if interrupt { 20 } else { 1 };
    let held = mock_model(
        root,
        if job {
            vec![
                (
                    "shell_exec",
                    json!({"command":"sleep 25","background":true,"name":"fixture-wait"}),
                ),
                (
                    "job_block",
                    json!({"wait_seconds":wait,"timeout_seconds":25}),
                ),
            ]
        } else {
            vec![]
        },
    );
    let mut editor = if matches!(scenario, Scenario::PetalJob | Scenario::PetalModel) {
        let file = root.join("petal.toml");
        fs::write(
            &file,
            include_str!("../petal.example.toml").replace(
                "polytoken-attach-acp",
                env!("CARGO_BIN_EXE_polytoken-attach-acp"),
            ),
        )
        .unwrap();
        let mut cmd = project.command(env!("CARGO_BIN_EXE_petal-acp"));
        cmd.args(["polytoken/default", "--account", "polytoken", "--config"])
            .arg(file);
        Editor::launch(cmd)
    } else {
        Editor::open(&project)
    };
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    let input = editor.process.stdin.as_mut().unwrap();
    let prompt = |key: u64, text: &str| {
        json!({"jsonrpc":"2.0","id":key,"method":"session/prompt",
        "params":{"sessionId":id,"prompt":[{"type":"text","text":text}]}})
    };
    writeln!(
        input,
        "{}",
        prompt(
            2,
            if job {
                "wait on fixture job"
            } else {
                "hold for interrupt"
            }
        )
    )
    .unwrap();
    let mut started = false;
    let mut slow = None;
    if job {
        while let Ok(msg) = editor.messages.recv_timeout(Duration::from_secs(8)) {
            if msg["method"] == "session/request_permission" {
                assert!(msg["params"]["toolCall"].to_string().contains("sleep 25"));
                writeln!(
                    input,
                    "{}",
                    json!({"jsonrpc":"2.0","id":msg["id"],"result":{
                        "outcome":{"outcome":"selected","optionId":"grant"}
                    }})
                )
                .unwrap();
            } else if msg["id"] == 2 {
                break;
            } else if msg["params"]["update"]["name"] == "job_block" {
                started = true;
                break;
            }
        }
        thread::sleep(Duration::from_millis(300));
    } else {
        slow = held.recv_timeout(Duration::from_secs(10)).ok();
        started = slow.is_some();
    }
    if scenario == Scenario::Resume {
        drop(editor);
        editor = Editor::open(&project);
        editor.request(
            "session/resume",
            json!({"cwd":root,"sessionId":id,"mcpServers":[]}),
        );
    }
    let input = editor.process.stdin.as_mut().unwrap();
    let cancel = json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":id}});
    let mut expected = Vec::new();
    if scenario == Scenario::Provider {
        writeln!(input, "{}", prompt(5, "discard before stop")).unwrap();
        expected.push((5, "cancelled"));
    }
    if scenario != Scenario::Resume {
        expected.push((2, if interrupt { "cancelled" } else { "end_turn" }));
    }
    if interrupt {
        writeln!(input, "{cancel}").unwrap();
    }
    if switch {
        let select = json!({"jsonrpc":"2.0","method":"session/set_config_option","id":5,
            "params":{"sessionId":id,"configId":"model","value":"mocktest"}});
        for request in [
            prompt(3, "/model second"),
            prompt(4, "report selected model"),
            select,
            prompt(6, "report selected model again"),
        ] {
            writeln!(input, "{request}").unwrap();
        }
        expected.extend([
            (3, "end_turn"),
            (4, "end_turn"),
            (5, "mocktest"),
            (6, "end_turn"),
        ]);
    } else {
        writeln!(
            input,
            "{}\n{}",
            prompt(3, "replacement"),
            prompt(4, "follow up")
        )
        .unwrap();
        expected.extend([(3, "end_turn"), (4, "end_turn")]);
    }
    let mut models = Vec::new();
    let mut replies = Vec::new();
    while let Ok(msg) = editor.messages.recv_timeout(Duration::from_secs(8)) {
        if let Some(model @ ("second" | "test")) =
            msg["params"]["update"]["content"]["text"].as_str()
        {
            models.push(model.to_owned());
        }
        if msg["id"].is_number() {
            replies.push(msg);
            if replies.len() == expected.len() {
                break;
            }
        }
    }
    drop(slow);
    drop(editor);
    let route = serde_json::from_str::<[String; 3]>(id).ok();
    project.stop(route.as_ref().map_or(id, |r| &r[2]));
    assert!(started, "turn did not reach the blocking operation");
    let outcomes: Vec<_> = replies
        .iter()
        .map(|r| {
            (
                r["id"].as_u64().unwrap(),
                r["result"]["stopReason"]
                    .as_str()
                    .or_else(|| {
                        r["result"]["configOptions"]
                            .as_array()?
                            .iter()
                            .find(|o| o["id"] == "model")?["currentValue"]
                            .as_str()
                    })
                    .unwrap_or("missing"),
            )
        })
        .collect();
    assert_eq!(outcomes, expected, "{replies:?}");
    if switch {
        assert_eq!(models, ["second", "test"]);
    }
}

#[test]
fn mcp_bridge_without_an_adapter_has_no_tools() {
    let project = Project(tempfile::tempdir().unwrap());
    let mut child = project
        .command(env!("CARGO_BIN_EXE_polytoken-attach-acp"))
        .args(["--mcp-bridge", "--remaining"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    writeln!(input, "{}",json!({"jsonrpc":"2.0","method":"initialize","id":1,"params":{
        "protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}})).unwrap();
    let reply: Value = serde_json::from_str(&output.next().unwrap().unwrap()).unwrap();
    assert!(reply["result"]["capabilities"]["tools"].is_object());
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","method":"notifications/initialized"})
    )
    .unwrap();
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","method":"tools/list","id":2})
    )
    .unwrap();
    let reply: Value = serde_json::from_str(&output.next().unwrap().unwrap()).unwrap();
    assert_eq!(reply["result"]["tools"], json!([]));
    drop(input);
    assert!(child.wait().unwrap().success());
}

#[test]
#[ignore = "requires petal and python3 on PATH"]
fn project_memory_through_petal() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    let harness = root.join("agent.py");
    fs::write(
        &harness,
        r#"
import json, sys, uuid
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req: continue
    result = {}
    if req['method'] == 'initialize':
        result = {'protocolVersion':1,'agentCapabilities':{}}
    if req['method'] == 'session/new':
        with open(req['params']['cwd']+'/servers.json','w') as f:
            json.dump(req['params'].get('mcpServers',[]),f)
        result = {'sessionId':str(uuid.uuid4())}
    if req['method'] == 'session/prompt':
        result = {'stopReason':'end_turn'}
    print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':result}),flush=True)
"#,
    )
    .unwrap();
    let config = root.join("petal.toml");
    fs::write(&config,format!("[[accounts]]\nname='fixture'\n[[accounts.models]]\nid='fixture/test'\ncommand=['python3',{harness:?}]\n")).unwrap();
    let run = |memory: bool, cwd: &Path| {
        let mut cmd = project.command(env!("CARGO_BIN_EXE_petal-acp"));
        if memory {
            cmd.arg("--project-memory");
        }
        cmd.args(["fixture/test", "--account", "fixture", "--config"])
            .arg(&config);
        let mut editor = Editor::launch(cmd);
        let new = editor.request("session/new", json!({"cwd":cwd,"mcpServers":[]}));
        let servers: Vec<Value> =
            serde_json::from_slice(&fs::read(cwd.join("servers.json")).unwrap()).unwrap();
        let prompt = if memory {
            "/project-search orchard"
        } else if cwd == root {
            "orchard violet"
        } else {
            "orchard indigo"
        };
        editor.request(
            "session/prompt",
            json!({"sessionId":new["sessionId"],"prompt":[{"type":"text","text":prompt}]}),
        );
        if memory {
            assert!(
                json!(editor.updates).to_string().contains(if cwd == root {
                    "violet"
                } else {
                    "indigo"
                }),
                "{:?}",
                editor.updates
            );
        }
        editor.process.stdin.take();
        assert!(editor.process.wait().unwrap().success());
        servers.into_iter().find(|s| s["name"] == "petal_history")
    };
    assert!(run(false, root).is_none());
    let other = root.join("other");
    fs::create_dir(&other).unwrap();
    assert!(run(false, &other).is_none());
    for cwd in [root, other.as_path()] {
        let spec = run(true, cwd).unwrap();
        let mut child = project
            .command(spec["command"].as_str().unwrap())
            .args(
                spec["args"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap()),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut rpc = |method: &str, params: Value| {
            writeln!(
                input,
                "{}",
                json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})
            )
            .unwrap();
            let reply: Value = serde_json::from_str(&output.next().unwrap().unwrap()).unwrap();
            assert!(reply["error"].is_null(), "{reply}");
            if method == "initialize" {
                writeln!(
                    input,
                    "{}",
                    json!({"jsonrpc":"2.0","method":"notifications/initialized"})
                )
                .unwrap();
            }
            reply["result"].clone()
        };
        rpc(
            "initialize",
            json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}),
        );
        assert_eq!(
            rpc("tools/list", json!({}))["tools"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let hits = rpc(
            "tools/call",
            json!({"name":"project_search","arguments":{"query":"orchard"}}),
        );
        let opened = rpc(
            "tools/call",
            json!({"name":"project_open","arguments":{"reference":1}}),
        );
        assert_eq!(hits.to_string().contains("violet"), cwd == root, "{hits}");
        assert_eq!(
            opened.to_string().contains("orchard indigo"),
            cwd != root,
            "{opened}"
        );
        assert_eq!(
            opened.to_string().contains("orchard violet"),
            cwd == root,
            "{opened}"
        );
        drop(input);
        assert!(child.wait().unwrap().success());
    }
}

#[test]
#[ignore = "requires polytoken and petal on PATH"]
fn petal_bypass_is_scoped_to_new_sessions() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    mock_model(root, vec![]);
    let generated = project
        .command(env!("CARGO_BIN_EXE_polytoken-attach-acp"))
        .arg("--print-petal-config")
        .output()
        .unwrap();
    assert!(generated.status.success());
    let config = root.join("petal.toml");
    fs::write(&config, generated.stdout).unwrap();
    let launch = |bypass: bool| {
        let mut command = project.command("petal");
        command
            .args([
                "acp",
                "polytoken/second",
                "--account",
                "polytoken",
                "--config",
            ])
            .arg(&config);
        if bypass {
            command.env("POLYTOKEN_ACP_NEW_SESSION_BYPASS", "1");
        }
        Editor::launch(command)
    };
    let mut regular = launch(false);
    let regular_new = regular.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let regular_id = regular_new["sessionId"].as_str().unwrap();
    let mut marked = launch(true);
    let marked_new = marked.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let marked_id = marked_new["sessionId"].as_str().unwrap();
    let mode = |editor: &mut Editor, id: &str| {
        editor.request(
            "session/prompt",
            json!({"sessionId":id,"prompt":[{"type":"text","text":"/permissions"}]}),
        );
        editor
            .updates
            .iter()
            .filter_map(|u| u["content"]["text"].as_str())
            .collect::<String>()
    };
    let regular_mode = mode(&mut regular, regular_id);
    let marked_mode = mode(&mut marked, marked_id);
    marked.request(
        "session/load",
        json!({"sessionId":regular_id,"cwd":root,"mcpServers":[]}),
    );
    let loaded_mode = mode(&mut marked, regular_id);
    drop(marked);
    drop(regular);
    let [_, _, regular_native] = serde_json::from_str::<[String; 3]>(regular_id).unwrap();
    let [_, _, marked_native] = serde_json::from_str::<[String; 3]>(marked_id).unwrap();
    project.stop(&regular_native);
    project.stop(&marked_native);
    assert!(regular_mode.contains("standard"), "{regular_mode}");
    assert!(marked_mode.contains("bypass"), "{marked_mode}");
    assert!(loaded_mode.contains("standard"), "{loaded_mode}");
}

#[test]
#[ignore = "requires polytoken and petal on PATH"]
fn petal_model_route_selects_nondefault_model() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    mock_model(root, vec![]);
    let generated = project
        .command(env!("CARGO_BIN_EXE_polytoken-attach-acp"))
        .arg("--print-petal-config")
        .output()
        .unwrap();
    assert!(generated.status.success());
    let config = root.join("petal.toml");
    fs::write(&config, generated.stdout).unwrap();
    let mut command = project.command("petal");
    command
        .args([
            "acp",
            "polytoken/second",
            "--account",
            "polytoken",
            "--config",
        ])
        .arg(config);
    let mut editor = Editor::launch(command);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":"/model"}]}),
    );
    let report = editor
        .updates
        .iter()
        .filter_map(|u| u["content"]["text"].as_str())
        .collect::<String>();
    drop(editor);
    let [_, _, native] = serde_json::from_str::<[String; 3]>(id).unwrap();
    project.stop(&native);
    assert!(report.contains("current: second"), "{report}");
}

#[test]
#[ignore = "requires polytoken 0.10.3 and python3 on PATH; TEST_PETAL=1 uses real Petal"]
fn mcp_bridge() {
    exercise_bridge(
        std::env::var_os("TEST_PETAL").is_some(),
        false,
        Restart::None,
    );
}

#[derive(Clone, Copy, PartialEq)]
enum Restart {
    None,
    Live,
    LostRecord,
    Disabled,
}

#[test]
#[ignore = "requires polytoken and python3 on PATH"]
fn reconnect_live_mcp_bridge() {
    exercise_bridge(
        std::env::var_os("TEST_PETAL").is_some(),
        false,
        Restart::Live,
    );
}

#[test]
#[ignore = "requires polytoken and python3 on PATH"]
fn reconnect_missing_bridge_record() {
    exercise_bridge(
        std::env::var_os("TEST_PETAL").is_some(),
        false,
        Restart::LostRecord,
    );
}

#[test]
#[ignore = "requires polytoken and python3 on PATH"]
fn reconnect_disabled_bridge() {
    exercise_bridge(false, false, Restart::Disabled);
}

#[test]
#[ignore = "requires polytoken, petal and python3 on PATH"]
fn petal_journal_without_mcp_reads() {
    exercise_bridge(true, true, Restart::None);
}

fn exercise_bridge(petal: bool, journal: bool, mode: Restart) {
    let restart = mode != Restart::None;
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    let mut calls = vec![
        ("mcp__petal__models", json!({})),
        ("mcp__acp__fixture_probe", json!({"value":"round trip"})),
    ];
    if petal {
        calls.push((
            "mcp__petal__delegate",
            json!({"model":"fixture/child","task":"Return the fixture reply"}),
        ));
    }
    if petal && !journal {
        calls.push((
            "mcp__petal__wait",
            json!({"child_id":r#"["polytoken","fixture/child","fixture-child"]"#,"timeout":5}),
        ));
        // Petal can publish the assistant message before the terminal result.
        calls.push(("mcp__petal__wait", json!({"child_id":r#"["polytoken","fixture/child","fixture-child"]"#,"after":2,"timeout":5})));
    }
    mock_model(root, calls);
    let exe = env!("CARGO_BIN_EXE_polytoken-attach-acp");
    let path = root.join(".config/polytoken/config.yaml");
    let bridge = include_str!("../mcp-bridge.example.yaml").replace(
        "/absolute/path/to/polytoken-attach-acp",
        &format!("{exe:?}"),
    );
    let config = format!("{}\n{bridge}", fs::read_to_string(&path).unwrap());
    fs::write(&path, &config).unwrap();
    let python = project
        .command("python3")
        .args(["-c", "import sys; print(sys.executable)"])
        .output()
        .unwrap();
    let python = std::str::from_utf8(&python.stdout).unwrap().trim();
    let server = |name: &str, tool: &str| {
        json!({
        "name":name, "command":python, "env":[{"name":"FIXTURE_VALUE","value":"isolated"}],
        "args":["-u","-c",r#"
import json, os, sys
name = sys.argv[1]
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req: continue
    method = req['method']
    result = {}
    if method == 'initialize':
        result = {'protocolVersion':req['params']['protocolVersion'],'capabilities':{'tools':{}},'serverInfo':{'name':'fixture','version':'1'}}
    if method == 'tools/list':
        result = {'tools':[{'name':name,'description':'Fixture','inputSchema':{'type':'object','properties':{'value':{'type':'string'}}}}]}
    if method == 'tools/call':
        assert req['params']['name'] == name
        assert 'POLYTOKEN_ACP_SOCKET' not in os.environ
        result = {'content':[{'type':'text','text':os.environ['FIXTURE_VALUE']+' '+name+' '+req['params']['arguments'].get('value','')}]}
    print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':result}))
"#,tool]})
    };
    let mut servers = vec![server("fixture", "probe")];
    let file = root.join("petal.toml");
    if petal {
        let child = root.join("child.py");
        fs::write(&child, r#"
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req: continue
    method = req['method']
    if method == 'initialize':
        result = {'protocolVersion':1,'agentCapabilities':{}}
    elif method == 'session/new':
        result = {'sessionId':'fixture-child'}
    elif method == 'session/prompt':
        import time
        update = {'sessionUpdate':'tool_call','toolCallId':'tool-1','title':'Check journal','status':'completed'}
        print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':'fixture-child','update':update}}),flush=True)
        time.sleep(0.6)
        update = {'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'Petal child fixture reply'}}
        print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':'fixture-child','update':update}}))
        result = {'stopReason':'end_turn'}
    else:
        result = {}
    print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':result}),flush=True)
"#).unwrap();
        fs::write(
            &file,
            format!(
                r#"[[accounts]]
name = "polytoken"
[[accounts.models]]
id = "polytoken/default"
command = [{exe:?}]
[[accounts.models]]
id = "fixture/child"
command = [{python:?}, {child:?}]
"#
            ),
        )
        .unwrap();
    } else {
        servers.push(server("petal", "models"));
    }
    let open = || {
        if petal {
            let mut command = project.command("petal");
            command
                .args([
                    "acp",
                    "polytoken/default",
                    "--account",
                    "polytoken",
                    "--config",
                ])
                .arg(&file);
            Editor::launch(command)
        } else {
            Editor::open(&project)
        }
    };
    let mut editor = open();
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":servers}));
    let id = new["sessionId"].as_str().unwrap();
    if petal && !journal {
        editor.request(
            "session/set_config_option",
            json!({"sessionId":id,"configId":"petal_monitoring","value":"mcp"}),
        );
    }
    let prompt = |text: &str| json!({"sessionId":id,"prompt":[{"type":"text","text":text}]});
    let connected = |editor: &mut Editor| {
        let mut report = String::new();
        for _ in 0..40 {
            editor.request("session/prompt", prompt("/mcp"));
            report = editor
                .updates
                .iter()
                .filter_map(|u| u["content"]["text"].as_str())
                .collect::<String>();
            if report.contains("petal: connected") && report.contains("acp: connected") {
                return true;
            }
            thread::sleep(Duration::from_millis(200));
        }
        eprintln!("MCP not ready: {report}");
        false
    };
    let mut ready = connected(&mut editor);
    if restart && ready {
        let route = serde_json::from_str::<[String; 3]>(id).ok();
        let native_id = route.as_ref().map_or(id, |r| &r[2]);
        let pid = project.pid(native_id).unwrap();
        if mode == Restart::Disabled {
            editor.request("session/prompt", prompt("/mcp acp disable"));
        }
        drop(editor);
        if mode == Restart::LostRecord {
            let dir = root.join(format!("pt-acp-{}", unsafe { libc::geteuid() }));
            let mut removed = false;
            for f in fs::read_dir(dir).unwrap() {
                let path = f.unwrap().path();
                if path.extension().is_some_and(|e| e == "bridge") {
                    fs::remove_file(path).unwrap();
                    removed = true;
                }
            }
            assert!(removed);
        }
        if matches!(mode, Restart::LostRecord | Restart::Disabled) {
            // Trigger a failed stdio handshake without waiting for the two-minute
            // keepalive. Unlike /disable, this doesn't record a manual choice.
            let rows = project
                .command("polytoken")
                .args(["sessions", "--format", "json"])
                .output()
                .unwrap();
            let rows: Vec<Value> = serde_json::from_slice(&rows.stdout).unwrap();
            let row = rows.iter().find(|r| r["session_id"] == native_id).unwrap();
            let secret: Value = serde_json::from_slice(
                &fs::read(row["credential_file_path"].as_str().unwrap()).unwrap(),
            )
            .unwrap();
            let base = format!("http://127.0.0.1:{}", row["port"]);
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let client = reqwest::Client::builder().no_proxy().build().unwrap();
                    for name in ["petal", "acp"] {
                        if name == "acp" && mode == Restart::Disabled {
                            continue;
                        }
                        for op in ["disconnect", "reconnect"] {
                            client
                                .post(format!("{base}/mcp/{name}/{op}"))
                                .bearer_auth(secret["token"].as_str().unwrap())
                                .send()
                                .await
                                .unwrap()
                                .error_for_status()
                                .unwrap();
                        }
                    }
                    for _ in 0..50 {
                        let state: Value = client
                            .get(format!("{base}/state"))
                            .bearer_auth(secret["token"].as_str().unwrap())
                            .send()
                            .await
                            .unwrap()
                            .json()
                            .await
                            .unwrap();
                        if state["mcp_servers"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .all(|entry| entry["status"] == "disabled")
                        {
                            return;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    panic!("Fixture did not reach disabled state")
                });
        }
        for server in &mut servers {
            server["env"][0]["value"] = json!("fresh");
        }
        editor = open();
        editor.request(
            "session/load",
            json!({"cwd":root,"sessionId":id,"mcpServers":servers}),
        );
        assert_eq!(project.pid(native_id), Some(pid));
        if mode == Restart::LostRecord {
            editor.request("session/prompt", prompt("/mcp petal enable"));
        }
        if matches!(mode, Restart::LostRecord | Restart::Disabled) {
            editor.request("session/prompt", prompt("/mcp"));
            assert!(editor.updates.iter().any(|u| {
                u["content"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("acp: disabled"))
            }));
            editor.request("session/prompt", prompt("/mcp acp enable"));
        }
        ready = connected(&mut editor);
    }
    if ready {
        editor.request("session/prompt", prompt("exercise MCP"));
    }
    if journal && ready {
        let until = std::time::Instant::now() + Duration::from_secs(4);
        while !editor.updates.iter().any(|u| u["state"]["state"] == "idle") {
            let Ok(msg) = editor
                .messages
                .recv_timeout(until.saturating_duration_since(std::time::Instant::now()))
            else {
                break;
            };
            editor.record_update(&msg);
        }
    }
    let output = serde_json::to_string(&editor.updates).unwrap();
    let activity = std::mem::take(&mut editor.updates);
    if petal && ready {
        editor.request("session/prompt", prompt("/subagents"));
    }
    let index = std::mem::take(&mut editor.updates);
    let titles = std::mem::take(&mut editor.titles);
    drop(editor);
    let sessions = project
        .command("polytoken")
        .args(["sessions", "--format", "json"])
        .output()
        .unwrap();
    for session in serde_json::from_slice::<Vec<Value>>(&sessions.stdout).unwrap() {
        if session["project_path"] == json!(root) {
            project.stop(session["session_id"].as_str().unwrap());
        }
    }
    assert!(ready, "{output}");
    if petal {
        let child_id = activity
            .iter()
            .find(|u| u["sessionUpdate"] == "subagent_update" && u["state"]["state"] == "idle")
            .and_then(|u| u["sessionId"].as_str())
            .unwrap_or_else(|| panic!("Petal child did not complete: {output}"));
        assert!(titles[child_id].starts_with("Petal · fixture/child · polytoken"));
        if journal {
            assert!(
                activity
                    .iter()
                    .any(|u| u["sessionUpdate"] == "tool_call" && u["title"] == "Check journal")
            );
            assert!(!output.contains("mcp__petal__wait"));
            assert_eq!(
                activity
                    .iter()
                    .filter(|u| u["content"]["text"] == "fixture answer")
                    .count(),
                2,
                "parent should still receive its completion wake"
            );
        }
        assert!(activity.iter().any(
            |u| u["sessionUpdate"] == "session_message" && u["recipientSessionId"] == child_id
        ));
        assert_eq!(
            activity
                .iter()
                .filter(|u| u["content"]["text"]
                    .as_str()
                    .is_some_and(|s| s.trim() == "Petal child fixture reply"))
                .count(),
            1
        );
        assert!(
            index
                .iter()
                .any(|u| u["content"].as_array().is_some_and(|items| items
                    .iter()
                    .any(|c| c["type"] == "session" && c["sessionId"] == child_id)))
        );
    }
    assert!(
        output.contains(if restart {
            "fresh probe round trip"
        } else {
            "isolated probe round trip"
        }),
        "{output}"
    );
    assert!(
        output.contains(if petal {
            "polytoken/default"
        } else if restart {
            "fresh models"
        } else {
            "isolated models"
        }),
        "{output}"
    );
    assert_eq!(fs::read_to_string(path).unwrap(), config);
    assert!(!root.join(".polytoken").exists());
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
fn small_searches_link_the_same_files_live_and_on_replay() {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    fs::write(root.join("sample.txt"), "first\nneedle\n").unwrap();
    mock_model(
        root,
        vec![
            ("glob", json!({"path":".","pattern":"sample.txt"})),
            (
                "grep",
                json!({"path":".","include":"*.txt","pattern":"needle"}),
            ),
        ],
    );
    let mut editor = Editor::open(&project);
    let new = editor.request("session/new", json!({"cwd":root,"mcpServers":[]}));
    let id = new["sessionId"].as_str().unwrap();
    editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":"Find the needle in sample.txt"}]}),
    );
    let live = std::mem::take(&mut editor.updates);
    editor.request(
        "session/load",
        json!({"sessionId":id,"cwd":root,"mcpServers":[]}),
    );
    let replay = std::mem::take(&mut editor.updates);
    drop(editor);
    project.stop(id);
    let locations = |updates: &[Value]| {
        updates
            .iter()
            .filter_map(|u| u["locations"].as_array())
            .flatten()
            .cloned()
            .collect::<Vec<_>>()
    };
    assert_eq!(
        locations(&live),
        vec![
            json!({"path":root.join("sample.txt")}),
            json!({"path":root.join("sample.txt"),"line":2})
        ],
        "{live:?}"
    );
    assert_eq!(locations(&replay), locations(&live));
    assert!(
        replay
            .iter()
            .any(|u| u["content"].to_string().contains("sample.txt:2:1:needle"))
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
        ("/model-refs mock", "@model:mocktest"),
        ("/model second", "second"),
        ("/model", "current: second"),
        ("/facet plan", "plan"),
        ("/facet execute", "execute"),
        ("/permissions", "Permission monitor"),
        ("/permission standard", "Permission monitor: standard"),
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

fn delegation_project() -> (Project, mpsc::Receiver<tiny_http::Request>) {
    let project = Project(tempfile::tempdir().unwrap());
    let root = project.0.path();
    let held = mock_model(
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
    (project, held)
}

fn start_delegation(project: &Project, prompt: &str) -> (Editor, String) {
    let mut editor = Editor::launch_with_meta(
        project.command(env!("CARGO_BIN_EXE_polytoken-attach-acp")),
        json!({"albedo.backgroundTurn":true}),
    );
    let new = editor.request(
        "session/new",
        json!({"cwd":project.0.path(),"mcpServers":[]}),
    );
    let id = new["sessionId"].as_str().unwrap();
    editor.request(
        "session/set_config_option",
        json!({"sessionId":id,"configId":"model","value":"second"}),
    );
    let result = editor.request(
        "session/prompt",
        json!({"sessionId":id,"prompt":[{"type":"text","text":prompt}]}),
    );
    assert_eq!(result["stopReason"], "end_turn");
    (editor, id.to_owned())
}

#[test]
#[ignore = "requires polytoken on PATH"]
fn delegation_cancel_background_turn() {
    let (project, held) = delegation_project();
    let (mut editor, id) = start_delegation(&project, "Delegate review, hold background");
    let slow = held.recv_timeout(Duration::from_secs(10)).unwrap();
    let mut started = None;
    let mut cancelled = None;
    let mut reply = None;
    while let Ok(msg) = editor.messages.recv_timeout(Duration::from_secs(10)) {
        if msg["method"] == "_albedo/background_turn" {
            let turn = &msg["params"]["turnId"];
            match msg["params"]["state"].as_str() {
                Some("running") => {
                    started = Some(turn.clone());
                    let input = editor.process.stdin.as_mut().unwrap();
                    writeln!(
                        input,
                        "{}",
                        json!({"jsonrpc":"2.0","method":"session/prompt","id":2,
                        "params":{"sessionId":id,"prompt":[{"type":"text","text":"Next request"}]}})
                    )
                    .unwrap();
                    writeln!(
                        input,
                        "{}",
                        json!({"jsonrpc":"2.0","method":"_albedo/cancel_background_turn",
                        "params":{"sessionId":id,"turnId":turn}})
                    )
                    .unwrap();
                }
                Some("cancelled") => cancelled = Some(turn.clone()),
                _ => {}
            }
        } else if msg["id"] == 2 {
            reply = Some(msg["result"]["stopReason"].clone());
            break;
        }
    }
    drop(slow);
    drop(editor);
    project.stop(&id);
    assert!(started.is_some());
    assert_eq!(cancelled, started);
    assert_eq!(reply, Some(json!("end_turn")));
}

#[test]
#[ignore = "requires polytoken on PATH"]
fn delegation_background_turn() {
    let (project, _) = delegation_project();
    let (editor, id) = start_delegation(&project, "Delegate review, split answer");
    let foreground = editor
        .updates
        .iter()
        .filter(|u| u["sessionUpdate"] == "agent_message_chunk")
        .filter_map(|u| u["content"]["text"].as_str())
        .filter(|text| matches!(*text, "fixture " | "answer"))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut events = Vec::new();
    loop {
        let msg = editor
            .messages
            .recv_timeout(Duration::from_secs(10))
            .unwrap();
        if msg["method"] == "_albedo/background_turn" {
            assert!(msg.get("id").is_none());
            events.push(msg["params"].clone());
            if msg["params"]["state"] == "completed" {
                break;
            }
        } else if !events.is_empty() && msg["params"]["sessionId"] == id {
            assert_ne!(
                msg["params"]["update"]["sessionUpdate"],
                "agent_message_chunk"
            );
        }
    }
    drop(editor);
    project.stop(&id);
    assert_eq!(foreground, ["fixture ", "answer"]);
    let turn = events[0]["turnId"].as_str().unwrap();
    assert!(!turn.is_empty());
    assert_eq!(
        json!(events),
        json!([
            {"sessionId":id,"turnId":turn,"state":"running"},
            {"sessionId":id,"turnId":turn,"state":"text","text":"fixture "},
            {"sessionId":id,"turnId":turn,"state":"text","text":"answer"},
            {"sessionId":id,"turnId":turn,"state":"completed"}
        ])
    );
}

#[test]
#[ignore = "requires polytoken 0.10.3 on PATH"]
fn delegation_links_and_progress() {
    let (project, _) = delegation_project();
    let root = project.0.path();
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
        editor.record_update(&msg);
    }
    assert!(editor.titles[&child].starts_with("edge-case-review · critic"));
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
    assert_eq!(editor.titles[&child], "edge-case-review · critic");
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
