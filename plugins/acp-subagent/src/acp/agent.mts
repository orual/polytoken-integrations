import {
  client, ndJsonStream, PROTOCOL_VERSION,
  type ClientContext, type McpServer, type NewSessionResponse, type RequestPermissionRequest,
  type SessionConfigOption, type SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export interface AgentOptions {
  kind: "agy" | "claude";
  command: string;
  args: string[];
  cwd: string;
  approve?: (tool: RequestPermissionRequest["toolCall"], signal: AbortSignal) => Promise<boolean>;
}

interface SessionOptions {
  signal: AbortSignal;
  toolsUrl?: string;
  update?: (update: SessionUpdate) => void;
}

function toolServer(url: string, http: boolean): McpServer {
  if (http) return { name: "polytoken", type: "http", url, headers: [] };
  const script = fileURLToPath(new URL("../acp-stdio.mjs", import.meta.url));
  return { name: "polytoken", command: "node", args: [script], env: [{ name: "POLYTOKEN_TOOLS_URL", value: url }] };
}

export async function withSession<T>(
  options: AgentOptions,
  { signal, toolsUrl, update }: SessionOptions,
  run: (agent: ClientContext, session: NewSessionResponse) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const { POLYTOKEN_ACP_TOKEN, ...env } = process.env;
  if (options.kind === "claude" && process.env.POLYTOKEN_CLAUDE_CODE) {
    env.CLAUDE_CODE_EXECUTABLE = process.env.POLYTOKEN_CLAUDE_CODE;
  }
  const child = spawn(options.command, options.args, { cwd: options.cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  await once(child, "spawn");
  const closed = once(child, "close");
  let sessionId: string | undefined;
  const app = client({ name: "polytoken-acp-subagent" })
    .onNotification("session/update", ({ params }) => {
      if (params.sessionId === sessionId) update?.(params.update);
    })
    .onRequest("session/request_permission", async ({ params }) => {
      const allow = params.options.find(option => option.kind === "allow_once");
      if (allow && params.sessionId === sessionId && !signal.aborted &&
          await options.approve?.(params.toolCall, signal) && !signal.aborted) {
        return { outcome: { outcome: "selected", optionId: allow.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    });
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), input));
  const { agent } = connection;
  let cancellation: Promise<void> | undefined;
  function abort() {
    if (!sessionId) return connection.close();
    void agent.notify("session/cancel", { sessionId }).catch(() => {});
    cancellation = delay(500, undefined, { ref: false }).then(() => connection.close());
  }
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const init = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error("Unsupported ACP version");
    const mcpServers = toolsUrl ? [toolServer(toolsUrl, !!init.agentCapabilities?.mcpCapabilities?.http)] : [];
    const session = await agent.request("session/new", {
      cwd: options.cwd, mcpServers,
      // These calls only request execution from Polytoken, which applies the
      // parent session's permissions. Other MCP servers keep Claude's policy.
      _meta: options.kind === "claude" ? {
        claudeCode: { options: { tools: [], allowedTools: ["mcp__polytoken"] } },
      } : undefined,
    });
    sessionId = session.sessionId;
    signal.throwIfAborted();
    const result = await Promise.race([run(agent, session), closed.then(() => { throw new Error("ACP process exited"); })]);
    if (options.kind === "claude" && init.agentCapabilities?.sessionCapabilities?.close && !signal.aborted) {
      await agent.request("session/close", { sessionId });
    }
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
    // The owner can return as soon as it observes abort. Keep stdin and the
    // process alive long enough for the peer to receive session/cancel.
    if (cancellation) await Promise.race([closed, cancellation]);
    connection.close();
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    try {
      if (signal.aborted) child.kill();
      await closed;
    } finally {
      clearTimeout(kill);
    }
  }
}

function select(config: SessionConfigOption[], category: string) {
  const option = config.find(item => item.category === category);
  if (option?.type !== "select") return;
  const values = option.options.flatMap(item => "options" in item ? item.options : [item]);
  return { id: option.id, current: option.currentValue, values: values.map(item => item.value) };
}

async function setOption(agent: ClientContext, sessionId: string, configId: string, value: string) {
  const { configOptions } = await agent.request("session/set_config_option", { sessionId, configId, value });
  if (configOptions.find(option => option.id === configId)?.currentValue !== value) {
    throw new Error(`ACP did not apply ${configId}=${value}`);
  }
  return configOptions;
}

export async function configure(agent: ClientContext, session: NewSessionResponse, model: string, effort?: string) {
  const { sessionId } = session;
  let config = session.configOptions ?? [];
  const selector = select(config, "model");
  if (selector) config = await setOption(agent, sessionId, selector.id, model);
  else await agent.request("session/set_model", { sessionId, modelId: model });
  if (effort) {
    const level = select(config, "thought_level");
    if (!level) throw new Error(`ACP model ${model} does not expose effort`);
    await setOption(agent, sessionId, level.id, effort);
  }
}

export interface AgentModel {
  id: string;
  active: boolean;
  effort?: ReturnType<typeof select>;
}

const legacyCatalog = z.object({ models: z.object({
  currentModelId: z.string(),
  availableModels: z.array(z.object({ modelId: z.string() })),
}) });

export function discoverModels(options: AgentOptions, signal: AbortSignal): Promise<AgentModel[]> {
  return withSession(options, { signal }, async (agent, session) => {
    const models = select(session.configOptions ?? [], "model");
    if (!models) {
      const legacy = legacyCatalog.safeParse(session);
      if (!legacy.success) return [];
      const { currentModelId, availableModels } = legacy.data.models;
      return availableModels.map(({ modelId }) => ({ id: modelId, active: currentModelId === modelId }));
    }
    const catalog: AgentModel[] = [];
    for (const id of models.values) {
      signal.throwIfAborted();
      const selected = await setOption(agent, session.sessionId, models.id, id);
      catalog.push({ id, effort: select(selected, "thought_level"), active: id === models.current });
    }
    return catalog;
  });
}
