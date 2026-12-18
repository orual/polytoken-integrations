import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { record, transcript, type EditEntry } from "./protocol";
import type { DiffFile, DiffLine } from "./diff";
import type { ChangedFile, ChangesOverview } from "./monitor";

const exec = promisify(execFile);
const maxFiles = 40;
const maxLines = 80;
const maxText = 500;
export const editTools = new Set(["file_write", "file_delete", "file_edit_search_replace", "file_edit_hashline", "patch_edit"]);

function add(files: Map<string, ChangedFile>, path: string, preview: DiffFile) {
  let file = files.get(path);
  if (!file) {
    file = { path, added: 0, removed: 0, previews: [] };
    files.set(path, file);
  }
  file.added += preview.lines.filter(line => line.kind === "added").length;
  file.removed += preview.lines.filter(line => line.kind === "removed").length;
  if (file.previews.length < 5) file.previews.push({
    path,
    lines: preview.lines.slice(0, maxLines).map(line => ({ ...line, text: line.text.slice(0, maxText) })),
  });
}

/** Summarises successful edit tools as their results arrive, across page boundaries. */
export class ToolChanges {
  private readonly pending = new Map<string, { block: Record<string, unknown>; cwd?: string; timestamp?: string }>();
  private readonly files = new Map<string, ChangedFile>();
  readonly calls: EditEntry[] = [];

  accept(item: unknown, cwd?: string) {
    if (!record(item)) return;
    if (item.type === "assistant" && Array.isArray(item.blocks)) {
      for (const block of item.blocks) {
        if (record(block) && block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string" &&
            (editTools.has(block.name) || block.name === "shell_exec")) {
          this.pending.set(block.id, { block, cwd, timestamp: typeof item.emitted_at === "string" ? item.emitted_at : undefined });
        }
      }
    }
    const results: unknown[] = item.type === "tool_result" ? (Array.isArray(item.results) ? item.results : [item]) :
      item.type === "assistant" && Array.isArray(item.blocks) ? item.blocks.filter(b => record(b) && b.type === "tool_result") : [];
    for (const result of results) {
      if (!record(result)) continue;
      const id = result.call_id ?? result.tool_use_id;
      if (typeof id !== "string") continue;
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      if (result.is_error === true) continue;
      const tool = transcript([{ type: "assistant", blocks: [pending.block], emitted_at: pending.timestamp },
        { type: "tool_result", ...result }])[0];
      if (tool?.kind === "shell" && tool.editCallId) {
        this.calls.push({ ...tool, cwd: pending.cwd });
      }
      if (tool?.kind !== "tool") continue;
      if (tool.editCallId && tool.diff) this.calls.push(tool);
      const previews = tool.diff?.files ?? tool.locations.map(location => ({ path: location.path, lines: [] }));
      for (const preview of previews) {
        if (!isAbsolute(preview.path) && !pending.cwd) continue;
        const path = resolve(pending.cwd ?? "/", preview.path);
        add(this.files, path, preview);
      }
    }
    if (item?.type === "turn_outcome_v1" && item.outcome !== "completed") this.pending.clear();
  }

  totals() {
    let added = 0;
    let removed = 0;
    for (const file of this.files.values()) {
      added += file.added;
      removed += file.removed;
    }
    return { added, removed };
  }

  snapshot(): ChangesOverview["tool"] {
    return { files: Array.from(this.files.values(), file => ({ ...file, previews: [...file.previews] })) };
  }
}

async function git(cwd: string, args: string[], maxBuffer = 1024 * 1024): Promise<string> {
  const result = await exec("git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", ...args], {
    cwd, timeout: 5000, maxBuffer, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_EXTERNAL_DIFF: "", GIT_PAGER: "cat" },
  });
  return result.stdout;
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Follow only explicit renames inside this checkout. In particular, do not
// attribute a copy, or a file in a sibling worktree with the same contents.
export async function previousPath(root: string, path: string): Promise<string | undefined> {
  if (!inside(root, path)) return;
  const missing = (source: string) => lstat(source).then(() => false, error => error.code === "ENOENT");
  try {
    const rows = await jj(root, "--ignore-working-copy", "diff", "-T",
      'if(status_char == "R", json(source.path().absolute()) ++ "\\t" ++ json(target.path().absolute()) ++ "\\n")');
    for (const row of rows.split("\n").filter(Boolean)) {
      const [from, to] = row.split("\t").map(field => JSON.parse(field));
      if (to === path && inside(root, from) && await missing(from)) return from;
    }
  } catch { /* Not a jj workspace. */ }
  try {
    const top = (await git(root, ["rev-parse", "--show-toplevel"])).trimEnd();
    const options = ["--name-status", "-z", "--no-ext-diff", "--no-textconv", "--find-renames"];
    for (const args of [["diff", ...options, "--diff-filter=R", "HEAD", "--"],
      ["log", "-1", "--format=", "--follow", ...options, "--", relative(root, path)]]) {
      const fields = (await git(root, args)).split("\0");
      for (let i = 0; i + 2 < fields.length; i += 3) {
        if (!/^R\d+$/.test(fields[i]) || resolve(top, fields[i + 2]) !== path) continue;
        const from = resolve(top, fields[i + 1]);
        if (inside(root, from) && await missing(from)) return from;
      }
    }
  } catch { /* Unversioned files still support editor rename events. */ }
}

async function linkedWorkspace(projectDir: string, launchDir: string) {
  const [projectRootRaw, rootRaw, projectCommonRaw, commonRaw] = await Promise.all([
    git(projectDir, ["rev-parse", "--show-toplevel"]), git(launchDir, ["rev-parse", "--show-toplevel"]),
    git(projectDir, ["rev-parse", "--git-common-dir"]), git(launchDir, ["rev-parse", "--git-common-dir"]),
  ]);
  const [projectRoot, root, projectCommon, common] = await Promise.all([
    realpath(projectRootRaw.trim()), realpath(rootRaw.trim()),
    realpath(resolve(projectDir, projectCommonRaw.trim())), realpath(resolve(launchDir, commonRaw.trim())),
  ]);
  if (root === projectRoot || common !== projectCommon || !inside(root, launchDir)) return;
  if ((await gitRoots(projectDir)).includes(root)) return root;
}

async function gitStats(cwd: string, base: string) {
  const stats = await git(cwd, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, "--"]);
  let added = 0;
  let removed = 0;
  const paths: string[] = [];
  for (const match of stats.matchAll(/(\d+|-)\t(\d+|-)\t([^\0]+)\0/g)) {
    added += Number(match[1]) || 0;
    removed += Number(match[2]) || 0;
    paths.push(match[3]);
  }
  return { totals: { added, removed }, paths };
}

async function jj(cwd: string, ...args: string[]) {
  const { stdout } = await exec("jj", ["--color", "never", "--no-pager", ...args],
    { cwd, timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

async function gitRoots(project: string) {
  const rows = await git(project, ["worktree", "list", "--porcelain", "-z"]);
  return rows.split("\0").filter(row => row.startsWith("worktree ")).map(row => row.slice(9));
}

async function jjRoots(project: string): Promise<string[]> {
  const roots = await jj(project, "--ignore-working-copy", "workspace", "list", "-T", 'json(root) ++ "\\n"');
  return roots.trim().split("\n").map(line => JSON.parse(line)).filter(root => typeof root === "string");
}

export async function linkedRoots(project: string) {
  const [gitPaths, jjPaths] = await Promise.all([gitRoots(project).catch(() => []), jjRoots(project).catch(() => [])]);
  const paths = [...new Set([...gitPaths, ...jjPaths])].filter(path => isAbsolute(path) && !inside(path, project));
  const existing = await Promise.all(paths.map(path => realpath(path).catch(() => undefined)));
  return paths.filter((path, i) => existing[i] === path);
}

async function linkedJj(project: string, cwd: string) {
  const registered = await jjRoots(project);
  const root = (await jj(cwd, "--ignore-working-copy", "root")).trim();
  if (registered.includes(root) && inside(root, cwd) && !inside(root, project)) return root;
}

export async function sessionRoot(project: string, directory?: string) {
  const root = await realpath(project);
  if (!directory || !isAbsolute(directory)) return root;
  const cwd = await realpath(directory).catch(() => root);
  if (cwd === root) return root;
  return await linkedJj(root, cwd).catch(() => undefined)
    ?? await linkedWorkspace(root, cwd).catch(() => undefined)
    ?? root;
}

/** Sidebar reads reuse the latest jj snapshot; expanding folders never takes one. */
export async function fileDecorations(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  try {
    const rows = await jj(root, "--ignore-working-copy", "diff", "-T", 'status_char ++ json(path.absolute()) ++ "\\n"');
    for (const row of rows.split("\n").filter(Boolean)) result.set(JSON.parse(row.slice(1)), row[0]);
  } catch {
    const rows = await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])
      .catch(() => "");
    for (const row of rows.split("\0").filter(Boolean)) {
      const status = row.slice(0, 2).trim();
      result.set(resolve(root, row.slice(3)), status === "??" ? "U" : status);
    }
  }
  return result;
}

function bookmark(name: string) {
  const remote = name.match(/^(.+)@([^@/]+)$/);
  if (remote) return `remote_bookmarks(exact:${JSON.stringify(remote[1])}, exact:${JSON.stringify(remote[2])})`;
  if (name.startsWith("origin/")) return `remote_bookmarks(exact:${JSON.stringify(name.slice(7))}, exact:"origin")`;
  return `bookmarks(exact:${JSON.stringify(name)})`;
}

const pendingStats = new Map<string, Promise<string>>();

async function jjStats(root: string, args: string[]) {
  const key = JSON.stringify([root, ...args]);
  let request = pendingStats.get(key);
  if (!request) {
    request = jj(root, "diff", ...args, "--stat").finally(() => pendingStats.delete(key));
    pendingStats.set(key, request);
  }
  const stats = await request;
  const match = /, (\d+) insertions?\(\+\), (\d+) deletions?\(-\)$/.exec(stats.trim());
  if (!match) throw new Error("Invalid jj diff statistics");
  return { added: Number(match[1]), removed: Number(match[2]) };
}

async function gitRef(cwd: string, name: string) {
  return (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`])).trim();
}

async function gitFork(project: string, root: string, trunk: string) {
  const names = trunk === "auto" ? ["origin/HEAD", "origin/main", "origin/master", "main", "master"] : [trunk];
  for (const name of names) {
    const commit = await gitRef(root, name).catch(() => undefined);
    if (commit) return { base: name, revision: (await git(root, ["merge-base", "HEAD", commit])).trim() };
  }
  if (trunk !== "auto") throw new Error("Unknown trunk");
  const parent = await gitRef(project, "HEAD");
  return { base: "project HEAD", revision: (await git(root, ["merge-base", "HEAD", parent])).trim() };
}

export async function diffTotals(project: string, directory: string, kind: string, comparison = "current") {
  try {
    const [base, cwd] = await Promise.all([realpath(project), realpath(directory)]);
    if (kind === "jj") {
      if (!inside(base, cwd) && !await linkedJj(base, cwd)) return;
      return await jjStats(cwd, comparison === "current" ? ["-r", "@"] : ["--from", bookmark(comparison)]);
    }
    if (kind !== "git" || (!inside(base, cwd) && !await linkedWorkspace(base, cwd))) return;
    const revision = comparison === "current" ? await gitRef(cwd, "HEAD").catch(() => "--cached") : await gitRef(cwd, comparison);
    return (await gitStats(cwd, revision)).totals;
  } catch {
    // Missing tools and large diffs should not block the session.
    return;
  }
}

function preview(patch?: string): DiffLine[] {
  if (patch === undefined) return [{ kind: "hunk", text: "Preview unavailable or too large" }];
  const rows = patch.split("\n");
  const start = rows.findIndex(line => line.startsWith("@@"));
  if (start < 0) return [{ kind: "hunk", text: "Binary or metadata change" }];
  return rows.slice(start).filter(line => /^(@@|[+ -])/.test(line)).map(line => ({
    kind: line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "context",
    text: line.startsWith("@@") ? line : line.slice(1),
  }));
}

async function workspaceDiff(project: string, cwd: string, trunk: string, previews: boolean) {
  const jjRoot = await linkedJj(project, cwd).catch(() => undefined);
  if (jjRoot) {
    const target = trunk === "auto"
      ? 'coalesce(trunk() ~ root(), bookmarks(exact:"main"), bookmarks(exact:"master"), root())'
      : `exactly(${bookmark(trunk)}, 1)`;
    const args = ["--from", `fork_point(@ | ${target})`, "--to", "@"];
    const totals = await jjStats(jjRoot, args);
    const names = previews ? await jj(jjRoot, "--ignore-working-copy", "diff", ...args, "-T", 'json(path) ++ "\\n"') : "";
    const paths: string[] = names.split("\n").filter(Boolean).map(line => JSON.parse(line));
    return {
      root: jjRoot, base: trunk === "auto" ? "trunk" : trunk, totals, paths,
      patch: (name: string) => jj(jjRoot, "--ignore-working-copy", "diff", ...args, "--git", `root-file:${JSON.stringify(name)}`),
    };
  }
  const root = await linkedWorkspace(project, cwd);
  if (!root) return;
  const { base, revision } = await gitFork(project, root, trunk);
  const { totals, paths } = await gitStats(root, revision);
  const untracked = previews ? (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean) : [];
  return {
    root, base, totals, paths: paths.concat(untracked),
    patch: (name: string) => git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
      revision, "--", name], 256 * 1024),
    untracked: new Set(untracked),
  };
}

/** Only inspect a distinct workspace registered by the session project. */
export async function workspaceChanges(project: string, launch: string, trunk = "auto", previews = true): Promise<ChangesOverview["workspace"]> {
  if (!isAbsolute(project) || !isAbsolute(launch)) return;
  try {
    const [projectDir, launchDir] = await Promise.all([realpath(project), realpath(launch)]);
    const diff = await workspaceDiff(projectDir, launchDir, trunk, previews);
    if (!diff) return;
    const { root, base, totals, paths } = diff;
    const files = new Map<string, ChangedFile>();
    for (const name of previews ? paths.slice(0, maxFiles) : []) {
      const path = resolve(root, name);
      if (!inside(root, path)) continue;
      const lines: DiffLine[] = diff.untracked?.has(name)
        ? [{ kind: "hunk", text: "Untracked file (content not shown)" }]
        : preview(await diff.patch(name).catch(() => undefined));
      add(files, path, { path, lines });
    }
    return { root, base, totals, files: Array.from(files.values()), truncated: paths.length > maxFiles };
  } catch {
    return;
  }
}
