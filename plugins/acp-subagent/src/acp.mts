import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk/unstable";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { configure, discoverModels, withSession, type AgentOptions } from "./acp/agent.mjs";
import { serveTools } from "./acp/mcp.mjs";
import { ToolRelay } from "./acp/relay.mjs";
import { readTurn } from "./acp/responses.mjs";
import { ephemeralConversation, launchWorkspace } from "./acp/workspace.mjs";

interface BridgeOptions {
  agents: AgentOptions[];
  approve?: AgentOptions["approve"];
  token: string;
  port?: number;
  sessionWorkspaces?: boolean;
}

export async function bridgeToken(): Promise<string | undefined> {
  if (process.env.POLYTOKEN_ACP_TOKEN) return process.env.POLYTOKEN_ACP_TOKEN;
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  try {
    return (await readFile(join(data, "polytoken", "acp-subagent", "token"), "utf8")).trim();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

export async function antigravity(cwd: string, command = process.env.POLYTOKEN_AGY || "agy", args = ["acp"]): Promise<AgentOptions> {
  const profile = new URL("../antigravity/", import.meta.url);
  // agy silently uses its default agent if --agent is a filename or isn't discovered.
  await access(new URL(".agents/agents/polytoken-acp.md", profile));
  return { kind: "agy", cwd, command, args: [...args, "--add-dir", fileURLToPath(profile), "--agent", "polytoken-acp"] };
}

export function claude(cwd: string, command = process.env.POLYTOKEN_CLAUDE_ACP || "claude-agent-acp", args: string[] = []): AgentOptions {
  return { kind: "claude", cwd, command, args };
}

export function configuredAgents(cwd: string, names = process.env.POLYTOKEN_ACP_AGENTS ?? "agy") {
  return Promise.all(names.split(",").map(name => {
    if (name === "agy") return antigravity(cwd);
    if (name === "claude") return claude(cwd);
    throw new Error(`Unknown ACP subagent: ${name}`);
  }));
}

// session/new omits limits. These are usage_update.size measurements from
// Antigravity 1.5.29, refreshed for the running bridge by live agent turns.
const windows = new Map<string, number>([
  ["gemini-4-neon", 1048576], ["gemini-4-carbon", 1048576],
  ["gemini-helium", 1048576], ["gemini-4-hydrogen", 1048576],
  ["gemini-pro-orchestrator-neon", 1048576], ["gemini-pro-orchestrator", 1048576],
  ["claude-opus-5-5", 1000000], ["claude-sonnet-5-5", 1000000],
]);

function contextWindow(agent: AgentOptions, id: string) {
  // claude-agent-acp uses 1M until the backend returns account-specific usage.
  return windows.get(`${agent.kind}/${id}`) ?? (agent.kind === "claude" ? 1000000 : windows.get(id));
}

// Brackets and parentheses introduce Polytoken selector options. Escape
// them only in the local key, never in the ID sent to the ACP agent.
function modelKey(agent: AgentOptions, id: string) {
  return `${agent.kind}/${id.replace(/[%()[\]]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

export async function modelConfig(agents: AgentOptions[], template: string, signal = new AbortController().signal) {
  const groups: string[] = [];
  const entries: string[] = [];
  for (const agent of agents) {
    const models = await discoverModels(agent, signal);
    const active = models.find(model => model.active);
    if (!active) throw new Error(`${agent.command} did not report an active model.`);
    groups.push(`  ${agent.kind}: ${JSON.stringify(modelKey(agent, active.id))}`);
    for (const { id, effort } of models) {
      const reasoning = effort && {
        type: "effort", effort_set: "custom", can_disable: effort.values.includes("none"),
        levels: effort.values, default_level: effort.current,
      };
      const entry = {
        provider: "acp-bridge", provider_name: `${agent.kind}/${id}`, class: "full", variant: "other",
        tool_loading: "eager", context_window: contextWindow(agent, id) ?? "SET_MODEL_CONTEXT_WINDOW", reasoning,
      };
      entries.push(`  ${JSON.stringify(modelKey(agent, id))}: ${JSON.stringify(entry)}`);
    }
  }
  return `${template.trimEnd()}\nmodelgroups:\n${groups.join("\n")}\nmodels:\n${entries.join("\n")}\n`;
}

type ActiveSession = { agent: Parameters<typeof configure>[0]; session: Parameters<typeof configure>[1] };

class Keeper {
  readonly path = `/mcp/${crypto.randomUUID()}`;
  readonly controller = new AbortController();
  readonly ready: Promise<ActiveSession>;
  readonly kind: AgentOptions["kind"];
  active?: {
    relay: ToolRelay;
    session: string | undefined;
    conversation: string | undefined;
  };
  catalog: ToolRelay["catalog"] = [];
  history: string[] = [];
  model = "";
  effort?: string;
  idle?: NodeJS.Timeout;

  constructor(readonly launch: string, options: AgentOptions, toolPort: number | undefined, remove: () => void) {
    this.kind = options.kind;
    const { signal } = this.controller;
    signal.addEventListener("abort", () => {
      clearTimeout(this.idle);
      remove();
    }, { once: true });
    this.ready = new Promise((resolve, reject) => {
      void withSession(options, {
        signal, toolsUrl: toolPort === undefined ? undefined : `http://127.0.0.1:${toolPort}${this.path}`,
        update: update => {
          if (!this.active) return;
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            this.active.relay.text(update.content.text);
          } else if (update.sessionUpdate === "usage_update") {
            windows.set(`${options.kind}/${this.model}`, update.size);
          }
        },
      }, async (agent, session) => {
        resolve({ agent, session });
        await once(signal, "abort");
      }).catch(error => {
        reject(error);
        this.controller.abort(error);
      });
    });
  }
}

export async function startBridge(options: BridgeOptions) {
  if (!/^[!-~]{32,}$/.test(options.token)) throw new Error("Set POLYTOKEN_ACP_TOKEN to at least 32 random ASCII characters.");
  // The agent can discover MCP tools for as long as its ACP session is alive.
  const endpoints = new Map<string, Keeper>();
  const shutdown = new AbortController();
  const sessions = new Map<string, Keeper>();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const mcp = endpoints.get(req.url ?? "");
    if (mcp) return serveTools(req, res, mcp.kind, mcp.catalog, mcp.active?.relay);
    if (req.headers.authorization !== `Bearer ${options.token}`) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/v1/models") {
      const connection = new AbortController();
      res.once("close", () => connection.abort());
      const signal = AbortSignal.any([connection.signal, shutdown.signal]);
      const catalogs = await Promise.all(options.agents.map(async agent => {
        const models = await discoverModels(agent, signal);
        return models.map(({ id, effort }) => ({
          id: `${agent.kind}/${id}`, object: "model", owned_by: agent.command, effort, context_window: contextWindow(agent, id),
        }));
      }));
      const data = catalogs.flat();
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ object: "list", data }));
    }
    if (req.method !== "POST" || req.url !== "/v1/responses") return res.writeHead(404).end();

    const session = req.headers["x-polytoken-session"];
    const conversation = req.headers["x-polytoken-conversation"];
    if (Array.isArray(session) || Array.isArray(conversation)) return res.writeHead(400).end("Invalid session headers");
    function waiting(id: string) {
      for (const { active } of endpoints.values()) {
        if (active?.relay.pendingCall === id) return active;
      }
    }
    const turn = await readTurn(req, id => !!waiting(id), ephemeralConversation(session, conversation));
    if (turn.kind === "result") {
      const entry = waiting(turn.callId);
      if (!entry) return res.writeHead(409).end("Tool call already completed");
      if (entry.session !== session || entry.conversation !== conversation) {
        return res.writeHead(409).end("Tool call belongs to another conversation");
      }
      entry.relay.history = turn.history;
      return entry.relay.resume(res, turn.tools, turn.output);
    }
    if (res.destroyed || shutdown.signal.aborted) return;
    const named = options.agents.find(agent => turn.model.startsWith(`${agent.kind}/`));
    const target = named ?? (options.agents.length === 1 ? options.agents[0] : undefined);
    if (!target) return res.writeHead(400).end(`No ACP agent configured for ${turn.model}`);
    const model = named ? turn.model.slice(target.kind.length + 1) : turn.model;
    const connection = new AbortController();
    res.once("close", () => connection.abort());
    const cwd = options.sessionWorkspaces
      ? await launchWorkspace(req.headers, AbortSignal.any([connection.signal, shutdown.signal]))
      : target.cwd;
    if (res.destroyed || shutdown.signal.aborted) return;
    const identified = !turn.scratch && session && conversation && !turn.tools.some(tool => tool.name === "exit_tool");
    const key = identified ? JSON.stringify([session, conversation]) : crypto.randomUUID();
    const launch = JSON.stringify([target.kind, cwd, turn.instructions]);
    let keeper = sessions.get(key);
    if (keeper?.active) return res.writeHead(409).end("Conversation already active");
    if (keeper && (keeper.launch !== launch || keeper.history.length >= turn.history.length ||
        !keeper.history.every((item, i) => item === turn.history[i]))) {
      keeper.controller.abort();
      keeper = undefined;
    }
    if (!keeper) {
      const toolPort = turn.scratch ? undefined : req.socket.localPort!;
      const agent = { ...target, cwd, approve: turn.scratch ? undefined : options.approve };
      const created = new Keeper(launch, agent, toolPort, () => {
        sessions.delete(key);
        endpoints.delete(created.path);
      });
      sessions.set(key, created);
      if (toolPort !== undefined) endpoints.set(created.path, created);
      keeper = created;
    }
    clearTimeout(keeper.idle);
    const relay = new ToolRelay(res, turn.tools);
    relay.history = turn.history;
    keeper.active = { relay, session, conversation };
    const stop = () => keeper.controller.abort();
    relay.controller.signal.addEventListener("abort", stop);
    try {
      const { agent, session: acp } = await keeper.ready;
      if (keeper.model !== model || keeper.effort !== turn.effort) {
        await configure(agent, acp, model, turn.effort);
        keeper.model = model;
        keeper.effort = turn.effort;
      }
      keeper.controller.signal.throwIfAborted();
      const request: PromptRequest = { sessionId: acp.sessionId, prompt: turn.prompt(keeper.history.length, target.kind === "agy") };
      const result: PromptResponse = await agent.request("session/prompt", request);
      relay.controller.signal.removeEventListener("abort", stop);
      const error = result.stopReason === "end_turn" ? undefined : new Error(`ACP stopped: ${result.stopReason}`);
      if (error || !identified || turn.tools.some(tool => tool.name === "exit_tool")) stop();
      else {
        keeper.history = relay.history;
        if (relay.answer) keeper.history.push(JSON.stringify(["assistant", [{ type: "text", text: relay.answer }]]));
        keeper.idle = setTimeout(stop, 30 * 60_000).unref();
      }
      relay.finish(result.usage ?? undefined, error);
    } catch (error) {
      stop();
      relay.finish(undefined, error instanceof Error ? error : new Error(String(error)));
    } finally {
      keeper.catalog = relay.catalog;
      keeper.active = undefined;
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      if (res.headersSent) return res.destroy();
      if (error instanceof z.ZodError) return res.writeHead(400).end(z.prettifyError(error));
      if (error instanceof SyntaxError) return res.writeHead(400).end("Invalid JSON");
      res.writeHead(502).end(String(error));
    });
  });
  server.listen(options.port ?? 8743, "127.0.0.1");
  await once(server, "listening");
  return {
    address: server.address(),
    dispose() {
      shutdown.abort();
      for (const { active } of endpoints.values()) active?.relay.controller.abort();
      for (const keeper of sessions.values()) keeper.controller.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
