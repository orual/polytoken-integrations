import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import type { IncomingMessage, ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import type { ToolRelay } from "./relay.mjs";

export async function serveTools(
  req: IncomingMessage, res: ServerResponse, catalog: ToolRelay["catalog"], relay?: ToolRelay,
) {
  if (req.method !== "POST") return res.writeHead(405).end();
  const server = new Server({ name: "polytoken", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", () => ({ tools: relay?.catalog ?? catalog }));
  server.setRequestHandler("tools/call", async ({ params }) => {
    try {
      if (!relay) throw new Error("No active Polytoken turn");
      return { content: await relay.call(params.name, params.arguments ?? {}) };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error) }] };
    }
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const request = new Request(`http://127.0.0.1${req.url}`, { method: "POST", headers, body: new Uint8Array(await buffer(req)) });
    const result = await transport.handleRequest(request);
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(Buffer.from(await result.arrayBuffer()));
  } finally {
    await server.close();
  }
}
