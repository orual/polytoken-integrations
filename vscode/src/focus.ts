import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

interface GitApi {
  getRepository(uri: vscode.Uri): { rootUri: vscode.Uri } | null;
  openRepository(uri: vscode.Uri): Promise<unknown>;
}

interface GitExtension {
  enabled: boolean;
  getAPI(version: 1): GitApi;
}

function contains(root: string, child: string): boolean {
  const path = relative(root, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function repository(directory: string): Promise<{ root: string; common: string } | undefined> {
  try {
    const options = { cwd: directory, timeout: 5000, maxBuffer: 1024 * 1024 };
    const [root, common] = await Promise.all([
      exec("git", ["rev-parse", "--show-toplevel"], options),
      exec("git", ["rev-parse", "--git-common-dir"], options),
    ]);
    return {
      root: await realpath(root.stdout.trim()),
      common: await realpath(resolve(directory, common.stdout.trim())),
    };
  } catch {
    return undefined;
  }
}

async function linkedRoot(project: string, directory: string): Promise<string | undefined> {
  const [base, candidate] = await Promise.all([repository(project), repository(directory)]);
  if (!base || !candidate || base.common !== candidate.common || !contains(candidate.root, directory)) return;
  // A .git pointer in an unrelated directory can claim our common dir.
  // Require the original repository to list the candidate as a worktree.
  const { stdout } = await exec("git", ["worktree", "list", "--porcelain", "-z"], { cwd: project, timeout: 5000 });
  if (stdout.split("\0").includes(`worktree ${candidate.root}`)) return candidate.root;
}

export class WorkspaceFocus implements vscode.Disposable {
  constructor(private readonly sessionTreeVisible = () => false) {}

  private target?: { project: string; directory: string };
  private generation = 0;
  private adding = false;
  private revealAfterAdd?: number;
  private disposed = false;
  private readonly foldersChanged = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    this.adding = false;
    const reveal = this.revealAfterAdd === this.generation;
    this.revealAfterAdd = undefined;
    if (this.target && (reveal || this.mode() === "follow")) void this.apply(this.generation, reveal);
  });

  private mode() {
    return vscode.workspace.getConfiguration("polytoken").get<string>("workspaceFocus");
  }

  async focus(projectPath: string, directory: string): Promise<void> {
    if (this.disposed) return;
    if (this.target?.project === projectPath && this.target.directory === directory) return;
    this.target = { project: projectPath, directory };
    const generation = ++this.generation;
    if (this.mode() === "follow") await this.apply(generation, false);
  }

  clear(): void {
    this.target = undefined;
    this.generation++;
  }

  async reveal(projectPath: string, directory: string) {
    this.target = { project: projectPath, directory };
    await this.apply(++this.generation, true);
  }

  async suggest(): Promise<void> {
    if (this.mode() === "off") {
      void vscode.window.showInformationMessage("Enable the Workspace Focus setting to follow agent directories.");
      return;
    }
    if (!this.target) {
      void vscode.window.showInformationMessage("Polytoken: No active agent directory to follow.");
      return;
    }
    await this.apply(this.generation, true);
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.foldersChanged.dispose();
  }

  private current(generation: number): boolean {
    return !this.disposed && this.generation === generation;
  }

  private async apply(generation: number, explicit: boolean): Promise<void> {
    const target = this.target;
    if (!target || !this.current(generation)) return;
    try {
      if (!isAbsolute(target.project) || !isAbsolute(target.directory)) throw new Error("Agent directory must be an absolute path.");
      const [project, directory] = await Promise.all([realpath(target.project), realpath(target.directory)]);
      if (!(await stat(directory)).isDirectory()) throw new Error("Agent path is not a directory.");
      const folders = vscode.workspace.workspaceFolders ?? [];
      const roots = await Promise.all(folders.filter(folder => folder.uri.scheme === "file")
        .map(async folder => realpath(folder.uri.fsPath).catch(() => "")));
      if (!this.current(generation)) return;
      if (!roots.some(root => root && contains(root, project))) {
        if (explicit) void vscode.window.showWarningMessage("Polytoken: The session project is not in this workspace.");
        return;
      }

      let folder = directory;
      let related = contains(project, directory);
      if (!related) {
        const linked = await linkedRoot(project, directory);
        if (!this.current(generation)) return;
        related = linked !== undefined;
        if (linked) folder = linked;
      }
      const inWorkspace = roots.some(root => root && contains(root, directory));
      if (!inWorkspace) {
        if (!explicit && (!related || vscode.workspace.workspaceFile?.scheme !== "untitled")) return;
        if (explicit) {
          const details = [
            related ? "" : "This directory is outside the session project.",
            vscode.workspace.workspaceFile ? "" : "Creating a multi-folder workspace restarts the VS Code extension host.",
          ].filter(Boolean).join(" ");
          const choice = await vscode.window.showWarningMessage(
            `Add ${folder} to the current workspace?`,
            { modal: true, detail: details || undefined }, "Add Folder",
          );
          if (choice !== "Add Folder" || !this.current(generation)) return;
        }
        if (this.adding || !this.current(generation)) return;
        const currentFolders = vscode.workspace.workspaceFolders ?? [];
        if (!currentFolders.length) return;
        if (!explicit && (this.mode() !== "follow" || vscode.workspace.workspaceFile?.scheme !== "untitled")) return;
        this.adding = true;
        this.revealAfterAdd = explicit ? generation : undefined;
        if (!vscode.workspace.updateWorkspaceFolders(currentFolders.length, 0, { uri: vscode.Uri.file(folder) })) {
          this.adding = false;
          this.revealAfterAdd = undefined;
          throw new Error("VS Code could not add the workspace folder.");
        }
        return;
      }
      if (!related && !explicit) return;
      const uri = vscode.Uri.file(directory);
      const extension = vscode.extensions.getExtension<GitExtension>("vscode.git");
      try {
        const git = extension && (extension.isActive ? extension.exports : await extension.activate());
        if (git?.enabled && this.current(generation)) {
          const api = git.getAPI(1);
          const repo = await repository(directory);
          if (repo && this.current(generation) && roots.some(root => root && contains(root, repo.root)) &&
              api.getRepository(uri)?.rootUri.fsPath !== repo.root) {
            await api.openRepository(vscode.Uri.file(repo.root));
          }
        }
      } catch {
        // Git is optional; Explorer still works when it is unavailable.
      }
      if (this.current(generation) && (explicit || !this.sessionTreeVisible())) {
        await vscode.commands.executeCommand("revealInExplorer", uri);
      }
    } catch (error) {
      if (explicit && this.current(generation)) void vscode.window.showWarningMessage(`Polytoken: ${error}`);
    }
  }
}
