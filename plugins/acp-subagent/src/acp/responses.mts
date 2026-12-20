import type { Usage } from "@agentclientprotocol/sdk/unstable";
import type { IncomingMessage, ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { z } from "zod";

const tool = z.object({
  type: z.literal("function"),
  name: z.string().min(1),
  description: z.string().optional(),
  parameters: z.looseObject({ type: z.literal("object") }).default({ type: "object" }),
});
export type FunctionTool = z.infer<typeof tool>;

const content = z.union([
  z.string(),
  z.array(z.union([
    z.object({ type: z.enum(["input_text", "output_text"]), text: z.string() }),
    z.object({ type: z.literal("input_image"), image_url: z.string() }),
  ])),
]);

export type Part = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

function parts(value: z.infer<typeof content>): Part[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  return value.map(part => {
    if (part.type !== "input_image") return { type: "text", text: part.text };
    const match = /^data:([^;,]+);base64,(.+)$/.exec(part.image_url);
    if (!match) throw new Error("Expected an inline image from Polytoken");
    return { type: "image", mimeType: match[1], data: match[2] };
  });
}

const inputItem = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), role: z.string(), content }),
  z.object({ type: z.literal("function_call"), name: z.string(), arguments: z.string() }),
  z.object({ type: z.literal("function_call_output"), call_id: z.string(), output: content }),
  z.object({ type: z.literal("reasoning") }),
]);

const request = z.object({
  stream: z.literal(true),
  model: z.string().min(1),
  reasoning: z.object({ effort: z.string() }).optional(),
  instructions: z.string().optional(),
  tools: z.array(tool).refine(tools => tools.some(t => t.name === "exit_tool"), "Missing subagent exit_tool"),
  input: z.array(inputItem).nonempty(),
});

export async function readTurn(req: IncomingMessage, waiting: (id: string) => boolean) {
  const body = request.parse(await json(req));
  const { tools, input, model, instructions, reasoning } = body;
  // Only the most recent output can resume an outstanding call. Earlier
  // results are transcript history, including when forking a previous job.
  const last = input.find(item => item.type === "function_call_output" && waiting(item.call_id));
  if (last?.type === "function_call_output") {
    const output = parts(last.output);
    for (const item of input.slice(input.indexOf(last) + 1)) {
      if (item.type === "message") output.push(...parts(item.content));
    }
    return { kind: "result" as const, tools, callId: last.call_id, output };
  }
  const prompt: Part[] = [];
  if (instructions) prompt.push({ type: "text", text: instructions });
  for (const item of input) {
    if (item.type === "message") {
      if (input.length > 1) prompt.push({ type: "text", text: `${item.role}:\n` });
      prompt.push(...parts(item.content));
    } else if (item.type === "function_call") {
      prompt.push({ type: "text", text: `${item.name}(${item.arguments})` });
    } else if (item.type === "function_call_output") {
      prompt.push({ type: "text", text: `Tool result ${item.call_id}:\n` }, ...parts(item.output));
    }
  }
  return { kind: "task" as const, tools, prompt, model, effort: reasoning?.effort };
}

function tokenUsage(usage: Usage) {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    input_tokens_details: { cached_tokens: usage.cachedReadTokens ?? 0, cache_write_tokens: usage.cachedWriteTokens ?? 0 },
    output_tokens_details: { reasoning_tokens: usage.thoughtTokens ?? 0 },
  };
}

export function responseStream(response: ServerResponse, controller: AbortController) {
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
  const heartbeat = setInterval(() => response.write(": waiting\n\n"), 10000);
  response.once("close", () => {
    clearInterval(heartbeat);
    if (!response.writableEnded) controller.abort();
  });
  function event(type: string, fields: object) {
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  }
  const message = { type: "message", role: "assistant", id: `msg_${crypto.randomUUID()}` };
  let writing = false;
  response.flushHeaders();
  return {
    text(delta: string) {
      if (!writing) event("response.output_item.added", { output_index: 0, item: message });
      writing = true;
      event("response.output_text.delta", { output_index: 0, content_index: 0, delta });
    },
    call(name: string, args: object, call_id: string, usage?: Usage) {
      const output_index = writing ? 1 : 0;
      const item = { type: "function_call", name, call_id, id: `fc_${crypto.randomUUID()}` };
      const serialized = JSON.stringify(args);
      if (writing) event("response.output_item.done", { output_index: 0, item: message });
      event("response.output_item.added", { output_index, item });
      event("response.function_call_arguments.delta", { output_index, delta: serialized });
      event("response.function_call_arguments.done", { output_index, arguments: serialized });
      event("response.output_item.done", { output_index, item: { ...item, arguments: serialized } });
      event("response.completed", { response: {
        id: `resp_${crypto.randomUUID()}`, status: "completed", usage: usage && tokenUsage(usage),
      } });
      response.end("data: [DONE]\n\n");
    },
  };
}
