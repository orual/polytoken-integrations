import * as vscode from "vscode";
import { readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileDecorations, linkedRoots, sessionRoot } from "../changes";
import { native, type Entry, type Sessions, type SessionRef } from "../sessions";
import type { Note, ReviewQueue } from "../review";
import { indicators, SidebarActivity } from "./sidebarActivity";

type Project = { kind: "project"; folder: Pick<vscode.WorkspaceFolder, "name" | "uri">; sessions: Row[]; explorers: Explorer[] };
type Section = { kind: "older" | "starred"; parent?: Project; sessions: Row[] };
type Row = Omit<Entry, "kind"> & { kind: "session"; parent?: Project | Section };
type Review = { kind: "review"; session: Row; notes: Note[] };
type Explorer = { kind: "explorer"; parent: Project; path: string; linked: boolean };
type FileNode = {
  kind: "directory" | "file";
  parent: Row | Explorer | FileNode;
  root: Row | Explorer;
  path: string;
  status?: string;
  decorations: Map<string, string>;
};
type Node = Project | Section | Row | Review | FileNode | Explorer | Note;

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
  readonly activity = new SidebarActivity((id, value) => {
    const row = this.rows.get(id);
    if (row) this.changes.fire(row);
    this.view.badge = value ? { value, tooltip: `${value} unread Polytoken session${value === 1 ? "" : "s"}` } : undefined;
  });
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
        this.activity.show(visible);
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
    const root = node.root;
    return root.kind === "session" ? JSON.stringify([root.sessionId, node.path])
      : JSON.stringify(["files", root.parent.folder.uri.fsPath, root.path, node.path]);
  }

  dispose() {
    this.activity.dispose();
    this.subscriptions.forEach(item => item.dispose());
    this.view.dispose();
    this.changes.dispose();
  }

  focus(ref: SessionRef) {
    this.activity.markRead(ref.sessionId);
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

  private sessionRows(rows: Iterable<Row>, parent?: Project): Node[] {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const older: Section = { kind: "older", parent, sessions: [] };
    const visible: Node[] = [];
    for (const row of rows) {
      const hidden = !row.live && row.sessionId !== this.active && Date.parse(row.updatedAt) < cutoff;
      row.parent = hidden ? older : parent;
      if (hidden) older.sessions.push(row);
      else visible.push(row);
    }
    if (older.sessions.length) visible.push(older);
    return visible;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      const missing = !await native.cliPath();
      await vscode.commands.executeCommand("setContext", "polytoken.cliMissing", missing);
      if (missing) {
        this.rows.clear();
        this.activity.show(this.visible, []);
        return [];
      }
      const entries = await this.sessions.getChildren();
      this.grouped = vscode.workspace.getConfiguration("polytoken").get<boolean>("groupSessionsByProject", false);
      const projects: Project[] = [];
      const byPath = new Map<string, Project>();
      if (this.grouped) for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const project: Project = { kind: "project", folder, sessions: [], explorers: [] };
        byPath.set(folder.uri.fsPath, project);
        projects.push(project);
      }
      const starred: Section = { kind: "starred", sessions: [] };
      const ungrouped: Row[] = [];
      this.rows.clear();
      for (const entry of entries) {
        let parent: Project | Section | undefined = entry.starred ? starred : byPath.get(entry.projectPath);
        if (!parent && this.grouped) {
          parent = { kind: "project", folder: { name: basename(entry.projectPath), uri: vscode.Uri.file(entry.projectPath) }, sessions: [], explorers: [] };
          projects.push(parent);
          byPath.set(entry.projectPath, parent);
        }
        const row: Row = { ...entry, kind: "session", parent };
        (parent?.sessions ?? ungrouped).push(row);
        this.rows.set(row.sessionId, row);
      }
      this.activity.show(this.visible, entries.filter(row => row.live && this.sessions.canBrowse(row)));
      const first = starred.sessions.length ? [starred] : [];
      if (!this.grouped) return [...first, ...this.sessionRows(ungrouped)];
      const paths = await Promise.all(projects.map(async parent => {
        const project = parent.folder.uri.fsPath;
        if (!this.sessions.inWorkspace(project) && !parent.sessions.some(row => this.sessions.canBrowse(row))) return;
        return realpath(project).catch(() => undefined);
      }));
      const links = await Promise.all(paths.map(path => path ? linkedRoots(path) : []));
      // Assign shared worktrees in sidebar order, independent of discovery or expansion order.
      const shown = new Set(paths);
      projects.forEach((parent, i) => {
        const path = paths[i];
        if (!path) return;
        parent.explorers.push({ kind: "explorer", parent, path, linked: false });
        for (const linked of links[i]) {
          if (shown.has(linked)) continue;
          shown.add(linked);
          parent.explorers.push({ kind: "explorer", parent, path: linked, linked: true });
        }
      });
      return [...first, ...projects];
    }
    if (!("kind" in node)) return [];
    if (node.kind === "project") return [...node.explorers, ...this.sessionRows(node.sessions, node)];
    if ("sessions" in node) return node.sessions;
    if (node.kind === "review") return node.notes;
    if (node.kind === "file") return [];
    const root = "root" in node ? node.root : node;
    if (root.kind === "session" && !this.sessions.canBrowse(root)) return [];
    const result: Node[] = [];
    if (node.kind === "session") {
      const notes = this.review.getChildren(node);
      if (notes.length) result.push({ kind: "review", session: node, notes });
    }
    const path = node.kind === "session"
      ? await sessionRoot(node.projectPath, this.directories.get(node.sessionId))
      : node.path;
    if (node.kind === "explorer" && node.linked && await sessionRoot(node.parent.folder.uri.fsPath, path) !== path) return [];
    if (await realpath(path).catch(() => undefined) !== path) return result;
    const [entries, decorations] = await Promise.all([
      readdir(path, { withFileTypes: true }),
      node.kind === "directory" ? node.decorations : fileDecorations(path),
    ]);
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === ".jj" || !(entry.isFile() || entry.isDirectory())) continue;
      const file = join(path, entry.name);
      result.push({ kind: entry.isDirectory() ? "directory" : "file", path: file, parent: node,
        root, decorations, status: decorations.get(file) });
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
    if ("sessions" in node) {
      const starred = node.kind === "starred";
      const label = starred ? "Starred" : `Older sessions (${node.sessions.length})`;
      const item = new vscode.TreeItem(label, starred ? Expanded : Collapsed);
      item.id = `${node.kind}:${node.parent?.folder.uri ?? "flat"}`;
      if (!starred) item.tooltip = "Inactive sessions last updated more than a week ago";
      return item;
    }
    if (node.kind === "explorer") {
      const item = new vscode.TreeItem(node.linked ? basename(node.path) : "Files", Collapsed);
      item.id = JSON.stringify(["explorer", node.parent.folder.uri.fsPath, node.path]);
      item.tooltip = node.path;
      item.iconPath = new vscode.ThemeIcon(node.linked ? "repo" : "files");
      return item;
    }
    if (node.kind === "session") {
      const active = node.live && node.sessionId === this.active;
      const browsable = this.sessions.canBrowse(node);
      const item = new vscode.TreeItem(node.label, !browsable ? None : active ? Expanded : Collapsed);
      // Give automatic expansion a separate identity so it doesn't leave every
      // previously visited session expanded when the active tab changes.
      item.id = `${active ? "active" : "session"}:${node.sessionId}`;
      item.contextValue = node.live ? "polytoken.liveSession" : "polytoken.session";
      if (node.starred) item.contextValue += ".starred";
      const project = (this.grouped ? node.starred : this.sessions.showAll || (vscode.workspace.workspaceFolders?.length ?? 0) > 1)
        ? basename(node.projectPath) : undefined;
      const { state, unread } = this.activity.get(node.sessionId);
      const label = state && indicators[state][0];
      const status = state === "idle" ? undefined : label;
      // Unassigned file notes can go to any session. Don't flag every row.
      const notes = browsable ? this.review.getChildren(node).filter(note => note.session).length : 0;
      const review = notes ? `${notes} pending review note${notes === 1 ? "" : "s"}` : undefined;
      item.description = [unread ? `● ${status ?? "Unread"}` : status, review, project, age(node.updatedAt)].filter(Boolean).join(" · ");
      item.tooltip = [unread ? "Unread" : "", label, review, node.description].filter(Boolean).join(" · ") +
        `\n${this.directories.get(node.sessionId) ?? node.projectPath}`;
      if (notes && (!state || state === "idle" || state === "working" || state === "completed")) {
        item.iconPath = new vscode.ThemeIcon("comment-discussion", new vscode.ThemeColor("notificationsWarningIcon.foreground"));
      } else if (state && state !== "idle") {
        item.iconPath = new vscode.ThemeIcon(indicators[state][1], new vscode.ThemeColor(indicators[state][2]));
      } else {
        item.iconPath = new vscode.ThemeIcon(active ? "comment-discussion" : node.live ? "vm-running" : "history");
      }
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
