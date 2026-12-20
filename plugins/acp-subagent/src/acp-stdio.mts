import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const url = process.env.POLYTOKEN_TOOLS_URL;
if (!url) throw new Error("Missing Polytoken tool endpoint");
const transport = new StdioServerTransport();
transport.onmessage = async message => {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(message),
    });
    if (!response.ok) throw new Error(`Polytoken tools returned HTTP ${response.status}`);
    if (response.status !== 202) await transport.send(await response.json());
  } catch (error) {
    if ("id" in message && message.id != null) {
      await transport.send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: String(error) } });
    }
  }
};
await transport.start();
