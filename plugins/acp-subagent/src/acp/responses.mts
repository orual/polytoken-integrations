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
  tools: z.array(tool).default([]),
  input: z.array(inputItem).nonempty(),
});

export async function readTurn(req: IncomingMessage, waiting: (id: string) => boolean, ephemeral: boolean) {
  const body = request.parse(await json(req));
  const { tools, model, instructions, reasoning } = body;
  const input = body.input.filter(item => item.type !== "reasoning");
  const history = input.map(item => JSON.stringify(item.type === "message"
    ? [item.role, parts(item.content)] : item));
  // Polytoken compacts by replaying history in a tool-free ephemeral request.
  // Its tool outputs are history even when a matching call is still pending.
  const scratch = ephemeral && tools.length === 0;
  if (!scratch) {
    const result = input.find(item => item.type === "function_call_output" && waiting(item.call_id));
    if (result?.type === "function_call_output") {
      const output = parts(result.output);
      for (const item of input.slice(input.indexOf(result) + 1)) {
        if (item.type === "message") output.push(...parts(item.content));
      }
      return { kind: "result" as const, tools, callId: result.call_id, output, history };
    }
  }
  return { kind: "task" as const, scratch, tools, model, effort: reasoning?.effort, history, instructions,
    prompt: (offset: number, boundReplay: boolean) =>
      render(input.slice(offset), offset ? undefined : instructions, boundReplay && !scratch) };
}

function render(input: z.infer<typeof inputItem>[], instructions: string | undefined, boundReplay: boolean) {
  const lead: Part[] = instructions ? [{ type: "text", text: instructions }] : [];
  let latestUser = -1;
  const items = input.map((item, index): Part[] => {
    if (item.type === "message") {
      if (item.role === "user") latestUser = index;
      const blocks = parts(item.content);
      if (input.length > 1) blocks.unshift({ type: "text", text: `${item.role}:\n` });
      return blocks;
    }
    if (item.type === "function_call") return [{ type: "text", text: `${item.name}(${item.arguments})` }];
    if (item.type === "function_call_output") return [
      { type: "text", text: `Tool result ${item.call_id}:\n` }, ...parts(item.output),
    ];
    return [];
  });
  if (!boundReplay || !items.length) return lead.concat(items.flat());
  return keepRecent(lead, items, latestUser);
}

// agy clips the tail of a large ACP prompt. Leave room below its observed
// 192,001-byte cut for the envelope it adds; count text, not inline image data.
const agyReplayBytes = 160 * 1024;
const omitted: Part = { type: "text", text: "[Some earlier conversation history was omitted to fit this prompt.]\n" };

function textBytes(parts: Part[]) {
  return parts.reduce((bytes, part) => bytes + (part.type === "text" ? Buffer.byteLength(part.text) + 2 : 0), 0);
}

function keepRecent(lead: Part[], items: Part[][], latestUser: number): Part[] {
  const sizes = items.map(textBytes);
  const available = agyReplayBytes - textBytes(lead);
  if (sizes.reduce((sum, bytes) => sum + bytes, 0) <= available) return lead.concat(items.flat());

  // The last item may be a new tool result on a recovered turn. Keep it
  // alongside the latest user message even if there is a gap between them.
  const last = items.length - 1;
  const keep = new Set([last]);
  if (latestUser >= 0) keep.add(latestUser);
  let remaining = available - textBytes([omitted]);
  for (const index of keep) remaining -= sizes[index];
  if (remaining < 0) throw new Error("The current agy input and instructions exceed the ACP replay budget");
  for (let index = last - 1; index >= 0; index--) {
    if (keep.has(index)) continue;
    if (sizes[index] > remaining) break;
    keep.add(index);
    remaining -= sizes[index];
  }
  return lead.concat(omitted, items.filter((_, index) => keep.has(index)).flat());
}

function tokenUsage(usage: Usage) {
  return {
    total_tokens: usage.totalTokens,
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
  let sequence = 0;
  function event(type: string, fields: object) {
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`);
  }
  const base = { id: `resp_${crypto.randomUUID()}`, object: "response", created_at: Math.floor(Date.now() / 1000) };
  const message = { type: "message", role: "assistant", id: `msg_${crypto.randomUUID()}` };
  const position = { item_id: message.id, output_index: 0, content_index: 0 };
  const part = { type: "output_text", text: "", annotations: [], logprobs: [] };
  const output: object[] = [];
  event("response.created", { response: { ...base, status: "in_progress", output } });

  function finishMessage(status: "completed" | "incomplete") {
    if (!part.text) return;
    event("response.output_text.done", { ...position, text: part.text, logprobs: [] });
    event("response.content_part.done", { ...position, part });
    const item = { ...message, status, content: [part] };
    output.push(item);
    event("response.output_item.done", { output_index: 0, item });
  }
  function end(usage?: Usage, error?: Error) {
    const status = error ? "failed" : "completed";
    event(`response.${status}`, { response: {
      ...base, status, output, usage: usage && tokenUsage(usage),
      error: error ? { code: "server_error", message: error.message } : null,
    } });
    response.end("data: [DONE]\n\n");
  }
  return {
    text(delta: string) {
      if (!delta) return;
      if (!part.text) {
        event("response.output_item.added", { output_index: 0, item: { ...message, status: "in_progress", content: [] } });
        event("response.content_part.added", { ...position, part });
      }
      part.text += delta;
      event("response.output_text.delta", { ...position, delta, logprobs: [] });
    },
    finish(usage?: Usage, error?: Error) {
      if (!part.text.trim()) error ??= new Error("ACP returned no text");
      finishMessage(error ? "incomplete" : "completed");
      end(usage, error);
    },
    call(name: string, args: object, call_id: string, usage?: Usage) {
      finishMessage("completed");
      const output_index = output.length;
      const item = { type: "function_call", name, call_id, id: `fc_${crypto.randomUUID()}` };
      const serialized = JSON.stringify(args);
      event("response.output_item.added", { output_index, item: { ...item, status: "in_progress", arguments: "" } });
      event("response.function_call_arguments.delta", { output_index, item_id: item.id, delta: serialized });
      event("response.function_call_arguments.done", { output_index, item_id: item.id, arguments: serialized, name });
      const completed = { ...item, status: "completed", arguments: serialized };
      output.push(completed);
      event("response.output_item.done", { output_index, item: completed });
      end(usage);
    },
  };
}
