import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import test from "node:test";
import { claude, modelConfig, startBridge } from "../dist/acp.mjs";

// Run the installed Claude Code and ACP adapter with a local Messages endpoint.
// Only the model is scripted; the adapter must actually discover and invoke MCP.
test("Claude Code routes inherited tools through ACP", { skip: !process.env.POLYTOKEN_TEST_CLAUDE, timeout: 60000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "claude-acp-"));
  const marker = randomUUID();
  const toolName = "mcp__polytoken__file_read";
  const seen = [];
  const endpoint = createServer(async (req, res) => {
    if (!req.url.startsWith("/v1/messages")) return res.writeHead(404).end();
    const body = await json(req);
    const tools = body.tools?.map(tool => tool.name) ?? [];
    const received = JSON.stringify(body.messages).includes(marker);
    seen.push({ model: body.model, effort: body.output_config?.effort, tools, received });
    const call = !received && tools.includes(toolName);
    const block = call
      ? { type: "tool_use", id: "toolu_probe", name: toolName, input: { path: "probe" } }
      : { type: "text", text: received ? marker : "OK" };
    const usage = { input_tokens: 120, output_tokens: 10 };
    const message = { type: "message", role: "assistant", model: body.model, id: `msg_${randomUUID()}`, usage };
    const stop_reason = call ? "tool_use" : "end_turn";
    if (!body.stream) return res.writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ ...message, content: [block], stop_reason }));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    function emit(type, data) {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    }
    emit("message_start", { message: { ...message, content: [], stop_reason: null } });
    emit("content_block_start", { index: 0, content_block: call ? { ...block, input: {} } : { ...block, text: "" } });
    emit("content_block_delta", { index: 0, delta: call
      ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
      : { type: "text_delta", text: block.text } });
    emit("content_block_stop", { index: 0 });
    emit("message_delta", { delta: { stop_reason, stop_sequence: null }, usage });
    emit("message_stop", {});
    res.end();
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  const token = randomUUID();
  const agent = claude(cwd);
  for (const name of Object.keys(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR)/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    HOME: cwd, CLAUDE_CONFIG_DIR: join(cwd, ".claude"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${endpoint.address().port}`, ANTHROPIC_API_KEY: "local-fixture",
  });
  const bridge = await startBridge({ token, agents: [agent], port: 0, approve: async () => true });
  t.after(async () => {
    bridge.dispose();
    endpoint.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  const template = await readFile(new URL("../config.yaml", import.meta.url), "utf8");
  const catalog = await modelConfig([agent], template, t.signal);
  assert.match(catalog, /"claude\/sonnet": .*"low"/);
  if (process.env.POLYTOKEN_TEST_CLI) {
    await writeFile(join(cwd, "config.yaml"), catalog.replace("modelgroups:", "modelgroups:\n  polytoken:default_model_full: claude/sonnet"));
    await promisify(execFile)(process.env.POLYTOKEN_TEST_CLI, ["--config-dir", cwd, "config", "validate", "--user"],
      { env: { ...process.env, POLYTOKEN_ACP_TOKEN: token } });
  }
  const tools = ["file_read", "exit_tool"].map(name => ({
    type: "function", name, description: name, parameters: { type: "object", properties: { path: { type: "string" } } },
  }));
  const input = [{ type: "message", role: "user", content: "Read probe." }];
  async function next() {
    const response = await fetch(`http://127.0.0.1:${bridge.address.port}/v1/responses`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: t.signal,
      body: JSON.stringify({ model: "claude/sonnet", reasoning: { effort: "low" }, stream: true, tools, input }),
    });
    const events = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
      .map(line => JSON.parse(line.slice(6)));
    return events.find(e => e.type === "response.output_item.done" && e.item.type === "function_call")?.item;
  }
  const call = await next();
  assert.equal(call?.name, "file_read", JSON.stringify({ call, seen }).slice(0, 1300));
  assert.deepEqual(JSON.parse(call.arguments), { path: "probe" });
  input.push(call, { type: "function_call_output", call_id: call.call_id, output: marker });
  const exit = await next();
  assert.equal(exit.name, "exit_tool");
  assert.deepEqual(JSON.parse(exit.arguments), { success: true, summary: marker });
  assert.ok(seen.some(request => request.received && request.effort === "low" && request.model.includes("sonnet")));
  assert.ok(seen.every(request => !request.tools.includes("Read") && !request.tools.includes("Bash")));
});
