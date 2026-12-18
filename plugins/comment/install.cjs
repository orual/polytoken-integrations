const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { promisify } = require("node:util");
const publisher = require("./publisher.json");

const run = promisify(execFile);

async function download(version, filename) {
  const url = `https://github.com/orual/polytoken-integrations/releases/download/vscode-v${version}/${filename}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Cannot download ${url} (HTTP ${response.status}). Choose a local package instead.`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error("Plugin download exceeds 16 MiB.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function install(version, project, localFile, replace = false, unsignedSha256, cli = "polytoken") {
  const unsigned = unsignedSha256 !== undefined;
  if (unsigned && (!/^[a-f0-9]{64}$/.test(unsignedSha256) ||
      (publisher.unsignedSha256 && publisher.unsignedSha256 !== unsignedSha256))) {
    throw new Error("Expected the unsigned comment plugin checksum for this release.");
  }
  const filename = unsigned ? "comment.pt-plugin" : "comment.signed.pt-plugin";
  // Verify and install the same private copy, even for a user-selected file.
  const dir = await mkdtemp(join(tmpdir(), "polytoken-comment-"));
  try {
    const file = join(dir, filename);
    const bytes = localFile ? await readFile(localFile) : await download(version, filename);
    if (unsigned && createHash("sha256").update(bytes).digest("hex") !== unsignedSha256) {
      throw new Error("Comment plugin checksum mismatch. Nothing installed.");
    }
    await writeFile(file, bytes, { mode: 0o600 });
    const verify = ["plugin-dev", "verify"];
    if (!unsigned) verify.push("--require-signature");
    const { stdout } = await run(cli, [...verify, file], { timeout: 30000 });
    if (!stdout.startsWith(`manifest: name=${publisher.plugin_name} version=`)) {
      throw new Error("Expected the comment plugin.");
    }
    const verified = /^PASS: signature verified \(digest \S+\) signer=(\S+) issuer=(\S+)$/m.exec(stdout);
    if (unsigned) {
      if (!/^sections: capabilities=0 tools=1 /m.test(stdout) ||
          !/^PASS: package is structurally valid and unsigned /m.test(stdout)) {
        throw new Error("Expected an unsigned comment plugin with one tool and zero host capabilities.");
      }
    } else if (!verified || verified[1] !== publisher.identity || new URL(verified[2]).href !== new URL(publisher.issuer).href) {
      throw new Error("Expected the comment plugin signed by the official VSIX workflow on main.");
    }
    const args = ["plugin-dev", "install", "--project", resolve(project)];
    if (replace) args.push("--force");
    const result = await run(cli, [...args, file], { timeout: 30000 });
    return result.stdout.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

module.exports = { install, unsignedSha256: publisher.unsignedSha256 };

if (require.main === module) {
  const [version, ...args] = process.argv.slice(2);
  const replace = args[0] === "--replace";
  if (replace) args.shift();
  const unsigned = args[0] === "--unsigned-sha256";
  const checksum = unsigned ? args.splice(0, 2)[1] : undefined;
  if (!args.length || args.length > 2 || args[0].startsWith("-")) {
    console.error("Usage: polytoken-install-comment [--replace] [--unsigned-sha256 HEX] PROJECT [PACKAGE]");
    process.exitCode = args[0] === "--help" ? 0 : 2;
  } else {
    if (unsigned) console.error("Unsigned plugin: a checksum does not authenticate the publisher. Enabling allow_unsigned_local affects ALL projects for this user on this host. Approve only the expected zero-capability comment plugin.");
    install(version, args[0], args[1], replace, checksum).then(console.log).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
