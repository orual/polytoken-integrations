import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, link, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

const base = "https://dl.polytoken.dev";

export function releaseFiles(platform: string, arch: string) {
  const os = platform === "darwin" ? "macos" : platform;
  if (!["macos", "linux"].includes(os) || !["x64", "arm64"].includes(arch)) {
    throw new Error(`Unsupported Polytoken host: ${platform}-${arch}`);
  }
  return { binary: `${os}-${arch === "x64" ? "amd64" : arch}/polytoken`, checksums: `SHA256SUMS.${os}` };
}

export async function installCli(destination: string, signal: AbortSignal, channel: "latest" | "stable" = "latest") {
  const files = releaseFiles(process.platform, process.arch);
  async function download(path: string) {
    const response = await fetch(`${base}/${path}`, { signal, redirect: "error" });
    if (!response.ok) throw new Error(`Downloading ${path} failed (HTTP ${response.status}).`);
    return response;
  }

  const metadata = await (await download("channels.json")).json();
  const version = metadata?.channels?.[channel];
  if (metadata?.product !== "polytoken" || metadata.schema !== 1 ||
      typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("Invalid Polytoken release metadata.");
  }
  const checksums = await (await download(`${version}/${files.checksums}`)).text();
  const expected = checksums.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .find(([, name]) => name === files.binary)?.[0];
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Missing checksum for ${files.binary}.`);

  const directory = dirname(destination);
  await mkdir(directory, { recursive: true });
  const temp = await mkdtemp(join(directory, ".polytoken-"));
  try {
    const file = join(temp, "polytoken");
    const response = await download(`${version}/${files.binary}`);
    if (!response.body) throw new Error("Empty Polytoken download.");
    const hash = createHash("sha256");
    await pipeline(response.body, async function* (chunks) {
      let size = 0;
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > 512 * 1024 * 1024) throw new Error("Polytoken download exceeds 512 MiB.");
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
    if (hash.digest("hex") !== expected) throw new Error("Polytoken checksum mismatch. Nothing installed.");
    await chmod(file, 0o755);
    signal.throwIfAborted();
    // Publish only the verified file, without replacing another install or a symlink.
    await link(file, destination);
    return version;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
