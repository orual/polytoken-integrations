import type { Usage } from "@agentclientprotocol/sdk/unstable";
import type { ServerResponse } from "node:http";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { responseStream, type FunctionTool, type Part } from "./responses.mjs";

const schemas = new CfWorkerJsonSchemaValidator();
type Stream = ReturnType<typeof responseStream>;
type Phase =
  | { kind: "streaming"; stream: Stream }
  | { kind: "waiting"; callId: string; buffered: string; resolve: (output: Part[]) => void; reject: (err: unknown) => void }
  | { kind: "exiting"; stream: Stream; result: Record<string, unknown> }
  | { kind: "closed" };

// One ACP prompt spans multiple Responses requests. An MCP call ends the
// current response and waits for Polytoken's next request with its call_id.
export class ToolRelay {
  readonly controller = new AbortController();
  history: string[] = [];
  answer = "";
  private phase: Phase;
  private queue = Promise.resolve();
  private summary?: string;
  private tools: FunctionTool[];

  constructor(response: ServerResponse, tools: FunctionTool[]) {
    this.tools = tools;
    if (tools.some(tool => tool.name === "exit_tool")) this.summary = "";
    this.phase = { kind: "streaming", stream: responseStream(response, this.controller) };
    this.controller.signal.addEventListener("abort", () => {
      if (this.phase.kind === "waiting") this.phase.reject(this.controller.signal.reason);
    }, { once: true });
  }

  get pendingCall() {
    return this.phase.kind === "waiting" ? this.phase.callId : undefined;
  }

  get catalog() {
    return this.tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }));
  }

  text(delta: string) {
    this.answer += delta;
    if (this.summary !== undefined) this.summary += delta;
    const phase = this.phase;
    if (phase.kind === "waiting") phase.buffered += delta;
    else if (phase.kind === "streaming") phase.stream.text(delta);
  }

  resume(response: ServerResponse, tools: FunctionTool[], output: Part[]) {
    const waiting = this.phase;
    this.answer = waiting.kind === "waiting" ? waiting.buffered : "";
    if (waiting.kind !== "waiting") throw new Error("No outstanding Polytoken tool call");
    this.tools = tools;
    const stream = responseStream(response, this.controller);
    this.phase = { kind: "streaming", stream };
    if (waiting.buffered) stream.text(waiting.buffered);
    waiting.resolve(output);
  }

  finish(usage?: Usage, error?: Error) {
    const phase = this.phase;
    this.phase = { kind: "closed" };
    if (phase.kind === "waiting") phase.reject(error ?? new Error("ACP ended during a tool call"));
    if (this.summary === undefined && phase.kind === "streaming") {
      phase.stream.finish(usage, error);
    } else if (phase.kind === "streaming" || phase.kind === "exiting") {
      if (error) phase.stream.finish(usage, error);
      else if (phase.kind === "exiting") phase.stream.call("exit_tool", phase.result, `call_${crypto.randomUUID()}`, usage);
      else if (!this.summary?.trim()) phase.stream.finish(usage, new Error("ACP returned no text"));
      else {
        try {
          const validate = this.exitValidator();
          const summary = this.summary;
          const result = [{ summary }, { success: true, summary }].find(candidate => validate(candidate).valid);
          if (!result) throw new Error("ACP ended without a result matching the exit_tool schema");
          phase.stream.call("exit_tool", result, `call_${crypto.randomUUID()}`, usage);
        } catch (error) {
          phase.stream.finish(usage, error instanceof Error ? error : new Error(String(error)));
        }
      }
    }
    this.controller.abort();
  }

  // Concurrent MCP calls share a single Polytoken response stream.
  call(name: string, args: Record<string, unknown>): Promise<Part[]> {
    const result = this.queue.then(() => this.dispatch(name, args));
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private exitValidator() {
    const exit = this.tools.find(tool => tool.name === "exit_tool");
    if (!exit) throw new Error("Tool unavailable: exit_tool");
    return schemas.getValidator(exit.parameters);
  }

  private dispatch(name: string, args: Record<string, unknown>): Promise<Part[]> | Part[] {
    this.controller.signal.throwIfAborted();
    if (this.phase.kind !== "streaming") throw new Error("Subagent has already exited");
    if (!this.tools.some(tool => tool.name === name)) throw new Error(`Tool unavailable: ${name}`);
    const { stream } = this.phase;
    if (name === "exit_tool") {
      // Polytoken sends no next turn on success. Validate before committing
      // the exit so a malformed submission can be retried in this ACP prompt.
      const validation = this.exitValidator()(args);
      if (!validation.valid) throw new Error(`exit_tool invalid input: ${validation.errorMessage}`);
      this.phase = { kind: "exiting", stream, result: args };
      return [{ type: "text", text: "Result recorded. End the turn now." }];
    }
    const callId = `call_${crypto.randomUUID()}`;
    return new Promise((resolve, reject) => {
      this.phase = { kind: "waiting", callId, resolve, reject, buffered: "" };
      stream.call(name, args, callId);
    });
  }
}
