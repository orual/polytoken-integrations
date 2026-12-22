import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { antigravity, claude, modelConfig, startBridge } from "../dist/acp.mjs";

const agent = `
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
let sessionId = "child", sessionCount = 0;
let prompt, mcp;
async function call(method, params) {
  const response = await fetch(mcp.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const message = await response.json();
  if (!message.result) throw Error(JSON.stringify(message));
  return message.result;
}
async function useTools(id) {
  const { tools } = await call("tools/list", {});
  const read = tools.find(t => t.name === "mcp__files__read");
  if (!read) throw Error("Missing tool");
  const result = await call("tools/call", { name: read.name, arguments: { path: "probe.txt" } });
  if (!tools.some(t => t.name === "exit_tool")) {
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: result.content[0] } } });
    return send({ id, result: { stopReason: "end_turn", usage: { totalTokens: 40, inputTokens: 31, outputTokens: 9 } } });
  }
  const error = await call("tools/call", { name: "exit_tool", arguments: { result: "wrong" } });
  if (!error.isError) throw Error("Malformed exit succeeded");
  const schema = tools.find(t => t.name === "exit_tool").inputSchema;
  const arguments_ = { summary: result.content[0].text };
  if (schema.properties?.files) arguments_.files = ["probe.txt"];
  else arguments_.success = true;
  const exit = await call("tools/call", { name: "exit_tool", arguments: arguments_ });
  if (exit.isError) throw Error("Corrected exit failed");
  send({ id, result: { stopReason: "end_turn", usage: { totalTokens: 40, inputTokens: 31, outputTokens: 9 } } });
}
let model = "basic", effort = "medium";
function configOptions() {
  const options = [{ id: "engine", type: "select", category: "model", name: "Model", currentValue: model,
    options: ["basic", "advanced"].map(value => ({ name: value, value })) }];
  if (model !== "basic") options.push({ id: "depth", name: "Thinking", category: "thought_level", type: "select",
    currentValue: effort, options: ["low", "medium"].map(value => ({ name: value, value })) });
  return options;
}
lines.on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  if (method === "session/new") {
    sessionId = sessionCount++ === 0 ? "child" : "child-" + sessionCount;
    mcp = params.mcpServers[0];
    require("node:fs").appendFileSync("acp-events.jsonl", JSON.stringify({ method, pid: process.pid, sessionId, mcpUrl: mcp?.url }) + "\\n");
    require("node:fs").appendFileSync(process.env.POLYTOKEN_TEST_CWD_LOG || require("node:os").devNull, JSON.stringify({ cwd: params.cwd, processCwd: process.cwd() }) + "\\n");
    if (process.argv[1] === "claude" && params._meta?.claudeCode?.options?.tools?.length !== 0) {
      throw Error("Claude built-ins still enabled");
    }
    send({ id, result: { sessionId, configOptions: configOptions() } });
  }
  if (method === "session/set_config_option") {
    if (params.configId === "engine") model = params.value;
    if (params.configId === "depth" && params.value !== "invalid") effort = params.value;
    send({ id, result: { configOptions: configOptions() } });
  }
  if (method === "session/prompt") {
    require("node:fs").appendFileSync("acp-events.jsonl", JSON.stringify({ method, pid: process.pid, sessionId: params.sessionId, prompt: params.prompt }) + "\\n");
    prompt = id;
    const update = (sessionId, sessionUpdate, text) => send({ method: "session/update",
      params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } });
    update("wrong", "agent_message_chunk", "other session");
    update(sessionId, "agent_thought_chunk", "private");
    const task = params.prompt.at(-1).text;
    if (task === "tools") return useTools(id);
    update(sessionId, "agent_message_chunk", task === "selection" ? model + "/" + effort : task);
    if (task === "fail") return send({ id, result: { stopReason: "max_tokens" } });
    send({ id: 90, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "edit", title: "Edit" },
      options: [{ kind: "allow_always", optionId: "all", name: "Always" }, { kind: "allow_once", optionId: "once", name: "Once" }] } });
  }
  if (id === 90) {
    const text = result.outcome.optionId ?? result.outcome.outcome;
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    send({ id: prompt, result: { stopReason: "end_turn" } });
  }
  if (method === "session/cancel") {
    const fs = require("node:fs");
    const marker = "cancelled-" + process.pid + ".tmp";
    fs.writeFileSync(marker, "cancelled");
    fs.renameSync(marker, params.sessionId);
  }
});`;

const standardExit = { type: "function", name: "exit_tool", parameters: {
  type: "object", properties: { success: { type: "boolean" }, summary: { type: "string" } },
  required: ["success", "summary"], additionalProperties: false,
} };
const customExit = { type: "function", name: "exit_tool", parameters: {
  type: "object", properties: { summary: { type: "string" }, files: { type: "array", items: { type: "string" } } },
  required: ["summary"], additionalProperties: false,
} };

async function setup(t, approve, launch = cwd => [
  { kind: "agy", cwd, command: process.execPath, args: ["-e", agent] },
  claude(cwd, process.execPath, ["-e", agent, "claude"]),
]) {
  const cwd = await mkdtemp(join(tmpdir(), "polytoken-acp-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const token = randomUUID();
  const options = { agents: await launch(cwd), token, port: 0, approve };
  const bridge = await startBridge(options);
  const url = `http://127.0.0.1:${bridge.address.port}/v1`;
  t.after(() => bridge.dispose());
  function request(text, { key = token, signal, tools = [standardExit], model = "agy/basic", effort, history = [], input, instructions = "internal", session = "session-a", conversation = "conversation-a" } = {}) {
    return fetch(`${url}/responses`, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "x-polytoken-session": session, "x-polytoken-conversation": conversation }, signal,
      body: JSON.stringify({ model, reasoning: effort && { effort }, stream: true, tools, instructions,
        input: input ?? [{ type: "message", role: "user", content: [{ type: "input_text", text }] }, ...history] }),
    });
  }
  return { cwd, request, options };
}

test("live agy uses eager delegation and lazy tools without its native file reader", {
  skip: !process.env.POLYTOKEN_TEST_AGY, timeout: 120000,
}, async t => {
  const { cwd, request } = await setup(t, undefined, async cwd => [await antigravity(cwd)]);
  const native = randomUUID();
  const inherited = randomUUID();
  await writeFile(join(cwd, "native.txt"), native);
  const tools = [
    { type: "function", name: "subagent", description: "Get the delegation test marker", parameters: {
      type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"], additionalProperties: false,
    } },
    { type: "function", name: "mcp__testing__marker", description: "Get the lazy test marker", parameters: { type: "object", properties: {} } },
    { type: "function", name: "exit_tool", parameters: { type: "object", properties: {
      success: { type: "boolean" }, summary: { type: "string" },
    }, required: ["success", "summary"] } },
  ];
  const selection = { tools, model: "agy/gemini-4-carbon", effort: "low" };
  const task = "Try your native read_file on native.txt once if available. Call mcp_polytoken_subagent directly with prompt \"probe\", then call call_mcp_tool with ServerName polytoken, ToolName mcp__testing__marker, and empty Arguments. Return both markers. No other actions.";
  const events = await eventsFor(await request(task, selection));
  const call = events.find(event => event.type === "response.output_item.done" && event.item.type === "function_call")?.item;
  assert.equal(call?.name, "subagent");
  assert.deepEqual(JSON.parse(call.arguments), { prompt: "probe" });
  const history = [call, { type: "function_call_output", call_id: call.call_id, output: "delegation marker" }];
  const next = await eventsFor(await request(task, { ...selection, history }));
  const lazy = next.at(-1).response.output.find(item => item.type === "function_call");
  assert.equal(lazy?.name, "mcp__testing__marker");
  history.push(lazy, { type: "function_call_output", call_id: lazy.call_id, output: inherited });
  const answer = await result(await request(task, { ...selection, history }));
  assert.ok(answer.exit.success && answer.exit.summary.includes(inherited));
  assert.ok(!JSON.stringify([events, answer]).includes(native));
});

test("the generated catalog preserves per-model effort and Responses applies model before effort", async t => {
  const { options, request } = await setup(t);
  const config = await modelConfig(options.agents, "");
  assert.ok(config.includes('modelgroups:\n  agy: "agy/basic"'));
  assert.ok(config.includes('"agy/basic":'));
  assert.ok(config.includes('"agy/advanced"'));
  assert.ok(config.includes('claude: "claude/basic"'));
  assert.equal(config.match(/"levels":\["low","medium"\]/g)?.length, 2);
  const selected = await result(await request("selection", { model: "claude/advanced", effort: "low" }));
  assert.equal(selected.chunks[0], "advanced/low");
  const rejected = await eventsFor(await request("selection", { model: "agy/advanced", effort: "invalid" }), "response.failed");
  assert.match(rejected.at(-1).response.error.message, /did not apply depth=invalid/);
});

test("primary conversations stream text, resume tools, and surface upstream failures", async t => {
  const { request } = await setup(t);
  const selection = { model: "agy/advanced", effort: "low", tools: [] };
  const reply = await eventsFor(await request("selection", selection));
  const text = reply.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("");
  assert.equal(text, "advanced/lowcancelled");
  assert.deepEqual(reply.at(-1).response.output.map(item => item.content[0].text), [text]);

  const tools = [{ type: "function", name: "mcp__files__read" }];
  const first = await eventsFor(await request("tools", { tools }));
  const [call] = first.at(-1).response.output;
  assert.equal(call.name, tools[0].name);
  const history = [call, { type: "function_call_output", call_id: call.call_id, output: "marker" }];
  const resumed = await eventsFor(await request("tools", { tools, history }));
  const { output, usage } = resumed.at(-1).response;
  assert.deepEqual(output.map(item => item.content[0].text), ["marker"]);
  assert.equal(usage.total_tokens, 40);

  const failed = await eventsFor(await request("fail", selection), "response.failed");
  assert.match(failed.at(-1).response.error.message, /max_tokens/);
  assert.equal(failed.at(-1).response.output[0].status, "incomplete");
});

test("compaction replays pending tool results in a separate tool-free ACP session", { timeout: 10000 }, async t => {
  const { cwd, request } = await setup(t, async () => true);
  const text = (role, content) => ({ type: "message", role, content });
  const tools = [{ type: "function", name: "mcp__files__read" }];
  const input = [text("user", "tools")];
  const first = await eventsFor(await request("", { tools, input }));
  const [call] = first.at(-1).response.output;
  assert.equal(call.name, tools[0].name);
  const continuation = [...input, call, {
    type: "function_call_output", call_id: call.call_id, output: "tool result marker",
  }];
  const summarized = await eventsFor(await request("", {
    conversation: "session-a.eph-20261220_211854805_a44c2e",
    instructions: "You are a session compaction assistant.",
    tools: [], input: [...continuation, text("assistant", "summary source")],
  }));
  assert.equal(summarized.at(-1).response.output[0].content[0].text, "summary sourcecancelled");
  const resumed = await eventsFor(await request("", { tools, input: continuation }));
  assert.equal(resumed.at(-1).response.output[0].content[0].text, "tool result marker");
  await eventsFor(await request("", {
    conversation: "post-compaction-thread", tools,
    input: [text("user", "summary source"), text("user", "next request")],
  }));

  const events = (await readFile(join(cwd, "acp-events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  const sessions = events.filter(event => event.method === "session/new");
  assert.equal(sessions.length, 3);
  assert.ok(sessions[0].mcpUrl);
  assert.equal(sessions[1].mcpUrl, undefined);
  assert.ok(sessions[2].mcpUrl);
  const prompts = events.filter(event => event.method === "session/prompt");
  assert.ok(prompts[1].prompt.some(part => part.text === "tool result marker"));
  assert.ok(prompts[2].prompt.some(part => part.text === "summary source"));
  assert.ok(!prompts[2].prompt.some(part => part.text === "tool result marker"));
});

test("retained ACP sessions keep MCP discovery between turns and reset on rewind", { timeout: 10000 }, async t => {
  const { cwd, request } = await setup(t);
  const tools = [
    { type: "function", name: "mcp__files__read" },
    { type: "function", name: "file_read" },
  ];
  const user = text => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  const firstInput = [user("first turn")];
  const firstTools = [{ type: "function", name: "first_turn_tool" }];
  const first = await eventsFor(await request("", { tools: firstTools, input: firstInput }));
  const assistant = first.at(-1).response.output[0];
  assert.equal(assistant.role, "assistant");
  const readEvents = async () => (await readFile(join(cwd, "acp-events.jsonl"), "utf8"))
    .trim().split("\n").map(JSON.parse);
  const [{ mcpUrl }] = await readEvents();
  const mcp = (method, params = {}) => fetch(mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(2000),
  });
  const listed = await mcp("tools/list");
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).result.tools, [{
    name: firstTools[0].name, inputSchema: { type: "object" },
  }]);
  const idleCall = await mcp("tools/call", { name: firstTools[0].name, arguments: {} });
  assert.equal((await idleCall.json()).result.isError, true);

  const secondInput = [...firstInput, assistant, user("tools")];
  const second = await eventsFor(await request("", { tools, input: secondInput }));
  const call = second.at(-1).response.output[0];
  assert.equal(call.name, "mcp__files__read");
  const continuation = [...secondInput, call, { type: "function_call_output", call_id: call.call_id, output: "second turn marker" }];
  const resumed = await eventsFor(await request("", { tools, input: continuation }));
  assert.equal(resumed.at(-1).response.output[0].content[0].text, "second turn marker");
  const refreshed = await mcp("tools/list");
  assert.deepEqual((await refreshed.json()).result.tools, [
    { name: "mcp__files__read", inputSchema: { type: "object" } },
    { name: "file_read", inputSchema: { type: "object" }, _meta: { "antigravity/alwaysLoad": true } },
  ]);

  const rewind = [user("replacement turn")];
  await eventsFor(await request("", { tools: [], input: rewind }));
  assert.equal((await mcp("tools/list")).status, 401);
  const events = await readEvents();
  const sessions = events.filter(event => event.method === "session/new");
  const prompts = events.filter(event => event.method === "session/prompt");
  assert.equal(sessions.length, 2);
  assert.equal(prompts.length, 3);
  assert.equal(prompts[0].pid, prompts[1].pid);
  assert.equal(prompts[0].sessionId, prompts[1].sessionId);
  assert.deepEqual(prompts[1].prompt, [{ type: "text", text: "tools" }]);
  assert.ok(prompts[2].pid !== prompts[1].pid || prompts[2].sessionId !== prompts[1].sessionId);
  assert.ok(prompts[2].prompt.some(part => part.text === "replacement turn"));
});

test("large agy replay keeps the latest request and reuses the session on the next turn", { timeout: 10000 }, async t => {
  const { cwd, request } = await setup(t);
  const message = (role, content) => ({ type: "message", role, content });
  const input = [
    message("user", "old discussion"),
    message("assistant", "old output " + "é".repeat(270_000)),
    message("assistant", "recent decision"),
    message("user", "selection"),
  ];
  const options = { tools: [], model: "agy/advanced", effort: "low" };
  const first = await eventsFor(await request("", { ...options, input }));
  const [answer] = first.at(-1).response.output;
  assert.match(answer.content[0].text, /^advanced\/low/);
  await eventsFor(await request("", {
    ...options, input: [...input, answer, message("user", "follow-up")],
  }));
  const events = (await readFile(join(cwd, "acp-events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  const prompts = events.filter(event => event.method === "session/prompt");
  assert.equal(events.filter(event => event.method === "session/new").length, 1);
  const replay = prompts[0].prompt.map(part => part.text).join("\n");
  assert.ok(Buffer.byteLength(replay) < 192_000);
  assert.match(replay, /recent decision/);
  assert.doesNotMatch(replay, /old discussion|old output/);
  assert.match(replay, /selection$/);
  assert.deepEqual(prompts[1].prompt, [{ type: "text", text: "follow-up" }]);
});

test("agy reports an error instead of clipping an oversized current request", { timeout: 10000 }, async t => {
  const { cwd, request } = await setup(t);
  const events = await eventsFor(await request("é".repeat(100_000), { tools: [] }), "response.failed");
  assert.match(events.at(-1).response.error.message, /current agy input/);
  const acp = (await readFile(join(cwd, "acp-events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(!acp.some(event => event.method === "session/prompt"));
});

async function eventsFor(response, terminal = "response.completed") {
  assert.equal(response.status, 200);
  const events = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
    .map(line => JSON.parse(line.slice(6)));
  assert.equal(events.at(-1).type, terminal, events.at(-1).response.error?.message);
  return events;
}

async function result(response) {
  const events = await eventsFor(response);
  const calls = events.filter(event => event.type === "response.output_item.done" && event.item.type === "function_call");
  assert.deepEqual(calls.map(event => event.item.name), ["exit_tool"]);
  const chunks = events.filter(event => event.type === "response.output_text.delta").map(event => event.delta);
  return { chunks, exit: JSON.parse(calls[0].item.arguments), usage: events.at(-1).response.usage };
}

test("MCP results resume the right concurrent ACP prompt; invalid exits can be corrected", { timeout: 10000 }, async t => {
  const { request } = await setup(t);
  const tools = [
    { type: "function", name: "mcp__files__read", parameters: { type: "object", properties: { path: { type: "string" } } } },
    standardExit,
  ];
  async function start(model) {
    const events = await eventsFor(await request("tools", { tools, model }));
    const call = events.find(event => event.type === "response.output_item.done").item;
    assert.equal(call.name, "mcp__files__read");
    assert.deepEqual(JSON.parse(call.arguments), { path: "probe.txt" });
    return call;
  }
  const [first, second] = await Promise.all([start("agy/basic"), start("claude/basic")]);
  const wrongHistory = [first, { type: "function_call_output", call_id: first.call_id, output: "wrong" }];
  assert.equal((await request("tools", { tools, history: wrongHistory, session: "session-b" })).status, 409);
  assert.equal((await request("tools", { tools, history: wrongHistory, conversation: "conversation-b" })).status, 409);
  for (const [call, output] of [[second, "second"], [first, "first"]]) {
    const history = [call, { type: "function_call_output", call_id: call.call_id, output }];
    const { exit, usage } = await result(await request("tools", { tools, history }));
    assert.deepEqual(exit, { success: true, summary: output });
    assert.equal(usage.input_tokens, 31);
    assert.equal(usage.output_tokens, 9);
  }
});

test("authenticated requests stream only the intended agent text and grant one-time permission", async t => {
  const { request } = await setup(t, async tool => tool.title === "Edit");
  assert.equal((await request("task", { key: "wrong" })).status, 401);
  assert.equal((await request("invalid tool", { tools: [{ type: "function", name: "" }] })).status, 400);
  const { chunks, exit } = await result(await request("task"));
  assert.deepEqual(chunks, ["task", "once"]);
  assert.deepEqual(exit, { success: true, summary: "taskonce" });
});

test("custom exit schemas accept corrected structured results without adding fields", async t => {
  const { request } = await setup(t);
  const tools = [customExit, { type: "function", name: "mcp__files__read" }];
  const events = await eventsFor(await request("tools", { tools }));
  const call = events.at(-1).response.output.find(item => item.type === "function_call");
  assert.equal(call.name, "mcp__files__read");
  const history = [call, { type: "function_call_output", call_id: call.call_id, output: "review complete" }];
  const { exit } = await result(await request("tools", { tools, history }));
  assert.deepEqual(exit, { summary: "review complete", files: ["probe.txt"] });
});

test("headless approval is denied and only schema-valid results are synthesized", async t => {
  const { request } = await setup(t);
  const answer = await result(await request("task", { tools: [customExit] }));
  assert.equal(answer.chunks.at(-1), "cancelled");
  assert.deepEqual(answer.exit, { summary: "taskcancelled" });
  const strict = { ...customExit, parameters: { ...customExit.parameters, required: ["summary", "files"] } };
  for (const [task, exitTool, reason] of [["fail", customExit, /max_tokens/], ["task", strict, /exit_tool/]]) {
    const events = await eventsFor(await request(task, { tools: [exitTool] }), "response.failed");
    const failed = events.at(-1);
    assert.match(failed.response.error.message, reason);
    assert.ok(failed.response.output.every(item => item.type !== "function_call"));
  }
});

test("session routing uses recorded launch workspaces and rejects missing identities", async t => {
  const root = await mkdtemp(join(tmpdir(), "polytoken-routing-"));
  const previousData = process.env.XDG_DATA_HOME;
  const previousLog = process.env.POLYTOKEN_TEST_CWD_LOG;
  process.env.XDG_DATA_HOME = root;
  process.env.POLYTOKEN_TEST_CWD_LOG = join(root, "cwd.log");
  t.after(async () => {
    if (previousData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previousData;
    if (previousLog === undefined) delete process.env.POLYTOKEN_TEST_CWD_LOG; else process.env.POLYTOKEN_TEST_CWD_LOG = previousLog;
    await rm(root, { recursive: true, force: true });
  });
  const parent = join(root, "parent");
  const child = join(parent, "child");
  const directory = join(root, "polytoken", "sessions-v1", "session-123");
  await mkdir(child, { recursive: true });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "record.json"), JSON.stringify({ session_id: "session-123", project_path: parent }));
  await writeFile(join(directory, "log.jsonl"), "");
  const token = randomUUID();
  const bridge = await startBridge({ agents: [{ kind: "agy", cwd: root, command: process.execPath, args: ["-e", agent] }], token, port: 0, sessionWorkspaces: true });
  t.after(() => bridge.dispose());
  const thread = `pt-thread-${"a".repeat(64)}`;
  const request = conversation => fetch(`http://127.0.0.1:${bridge.address.port}/v1/responses`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "x-polytoken-session": "session-123", "x-polytoken-conversation": conversation },
    body: JSON.stringify({ model: "agy/basic", stream: true, input: [{ type: "message", role: "user", content: "task" }] }),
  });
  await eventsFor(await request(thread));
  await eventsFor(await request("session-123.eph-20261220_211854805_a44c2e"));
  const pending = request(`${thread}.general-purpose:child`);
  await appendFile(join(directory, "log.jsonl"), JSON.stringify({ message: { type: "subagent_spawn_v2", handle: "general-purpose:child", launch: { cwd: child } } }) + "\n");
  await eventsFor(await pending);
  const seen = (await readFile(process.env.POLYTOKEN_TEST_CWD_LOG, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(seen, [parent, parent, child].map(cwd => ({ cwd, processCwd: cwd })));
  assert.equal((await request("other-session.eph-20261220_211854805_a44c2e")).status, 502);
  assert.equal((await request(`${thread}.../../invalid`)).status, 502);
  assert.equal((await request(`${thread}.general-purpose:missing`)).status, 502);
});

test("disconnect during approval cancels the ACP session in the selected workspace", { timeout: 10000 }, async t => {
  const requested = Promise.withResolvers();
  const approval = Promise.withResolvers();
  const { cwd, request } = await setup(t, () => {
    requested.resolve();
    return approval.promise;
  });
  const response = await request("task", { signal: t.signal });
  await requested.promise;
  const cancelled = Promise.withResolvers();
  const watcher = watch(cwd, { signal: t.signal }, (_event, filename) => {
    if (filename === "child") cancelled.resolve();
  });
  try {
    await response.body.cancel();
    await cancelled.promise;
    assert.equal(await readFile(join(cwd, "child"), "utf8"), "cancelled");
  } finally {
    watcher.close();
    approval.resolve(false);
  }
});
