import * as vscode from "vscode";
import type { Session, SessionInfo } from "../native";

export const native: typeof import("../native") = require("../native/polytoken.node");

export interface SessionRef {
  projectPath: string;
  sessionId: string;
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

export function openTui(ref: SessionRef) {
  vscode.window.createTerminal({
    name: `Polytoken · ${ref.sessionId}`,
    cwd: workspace(ref.projectPath).uri,
    shellPath: "polytoken",
    shellArgs: ["continue", "--", ref.sessionId],
    location: vscode.TerminalLocation.Editor,
  }).show();
}

export type Entry = SessionRef & vscode.QuickPickItem & { live: boolean; updatedAt: string };

export class Sessions {
  private readonly recent = new Map<string, string>();

  focused(ref: SessionRef) {
    this.recent.set(ref.projectPath, ref.sessionId);
  }

  async destination(projectPath?: string): Promise<SessionRef | undefined> {
    const rows = await this.getChildren();
    const rank = (row: Entry) => (row.projectPath === projectPath ? 2 : 0) +
      Number(this.recent.get(row.projectPath) === row.sessionId);
    rows.sort((a, b) => rank(b) - rank(a));
    const create = { label: "$(add) New Polytoken session", sessionId: "", projectPath: "" };
    const selected = await vscode.window.showQuickPick([...rows, create], {
      title: "Polytoken · Choose destination", matchOnDescription: true,
      placeHolder: "Select a conversation for this feedback",
    });
    if (!selected || selected.sessionId) return selected;
    const folder = projectPath ? workspace(projectPath) : await chooseProject();
    if (!folder) return;
    const session = await native.createSession(folder.uri.fsPath);
    const sessionId = session.id;
    session.detach();
    this.refresh();
    return { projectPath: folder.uri.fsPath, sessionId };
  }

  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;

  dispose() { this.changes.dispose(); }
  refresh() { this.changes.fire(); }

  async getChildren(): Promise<Entry[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const groups = await Promise.all(folders.map(async folder => {
      const projectPath = folder.uri.fsPath;
      const rows = await native.listSessions(projectPath);
      return rows.map((row: SessionInfo) => ({
        projectPath,
        sessionId: row.id,
        label: row.title || row.id,
        updatedAt: row.updatedAt,
        description: [folders.length > 1 ? folder.name : "", row.isLive ? "Live" : "History", row.id]
          .filter(Boolean).join(" · "),
        live: row.isLive,
      }));
    }));
    return groups.flat().sort((a, b) => Number(b.live) - Number(a.live));
  }

  async pick(ref?: SessionRef) {
    if (ref) {
      workspace(ref.projectPath);
      if (!ref.sessionId || typeof ref.sessionId !== "string") throw new Error("Invalid session ID.");
      return ref;
    }
    return vscode.window.showQuickPick(await this.getChildren(), {
      placeHolder: "Choose a Polytoken session",
      matchOnDescription: true,
    });
  }
}

export async function* events(session: Session) {
  while (true) {
    const data = await session.nextEvent();
    if (!data) break;
    const envelope = JSON.parse(data);
    if (envelope.session_id !== session.id || envelope.event?.type === "stream_discontinuity") break;
    yield envelope.event;
  }
  throw new Error("Lost the Polytoken event stream. Reopen the session to reconnect.");
}
