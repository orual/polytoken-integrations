#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { basename } from "node:path";
import { z } from "zod";
import { antigravity, bridgeToken, claude, configuredAgents, modelConfig, startBridge } from "./acp.mjs";

const config = process.argv[2] === "--config";
const [command, ...args] = process.argv.slice(config ? 3 : 2);
const cwd = process.cwd();
async function launchers() {
  if (!command) return configuredAgents(cwd);
  const name = basename(command).replace(/\.exe$/i, "");
  if (name === "agy" && args[0] === "acp") return [await antigravity(cwd, command, args)];
  if (name === "claude-agent-acp") return [claude(cwd, command, args)];
  return [{ kind: "agy" as const, command, args, cwd }];
}
const agents = await launchers();

// A parent process can supply the same interactive decisions as a terminal.
const reply = z.object({ id: z.string(), answer: z.union([z.string(), z.boolean(), z.null()]) });
function askParent(question: object, signal?: AbortSignal) {
  const id = crypto.randomUUID();
  return new Promise<string | boolean | null>((resolve, reject) => {
    function done(value: string | boolean | null) {
      process.off("message", receive);
      signal?.removeEventListener("abort", cancel);
      resolve(value);
    }
    function receive(message: unknown) {
      const parsed = reply.safeParse(message);
      if (parsed.success && parsed.data.id === id) done(parsed.data.answer);
    }
    const cancel = () => done(null);
    signal?.throwIfAborted();
    process.on("message", receive);
    signal?.addEventListener("abort", cancel, { once: true });
    process.send!({ id, ...question }, error => {
      if (error) {
        reject(error);
        cancel();
      }
    });
  });
}

if (config) {
  const template = await readFile(new URL("../config.yaml", import.meta.url), "utf8");
  process.stdout.write(await modelConfig(agents, template));
} else {
  let token = await bridgeToken();
  if (!token && process.send) {
    const answer = await askParent({ type: "token" });
    if (typeof answer !== "string") process.exit(0);
    token = answer;
  }
  let prompts = Promise.resolve();
  const bridge = await startBridge({
    agents, token: token ?? "", sessionWorkspaces: process.env.POLYTOKEN_ACP_SESSION_WORKSPACES === "1",
    approve(tool, signal) {
      if (process.send) return askParent({ type: "permission", tool }, signal).then(answer => answer === true);
      const answer = prompts.then(async () => {
        if (!process.stdin.isTTY || signal.aborted) return false;
        const terminal = createInterface({ input: process.stdin, output: process.stderr });
        try {
          console.error(JSON.stringify(tool, null, 2));
          const reply = await terminal.question("Allow this native ACP action once? [y/N] ", { signal });
          return /^y(es)?$/i.test(reply.trim());
        } finally {
          terminal.close();
        }
      });
      prompts = answer.then(() => {}, () => {});
      return answer;
    },
  });
  console.error(`Serving ${agents.map(agent => agent.command).join(", ")} at http://127.0.0.1:8743/v1 in ${cwd}.`);
  if (process.send) {
    process.once("disconnect", bridge.dispose);
    process.send({ type: "ready" });
  } else {
    if (!process.stdin.isTTY) console.error("No terminal attached; native ACP permission requests will be declined.");
    process.once("SIGINT", bridge.dispose);
    process.once("SIGTERM", bridge.dispose);
  }
}
