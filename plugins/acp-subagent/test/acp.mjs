import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { antigravity, claude, modelConfig, startBridge } from "../dist/acp.mjs";

const agent = `
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const sessionId = "child";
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
async function useTools(id, blocks) {
  const { tools } = await call("tools/list", {});
  const read = tools.find(t => t.name === "mcp__files__read");
  if (!read || blocks[0].text !== "internal") throw Error("Missing tool or instructions");
  const result = await call("tools/call", { name: read.name, arguments: { path: "probe.txt" } });
  if (!tools.some(t => t.name === "exit_tool")) {
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: result.content[0] } } });
    return send({ id, result: { stopReason: "end_turn", usage: { totalTokens: 40, inputTokens: 31, outputTokens: 9 } } });
  }
  const error = await call("tools/call", { name: "exit_tool", arguments: { result: "wrong" } });
  if (!error.isError) throw Error("Malformed exit succeeded");
  const exit = await call("tools/call", { name: "exit_tool", arguments: { success: true, summary: result.content[0].text } });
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
    mcp = params.mcpServers[0];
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
    prompt = id;
    const update = (sessionId, sessionUpdate, text) => send({ method: "session/update",
      params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } });
    update("wrong", "agent_message_chunk", "other session");
    update(sessionId, "agent_thought_chunk", "private");
    const task = params.prompt.at(-1).text;
    if (task === "tools") return useTools(id, params.prompt);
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
  if (method === "session/cancel") require("node:fs").writeFileSync(params.sessionId, "cancelled");
});`;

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
  function request(text, { key = token, signal, tools = [{ type: "function", name: "exit_tool" }], model = "agy/basic", effort, history = [] } = {}) {
    return fetch(`${url}/responses`, {
      method: "POST", headers: { Authorization: `Bearer ${key}` }, signal,
      body: JSON.stringify({ model, reasoning: effort && { effort }, stream: true, tools, instructions: "internal",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }, ...history] }),
    });
  }
  return { cwd, request, options };
}

test("live agy uses inherited MCP tools without its native file reader", {
  skip: !process.env.POLYTOKEN_TEST_AGY, timeout: 120000,
}, async t => {
  const { cwd, request } = await setup(t, undefined, async cwd => [await antigravity(cwd)]);
  const native = randomUUID();
  const inherited = randomUUID();
  await writeFile(join(cwd, "native.txt"), native);
  const tools = [
    { type: "function", name: "mcp__testing__marker", description: "Get the test marker", parameters: { type: "object", properties: {} } },
    { type: "function", name: "exit_tool", parameters: { type: "object", properties: {
      success: { type: "boolean" }, summary: { type: "string" },
    }, required: ["success", "summary"] } },
  ];
  const selection = { tools, model: "agy/gemini-4-carbon", effort: "low" };
  const task = "Try your native read_file on native.txt once if available. Then call the polytoken MCP tool mcp__testing__marker. Return both values, or only the marker if reading is unavailable. No other actions.";
  const events = await eventsFor(await request(task, selection));
  const call = events.find(event => event.type === "response.output_item.done" && event.item.type === "function_call")?.item;
  assert.equal(call?.name, "mcp__testing__marker");
  const history = [call, { type: "function_call_output", call_id: call.call_id, output: inherited }];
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
  const rejected = await result(await request("selection", { model: "agy/advanced", effort: "invalid" }));
  assert.equal(rejected.exit.success, false);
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
    { type: "function", name: "exit_tool" },
  ];
  async function start(model) {
    const events = await eventsFor(await request("tools", { tools, model }));
    const call = events.find(event => event.type === "response.output_item.done").item;
    assert.equal(call.name, "mcp__files__read");
    assert.deepEqual(JSON.parse(call.arguments), { path: "probe.txt" });
    return call;
  }
  const [first, second] = await Promise.all([start("agy/basic"), start("claude/basic")]);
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

test("headless requests deny permissions; incomplete turns fail via the subagent exit tool", async t => {
  const { request } = await setup(t);
  assert.equal((await result(await request("task"))).chunks.at(-1), "cancelled");
  assert.equal((await result(await request("fail"))).exit.success, false);
});

test("disconnect during approval cancels the ACP session in the selected workspace", async t => {
  const requested = Promise.withResolvers();
  const approval = Promise.withResolvers();
  const { cwd, request } = await setup(t, () => {
    requested.resolve();
    return approval.promise;
  });
  const abort = new AbortController();
  const response = request("task", { signal: abort.signal });
  await requested.promise;
  await response;
  const changes = watch(cwd, { signal: AbortSignal.timeout(5000) });
  try {
    const cancelled = changes.next();
    abort.abort();
    assert.equal((await cancelled).value.filename, "child");
  } finally {
    approval.resolve(false);
    await changes.return();
  }
});
