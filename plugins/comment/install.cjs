const { execFile } = require("node:child_process");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { promisify } = require("node:util");
const publisher = require("./publisher.json");

const run = promisify(execFile);
const filename = "comment.signed.pt-plugin";

async function download(version) {
  const url = `https://github.com/orual/polytoken-integrations/releases/download/vscode-v${version}/${filename}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Cannot download ${url} (HTTP ${response.status}). Choose a signed CI artifact instead.`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error("Plugin download exceeds 16 MiB.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function install(version, project, localFile, replace = false) {
  // Verify and install the same private copy, even for a user-selected file.
  const dir = await mkdtemp(join(tmpdir(), "polytoken-comment-"));
  try {
    const file = join(dir, filename);
    const bytes = localFile ? await readFile(localFile) : await download(version);
    await writeFile(file, bytes, { mode: 0o600 });
    const { stdout } = await run("polytoken", ["plugin-dev", "verify", "--require-signature", file], { timeout: 30000 });
    const verified = /^PASS: signature verified \(digest \S+\) signer=(\S+) issuer=(\S+)$/m.exec(stdout);
    if (!stdout.startsWith(`manifest: name=${publisher.plugin_name} version=`) ||
        !verified || verified[1] !== publisher.identity || new URL(verified[2]).href !== new URL(publisher.issuer).href) {
      throw new Error("Expected the comment plugin signed by the official VSIX workflow on main.");
    }
    const args = ["plugin-dev", "install", "--project", resolve(project)];
    if (replace) args.push("--force");
    const result = await run("polytoken", [...args, file], { timeout: 30000 });
    return result.stdout.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

module.exports = { install };

if (require.main === module) {
  const [version, ...args] = process.argv.slice(2);
  const replace = args[0] === "--replace";
  if (replace) args.shift();
  if (!args.length || args.length > 2 || args[0].startsWith("-")) {
    console.error("Usage: polytoken-install-comment [--replace] PROJECT [SIGNED_PACKAGE]");
    process.exitCode = args[0] === "--help" ? 0 : 2;
  } else {
    install(version, args[0], args[1], replace).then(console.log).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
