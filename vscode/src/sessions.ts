import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import type { Session, SessionInfo } from "../native";
import type { SessionId } from "./identity";
import { record } from "./protocol";
import { searchSessions } from "./sessions/search";

import { native } from "./addon";
export { native };

export async function resumeSession(projectPath: string, sessionId: SessionId, signal?: AbortSignal): Promise<Session> {
  const result = await native.attachSession(projectPath, sessionId);
  if (!("retryAfterMs" in result)) return result;
  await wait(result.retryAfterMs, undefined, { signal });
  const retry = await native.attachSession(projectPath, sessionId);
  if ("retryAfterMs" in retry) throw new Error("Daemon is still shutting down. Try again shortly.");
  return retry;
}

export interface SessionRef {
  projectPath: string;
  sessionId: SessionId;
}

export function workspace(projectPath: string): vscode.WorkspaceFolder {
  const folder = vscode.workspace.workspaceFolders?.find(f => f.uri.fsPath === projectPath);
  if (!folder) throw new Error("Open the session’s project in this workspace first.");
  return folder;
}

export async function chooseProject() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) throw new Error("Open a project folder to start Polytoken.");
  return folders.length === 1 ? folders[0] : vscode.window.showWorkspaceFolderPick();
}

export async function openTui(ref: SessionRef) {
  // The live registry reports TUI attachments; `sessions --all` omits them.
  const cli = await native.cliPath() ?? "polytoken";
  const { stdout } = await promisify(execFile)(cli, ["sessions", "--format", "json"]);
  const live: unknown = JSON.parse(stdout);
  if (!Array.isArray(live)) throw new Error("Invalid Polytoken session list");
  const attached = live.some((row: unknown, index) => {
    if (!record(row) || typeof row.session_id !== "string") {
      console.warn(`Polytoken: unreadable live session at index ${index}`);
      return false;
    }
    return row.session_id === ref.sessionId && row.attachment_state === "attached";
  });
  if (attached) {
    void vscode.window.showWarningMessage("A TUI is already attached to this session. Detach it in the other terminal, then try again.");
    return;
  }
  vscode.window.createTerminal({
    name: `Polytoken · ${ref.sessionId}`,
    cwd: vscode.Uri.file(ref.projectPath),
    shellPath: cli,
    shellArgs: ["continue", "--", ref.sessionId],
    location: vscode.TerminalLocation.Editor,
  }).show();
}

export type Entry = SessionRef & vscode.QuickPickItem & { live: boolean; starred: boolean; updatedAt: string };
type Edit = "star" | "unstar" | "rename";

export class Sessions {
  private readonly recent = new Map<string, SessionId>();
  private readonly approved = new Map<SessionId, string>();
  private readonly editing = new Set<SessionId>();
  private all = false;

  get showAll() { return this.all; }

  toggleScope() {
    this.all = !this.all;
    void vscode.commands.executeCommand("setContext", "polytoken.showAllSessions", this.all);
    this.refresh();
  }

  inWorkspace(project: string) {
    return vscode.workspace.workspaceFolders?.some(folder => folder.uri.fsPath === project) ?? false;
  }

  canBrowse(ref: SessionRef) {
    return this.inWorkspace(ref.projectPath) || this.approved.get(ref.sessionId) === ref.projectPath;
  }

  focused(ref: SessionRef) {
    this.recent.set(ref.projectPath, ref.sessionId);
  }

  private async picker(action: "open" | "destination" | "stop" | "export" | Edit, projectPath?: string): Promise<SessionRef | undefined> {
    const destination = action === "destination";
    const prompt = { open: "Choose a session", destination: "Choose a destination",
      star: "Choose a session to star", unstar: "Choose a session to unstar", rename: "Choose a session to rename",
      stop: "Choose a live session to stop", export: "Choose a session to export" }[action];
    const rank = (row: Entry) => (row.projectPath === projectPath ? 2 : 0) +
      Number(this.recent.get(row.projectPath) === row.sessionId);
    let all = this.all;
    for (;;) {
      const rows = (await this.getChildren(all)).filter(row => {
        if (action === "star") return !row.starred;
        if (action === "unstar") return row.starred;
        return action !== "stop" || row.live;
      });
      if (destination) rows.sort((a, b) => rank(b) - rank(a));
      const scope = { label: all ? "$(folder) Show workspace sessions only" : "$(globe) Show all sessions on this host", alwaysShow: true };
      const create = { label: "$(add) New Polytoken session", create: true };
      const selected = await vscode.window.showQuickPick([...rows, ...(destination ? [create] : []), scope], {
        title: `Polytoken · ${all ? "All sessions on this host" : "Workspace sessions"}`,
        matchOnDescription: true,
        placeHolder: `${prompt} · Type “show” to change scope`,
      });
      if (!selected) return;
      if ("create" in selected) {
        const folder = projectPath ? workspace(projectPath) : await chooseProject();
        if (!folder) return;
        const session = await native.createSession(folder.uri.fsPath);
        const sessionId = session.id;
        session.detach();
        this.refresh();
        return { projectPath: folder.uri.fsPath, sessionId };
      }
      if ("sessionId" in selected) return { sessionId: selected.sessionId, projectPath: selected.projectPath };
      all = !all;
    }
  }

  destination(projectPath?: string) {
    return this.picker("destination", projectPath);
  }

  async search() {
    const all = this.all;
    const title = `Search Polytoken · ${all ? "All sessions on this host" : "Workspace sessions"}`;
    const query = (await vscode.window.showInputBox({ title, placeHolder: "Find text in titles, prompts and replies" }))?.trim();
    if (!query) return;
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (_, token) => {
        const controller = new AbortController();
        const cancel = token.onCancellationRequested(() => controller.abort());
        try {
          const entries = await this.getChildren(all);
          const found = await searchSessions(entries, query, controller.signal);
          if (!token.isCancellationRequested) return found;
        } finally {
          cancel.dispose();
        }
      });
    if (!result) return;
    const { hits, skipped, limited } = result;
    const note = skipped ? ` · ${skipped} unavailable` : "";
    if (!hits.length) {
      void vscode.window.showInformationMessage(`No matching Polytoken sessions${note}.`);
      return;
    }
    const labels = { user: "You", assistant: "Agent", title: "Title" };
    const selected = await vscode.window.showQuickPick(hits.map(hit => ({
      label: hit.session.label, description: hit.session.description,
      detail: `${labels[hit.source]} · ${hit.preview}`, hit,
    })), { title: `${limited ? "First " : ""}${hits.length} ${hits.length === 1 ? "match" : "matches"} for “${query}”${note}`,
      placeHolder: "Filter results", matchOnDetail: true, matchOnDescription: true });
    if (selected) return { hit: selected.hit, query };
  }

  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;

  dispose() { this.changes.dispose(); }
  refresh() { this.changes.fire(); }

  async getChildren(all = this.all): Promise<Entry[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const list = async (folder?: vscode.WorkspaceFolder) => {
      const rows = await native.listSessions(folder?.uri.fsPath);
      return rows.map((row: SessionInfo) => ({
        projectPath: folder?.uri.fsPath ?? row.projectPath, sessionId: row.id,
        label: row.title || row.id, updatedAt: row.updatedAt, live: row.isLive, starred: row.starred,
        description: [row.starred ? "$(star-full)" : "", all ? row.projectPath : folders.length > 1 ? folder?.name : "", row.isLive ? "Live" : "History", row.id]
          .filter(Boolean).join(" · "),
      }));
    };
    const rows = all ? await list() : (await Promise.all(folders.map(list))).flat();
    return rows.sort((a, b) => Number(b.starred) - Number(a.starred) || Number(b.live) - Number(a.live));
  }

  private async managementTarget(action: "stop" | "export" | Edit, ref?: SessionRef) {
    const target = ref ?? await this.picker(action);
    if (!target) return;
    const row = (await native.listSessions(target.projectPath)).find(row => row.id === target.sessionId);
    if (!row) throw new Error("This session is no longer available in this project.");
    return row;
  }

  async edit(action: Edit, ref?: SessionRef) {
    const row = await this.managementTarget(action, ref);
    if (!row || this.editing.has(row.id)) return;
    this.editing.add(row.id);
    try {
      if (action !== "rename" && row.starred === (action === "star")) return;
      const title = action === "rename" ? await vscode.window.showInputBox({
        title: "Rename Polytoken session", value: row.title,
        prompt: "Leave blank to restore the automatic title.",
      }) : "";
      if (title === undefined || (action === "rename" && title === row.title)) return;
      if (!row.isLive) {
        const answer = await vscode.window.showWarningMessage(`Resume “${row.title}” to ${action} it?`, {
          modal: true, detail: `${row.projectPath}\n\nResuming can run project startup hooks. The session will stay running.`,
        }, "Resume");
        if (answer !== "Resume") return;
      }
      const session = row.isLive ? await native.reconnectSession(row.projectPath, row.id)
        : await resumeSession(row.projectPath, row.id);
      try {
        await session.command(action === "rename" ? "title" : "star-session", title.trim());
      } finally {
        session.detach();
      }
    } finally {
      this.editing.delete(row.id);
      this.refresh();
    }
  }

  async stop(ref: SessionRef | undefined, closeTab: (id: string) => void) {
    const row = await this.managementTarget("stop", ref);
    if (!row) return;
    if (!row.isLive) throw new Error("This session has already stopped.");
    const answer = await vscode.window.showWarningMessage(`Stop “${row.title}”?`, {
      modal: true,
      detail: `${row.projectPath}\n${row.id}\n\nStops the daemon for all clients, interrupts running work, and closes this tab (unsent drafts will be lost). Saved history is kept, though empty sessions may be discarded.`,
    }, "Stop Session");
    if (answer !== "Stop Session") return;
    await native.stopSession(row.projectPath, row.id);
    closeTab(row.id);
    // Let the panel detach first. The daemon drains jobs and streams before leaving the registry.
    for (const delay of [0, 100, 250, 500, 1000, 2000, 4000, 8000]) {
      if (delay) await wait(delay);
      if (!(await native.listSessions(row.projectPath)).some(item => item.id === row.id && item.isLive)) return;
    }
    void vscode.window.showInformationMessage(`Session ${row.id} is still shutting down. Refresh sessions to check its status.`);
  }

  async exportHtml(ref?: SessionRef) {
    const row = await this.managementTarget("export", ref);
    if (!row) return;
    const file = await vscode.window.showSaveDialog({
      title: `Export ${row.title} as HTML`,
      defaultUri: vscode.Uri.joinPath(vscode.Uri.file(homedir()), `polytoken-${row.id}.html`),
      filters: { HTML: ["html"] },
      saveLabel: "Export Session",
    });
    if (!file) return;
    if (file.scheme !== "file" || !file.fsPath.toLowerCase().endsWith(".html")) {
      throw new Error("Choose an .html file on the workspace host.");
    }
    await promisify(execFile)(await native.cliPath() ?? "polytoken", ["export-session", "--output-file", file.fsPath, "--force", "--", row.id]);
    void vscode.window.showInformationMessage(`Exported session to ${file.fsPath}`);
  }

  async pick(ref?: SessionRef) {
    const selected = ref ?? await this.picker("open");
    if (!selected) return;
    const { sessionId, projectPath } = selected;
    if (!sessionId || typeof sessionId !== "string" || typeof projectPath !== "string" || !isAbsolute(projectPath)) {
      throw new Error("Invalid Polytoken session.");
    }
    if (!this.canBrowse(selected)) {
      const registered = (await native.listSessions()).some(row => row.id === sessionId && row.projectPath === projectPath);
      if (!registered) throw new Error("This session is no longer available on this host.");
      const answer = await vscode.window.showWarningMessage("Open a session outside this workspace?", {
        modal: true, detail: `${projectPath}\n${sessionId}\n\nResuming can run this project's startup hooks. Only open projects you trust.`,
      }, "Open session");
      if (answer !== "Open session") return;
      this.approved.set(sessionId, projectPath);
    }
    return { sessionId, projectPath };
  }
}

interface DaemonEvent extends Record<string, unknown> {
  type: string;
  subagent_handle?: string | null;
}

function isEvent(value: unknown): value is DaemonEvent {
  return record(value) && typeof value.type === "string" &&
    (value.subagent_handle == null || typeof value.subagent_handle === "string");
}

export async function* events(session: Session, onUnreadable?: () => void) {
  let warned = false;
  while (true) {
    const envelope = await session.nextEvent();
    if (!envelope) break;
    const event = envelope.event;
    if (record(event) && event.type === "stream_discontinuity") break;
    if (!isEvent(event)) {
      if (!warned) {
        console.warn("Polytoken: unreadable daemon event; continuing the stream.");
        onUnreadable?.();
        warned = true;
      }
      continue;
    }
    yield event;
  }
  throw new Error("Lost the Polytoken event stream. Reopen the session to reconnect.");
}
