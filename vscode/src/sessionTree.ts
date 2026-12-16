import * as vscode from "vscode";
import { readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileDecorations, sessionRoot } from "./changes";
import type { Entry, Sessions, SessionRef } from "./sessions";
import type { Note, ReviewQueue } from "./review";

type Project = { kind: "project"; folder: vscode.WorkspaceFolder; sessions: Row[] };
type Row = Omit<Entry, "kind"> & { kind: "session"; parent?: Project };
type Review = { kind: "review"; session: Row; notes: Note[] };
type FileNode = {
  kind: "directory" | "file";
  parent: Row | FileNode;
  session: Row;
  path: string;
  status?: string;
  decorations: Map<string, string>;
};
type Node = Project | Row | Review | FileNode | { kind: "empty"; parent: Project } | Note;

function age(timestamp: string) {
  const minutes = Math.floor((Date.now() - Date.parse(timestamp)) / 60000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

export class SessionTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changes.event;
  private readonly view = vscode.window.createTreeView("polytoken.sessions", { treeDataProvider: this });
  private readonly subscriptions: vscode.Disposable[];
  private readonly rows = new Map<string, Row>();
  private readonly directories = new Map<string, string>();
  private readonly expandedFolders = new Set<string>();
  private active?: string;
  private grouped = false;

  get visible() { return this.view.visible; }

  constructor(private readonly sessions: Sessions, private readonly review: ReviewQueue) {
    this.subscriptions = [
      sessions.onDidChangeTreeData(() => this.changes.fire(undefined)),
      review.onDidChangeTreeData(() => this.changes.fire(undefined)),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("polytoken.groupSessionsByProject")) this.changes.fire(undefined);
      }),
      this.view.onDidChangeVisibility(({ visible }) => {
        if (visible) void this.expandActive();
      }),
      this.view.onDidExpandElement(({ element }) => this.rememberFolder(element, true)),
      this.view.onDidCollapseElement(({ element }) => this.rememberFolder(element, false)),
    ];
  }

  private rememberFolder(node: Node, expanded: boolean) {
    if (!("kind" in node) || node.kind !== "directory") return;
    const id = this.fileId(node);
    if (expanded) this.expandedFolders.add(id);
    else this.expandedFolders.delete(id);
  }

  private fileId(node: FileNode) {
    return JSON.stringify([node.session.sessionId, node.path]);
  }

  dispose() {
    this.subscriptions.forEach(item => item.dispose());
    this.view.dispose();
    this.changes.dispose();
  }

  focus(ref: SessionRef) {
    if (this.active === ref.sessionId) return;
    this.active = ref.sessionId;
    this.review.focus(ref);
    void this.expandActive();
  }

  private async expandActive() {
    const row = this.active && this.rows.get(this.active);
    if (row && this.view.visible) {
      try {
        await this.view.reveal(row, { expand: true, focus: false, select: true });
      } catch {
        // A session list refresh can replace the row during reveal.
      }
    }
  }

  directory(id: string, path: string, refresh = false) {
    if (!refresh && this.directories.get(id) === path) return;
    this.directories.set(id, path);
    const row = this.rows.get(id);
    if (row) this.changes.fire(row);
  }

  getParent(node: Node) {
    if (!("kind" in node)) return undefined;
    if (node.kind === "review") return node.session;
    return "parent" in node ? node.parent : undefined;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      const entries = await this.sessions.getChildren();
      this.grouped = vscode.workspace.getConfiguration("polytoken").get<boolean>("groupSessionsByProject", false);
      const projects = (vscode.workspace.workspaceFolders ?? []).map<Project>(folder => ({ kind: "project", folder, sessions: [] }));
      this.rows.clear();
      for (const entry of entries) {
        const parent = this.grouped ? projects.find(p => p.folder.uri.fsPath === entry.projectPath) : undefined;
        const row: Row = { ...entry, kind: "session", parent };
        parent?.sessions.push(row);
        this.rows.set(row.sessionId, row);
      }
      return this.grouped ? projects : [...this.rows.values()];
    }
    if (!("kind" in node)) return [];
    if (node.kind === "project") return node.sessions.length ? node.sessions : [{ kind: "empty", parent: node }];
    if (node.kind === "review") return node.notes;
    if (node.kind !== "directory" && node.kind !== "session") return [];
    const session = node.kind === "session" ? node : node.session;
    const result: Node[] = [];
    if (node.kind === "session") {
      const notes = this.review.getChildren(session);
      if (notes.length) result.push({ kind: "review", session, notes });
    }
    const path = node.kind === "session"
      ? await sessionRoot(session.projectPath, this.directories.get(session.sessionId))
      : node.path;
    if (await realpath(path).catch(() => undefined) !== path) return result;
    const [entries, decorations] = await Promise.all([
      readdir(path, { withFileTypes: true }),
      node.kind === "session" ? fileDecorations(path) : node.decorations,
    ]);
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === ".jj" || !(entry.isFile() || entry.isDirectory())) continue;
      const file = join(path, entry.name);
      result.push({ kind: entry.isDirectory() ? "directory" : "file", path: file, parent: node,
        session, decorations, status: decorations.get(file) });
    }
    return result;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const { Expanded, Collapsed, None } = vscode.TreeItemCollapsibleState;
    if (!("kind" in node)) return this.review.getTreeItem(node);
    if (node.kind === "project") {
      const item = new vscode.TreeItem(node.folder.name, Expanded);
      item.id = `project:${node.folder.uri}`;
      item.tooltip = node.folder.uri.fsPath;
      return item;
    }
    if (node.kind === "empty") return new vscode.TreeItem("No sessions yet");
    if (node.kind === "session") {
      const active = node.sessionId === this.active;
      const item = new vscode.TreeItem(node.label, active ? Expanded : Collapsed);
      // Give automatic expansion a separate identity so it doesn't leave every
      // previously visited session expanded when the active tab changes.
      item.id = `${active ? "active" : "session"}:${node.sessionId}`;
      item.contextValue = "polytoken.session";
      const project = !this.grouped && (vscode.workspace.workspaceFolders?.length ?? 0) > 1
        ? basename(node.projectPath) : undefined;
      item.description = [project, age(node.updatedAt)].filter(Boolean).join(" · ");
      item.tooltip = `${node.description}\n${this.directories.get(node.sessionId) ?? node.projectPath}`;
      item.iconPath = new vscode.ThemeIcon(active ? "comment-discussion" : node.live ? "vm-running" : "history");
      item.command = { command: "polytoken.openSession", title: "Open", arguments: [
        { projectPath: node.projectPath, sessionId: node.sessionId },
      ] };
      return item;
    }
    if (node.kind === "review") {
      const item = new vscode.TreeItem("Pending Review", Expanded);
      item.id = `review:${node.session.sessionId}`;
      item.description = String(node.notes.length);
      item.contextValue = "polytoken.review";
      item.iconPath = new vscode.ThemeIcon("comment");
      return item;
    }
    const folder = node.kind === "directory";
    const id = this.fileId(node);
    const item = new vscode.TreeItem(basename(node.path), !folder ? None : this.expandedFolders.has(id) ? Expanded : Collapsed);
    item.id = id;
    item.resourceUri = vscode.Uri.file(node.path);
    item.iconPath = folder ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    item.description = node.status;
    if (!folder) item.command = { command: "vscode.open", title: "Open file",
      arguments: [item.resourceUri, { viewColumn: vscode.ViewColumn.Beside, preview: true }] };
    return item;
  }
}
