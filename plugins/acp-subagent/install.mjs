#!/usr/bin/env node
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

async function install(project, cli, replace, agents = process.env.POLYTOKEN_ACP_AGENTS ?? "agy") {
  const dir = await mkdtemp(join(tmpdir(), "polytoken-acp-"));
  try {
    await cp(new URL("polytoken.plugin.json", import.meta.url), join(dir, "polytoken.plugin.json"));
    for (const agent of agents.split(",")) {
      if (!["agy", "claude"].includes(agent)) throw new Error(`Unknown ACP subagent: ${agent}`);
      const resource = `resources/subagents/${agent}.md`;
      await cp(new URL(resource, import.meta.url), join(dir, resource));
    }
    // Resource-only packages still need the eight-byte WebAssembly module header.
    await mkdir(join(dir, "dist"));
    await writeFile(join(dir, "dist/bundle.wasm"), Buffer.from("0061736d01000000", "hex"));
    const file = join(dir, "acp-subagent.pt-plugin");
    const run = promisify(execFile);
    await run(cli, ["plugin-dev", "pack", "--project", dir, "--out", file], { timeout: 30000 });
    await run(cli, ["plugin-dev", "verify", file], { timeout: 30000 });
    const args = ["plugin-dev", "install", "--project", resolve(project)];
    if (replace) args.push("--force");
    const result = await run(cli, [...args, file], { timeout: 30000 });
    return result.stdout.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const replace = process.argv[2] === "--replace";
if (process.argv.length !== (replace ? 4 : 3)) throw new Error("Usage: polytoken-install-acp-subagent [--replace] <project>");
console.log(await install(process.argv.at(-1), process.env.POLYTOKEN_CLI ?? "polytoken", replace));
