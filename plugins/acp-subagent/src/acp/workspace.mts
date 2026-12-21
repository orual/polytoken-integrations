import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const sessionId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const conversation = /^pt-thread-[a-f0-9]{64}(?:\.([A-Za-z0-9_-]+:[A-Za-z0-9_-]+))?$/;

export function ephemeralConversation(session: string | undefined, thread: string | undefined): boolean {
  return session !== undefined && thread?.startsWith(`${session}.eph-`) === true;
}

export async function launchWorkspace(headers: IncomingHttpHeaders, signal: AbortSignal): Promise<string> {
  const session = headers["x-polytoken-session"];
  const thread = headers["x-polytoken-conversation"];
  if (typeof session !== "string" || !sessionId.test(session) || typeof thread !== "string") {
    throw new Error("Missing or invalid Polytoken session headers");
  }
  const match = conversation.exec(thread);
  if (!match && !ephemeralConversation(session, thread)) throw new Error("Invalid Polytoken conversation header");
  const handle = match?.[1];
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const directory = join(data, "polytoken", "sessions-v1", session);
  const deadline = Date.now() + 3000;
  do {
    signal.throwIfAborted();
    try {
      if (!handle) {
        const record = JSON.parse(await readFile(join(directory, "record.json"), "utf8"));
        if (record.session_id !== session || typeof record.project_path !== "string" || !isAbsolute(record.project_path)) {
          throw new Error("Invalid Polytoken session record");
        }
        return record.project_path;
      }
      const lines = createInterface({ input: createReadStream(join(directory, "log.jsonl"), { signal }), crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          let entry: { message?: { type?: string; handle?: string; launch?: { cwd?: unknown } } };
          try {
            entry = JSON.parse(line);
          } catch (error) {
            if (error instanceof SyntaxError) continue;
            throw error;
          }
          const message = entry.message;
          if (message?.type === "subagent_spawn_v2" && message.handle === handle) {
            if (typeof message.launch?.cwd !== "string" || !isAbsolute(message.launch.cwd)) {
              throw new Error("Invalid Polytoken subagent launch workspace");
            }
            return message.launch.cwd;
          }
        }
      } finally {
        lines.close();
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT") && !(error instanceof SyntaxError)) throw error;
    }
    await delay(50, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(`Polytoken launch workspace not found for ${session}${handle ? ` / ${handle}` : ""}`);
}
