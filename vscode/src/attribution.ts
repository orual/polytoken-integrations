import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { SessionSnapshot, ToolEntry } from "./protocol";
import type { MonitorJob } from "./monitor";
import { excerpt } from "./selection";
import type { Conversation } from "./conversation";
import { native, type SessionRef } from "./sessions";

interface Edit extends SessionRef {
  callId: string;
  worker?: string;
  title: string;
  model?: string;
  timestamp?: string;
  lines: number[];
}

const command = "polytoken.showAttribution";
const discuss = "polytoken.discussAttribution";
const enabled = () => vscode.workspace.getConfiguration("polytoken").get<boolean>("agentAttribution", true);
const title = (edit: Edit) => (edit.title || edit.sessionId).replace(/\s+/g, " ");
const label = (edit: Edit) => [title(edit).slice(0, 48), edit.worker].filter(Boolean).join(" · ");
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function editTime(edit: Edit) {
  const time = edit.timestamp ? Date.parse(edit.timestamp) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

function timestamp(edit: Edit) {
  const time = editTime(edit);
  return time === undefined ? undefined : dateTime.format(time);
}

function parents(hits: Edit[]) {
  const sessions = new Map<string, Edit>();
  for (const edit of hits) {
    const key = JSON.stringify([edit.projectPath, edit.sessionId]);
    if (!sessions.has(key)) sessions.set(key, edit);
  }
  return Array.from(sessions.values());
}

export class Attribution implements vscode.Disposable {
  private readonly db: string;
  private readonly decoration = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor("editorCodeLens.foreground"), margin: "0 0 0 2em" },
  });
  private readonly subscriptions: vscode.Disposable[];
  private editor?: vscode.TextEditor;
  private matches: Edit[] = [];
  private generation = 0;
  private timer?: NodeJS.Timeout;
  private writes = Promise.resolve();
  private readonly indexed = new Map<string, Map<string | undefined, string>>();
  private disposed = false;

  constructor(private readonly storage: string,
    private readonly open: (target: SessionRef) => Promise<Pick<Conversation, "attach" | "revealEdit"> | undefined>) {
    this.db = join(storage, "attribution.sqlite");
    this.subscriptions = [
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      vscode.window.onDidChangeWindowState(state => { if (state.focused) this.refresh(); }),
      vscode.window.onDidChangeTextEditorSelection(event => {
        if (event.textEditor === this.editor) this.render();
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document === this.editor?.document && event.contentChanges.length) this.refresh();
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("polytoken.agentAttribution")) this.refresh();
      }),
      vscode.commands.registerCommand(command, () => this.show()),
      vscode.commands.registerCommand(discuss, () => this.discuss()),
    ];
    this.refresh();
  }

  get enabled() { return enabled(); }

  index(project: string, session: SessionSnapshot, workers: string[]) {
    this.write(project, session, { parent: workers }, session.messages);
  }

  indexWorker(project: string, session: SessionSnapshot, job: MonitorJob, calls: ToolEntry[]) {
    if (job.subagentHandle) this.write(project, session, { worker: job.subagentHandle }, calls, job.model);
  }

  private write(project: string, session: SessionSnapshot, author: { parent: string[] } | { worker: string },
    rows: SessionSnapshot["messages"], model?: string) {
    if (!enabled()) return;
    const edits = rows.flatMap(row => {
      if (row.kind !== "tool" || !row.editCallId || !row.diff || row.status !== "Completed") return [];
      const file = row.diff.files[0];
      if (!file || !isAbsolute(file.path)) return [];
      return [{ path: file.path, callId: row.editCallId, model: row.model ?? model, timestamp: row.timestamp,
        additions: file.lines.flatMap(line => line.kind === "added" ? [line.text] : []) }];
    });
    const payload = JSON.stringify(edits);
    const scope = JSON.stringify(author);
    const key = JSON.stringify([project, session.id]);
    const worker = "worker" in author ? author.worker : undefined;
    const authors = this.indexed.get(key) ?? new Map<string | undefined, string>();
    const digest = createHash("sha256").update(JSON.stringify(session.title)).update(scope).update(payload).digest("hex");
    if (authors.get(worker) === digest) return;
    if ("parent" in author) {
      const retained = new Set(author.parent);
      for (const handle of authors.keys()) if (handle && !retained.has(handle)) authors.delete(handle);
    }
    authors.set(worker, digest);
    this.indexed.set(key, authors);
    // Keep snapshot order even when a rewind arrives during a slow write.
    this.writes = this.writes.then(async () => {
      await mkdir(this.storage, { recursive: true, mode: 0o700 });
      await native.indexEdits(this.db, project, session.id, session.title, scope, payload);
      if (this.matches.some(hit => hit.sessionId === session.id) ||
          edits.some(edit => edit.path === this.editor?.document.uri.fsPath)) this.refresh();
    }).catch(error => {
      authors.delete(worker);
      console.warn("Polytoken: could not index edits", error);
    });
  }

  private refresh() {
    if (this.disposed) return;
    clearTimeout(this.timer);
    const generation = ++this.generation;
    this.editor?.setDecorations(this.decoration, []);
    this.matches = [];
    const editor = this.editor = vscode.window.activeTextEditor;
    if (!editor || !enabled()) return;
    const doc = editor.document;
    if (!["file", "vscode-remote"].includes(doc.uri.scheme)) return;
    if (doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 2 * 1024 * 1024) return;
    this.timer = setTimeout(async () => {
      try {
        const result = await native.matchEdits(this.db, doc.uri.fsPath, doc.getText());
        if (generation !== this.generation) return;
        const hits: Edit[] = JSON.parse(result);
        // Linked worktrees can live outside the open workspace. Match their
        // actual paths, never the same relative filename in the main checkout.
        this.matches = vscode.workspace.getWorkspaceFolder(doc.uri) ? hits :
          hits.filter(hit => vscode.workspace.workspaceFolders?.some(folder => folder.uri.fsPath === hit.projectPath));
        // ISO strings with different offsets don't sort chronologically in SQLite.
        this.matches.sort((a, b) => (editTime(b) ?? -Infinity) - (editTime(a) ?? -Infinity));
        this.render();
      } catch (error) {
        console.warn("Polytoken: could not match edits", error);
      }
    }, 150);
  }

  private selection() {
    const range = this.editor?.selection;
    if (!range) return [];
    const last = range.end.line - Number(!range.isEmpty && range.end.character === 0);
    return this.matches.filter(edit => edit.lines.some(line => line >= range.start.line && line <= last));
  }

  private render() {
    const editor = this.editor;
    if (!editor) return;
    const hits = this.selection();
    if (!hits.length) return editor.setDecorations(this.decoration, []);
    const hover = new vscode.MarkdownString();
    const sessions = parents(hits);
    hover.isTrusted = { enabledCommands: [command, discuss] };
    const action = sessions.length > 1 ? "Choose conversation" : hits.some(hit => hit.worker) ? "Discuss in parent" : "Discuss in session";
    const view = hits.length > 1 ? `Browse ${hits.length} edits` : hits[0].worker ? "View subagent edit" : "View edit";
    hover.appendMarkdown(`[${action}](command:${discuss})  ·  [${view}](command:${command})\n\n`);
    for (const edit of hits.slice(0, 5)) {
      hover.appendText([title(edit), edit.worker, edit.model, timestamp(edit)]
        .filter(Boolean).join(" · ")).appendMarkdown("\n\n");
    }
    const line = editor.document.lineAt(editor.selection.start.line);
    const summary = sessions.length > 1 ? `${sessions.length} sessions · ${hits.length} edits` :
      hits.length === 1 ? label(hits[0]) : `${title(hits[0]).slice(0, 48)} · ${hits.length} edits`;
    const latest = editTime(hits[0]);
    const when = latest === undefined ? "" : ` · ${hits.length > 1 ? "latest " : ""}${date.format(latest)}`;
    editor.setDecorations(this.decoration, [{ range: line.range, hoverMessage: hover,
      renderOptions: { after: { contentText: `Polytoken · ${summary}${when}` } } }]);
  }

  private async show() {
    const hits = this.selection();
    if (!hits.length) return vscode.window.showInformationMessage("No matching Polytoken edits for this selection.");
    const edit = hits.length === 1 ? hits[0] : (await vscode.window.showQuickPick(hits.map(edit => ({
      label: label(edit), description: edit.model, detail: [edit.sessionId, timestamp(edit)].filter(Boolean).join(" · "), edit,
    })), { title: "Matching Polytoken edits" }))?.edit;
    if (!edit) return;
    const conversation = await this.open({ projectPath: edit.projectPath, sessionId: edit.sessionId });
    conversation?.revealEdit(edit.callId, edit.worker);
  }

  private async discuss() {
    const editor = this.editor;
    const sessions = parents(this.selection());
    if (!editor || !sessions.length) return vscode.window.showInformationMessage("No matching Polytoken edits for this selection.");
    const part = excerpt(editor.document, editor.selection, vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.fsPath);
    const target = sessions.length === 1 ? sessions[0] : (await vscode.window.showQuickPick(sessions.map(edit => ({
      label: title(edit), description: edit.sessionId, detail: edit.projectPath, edit,
    })), { title: "Add selection to conversation draft" }))?.edit;
    if (!target) return;
    const conversation = await this.open({ projectPath: target.projectPath, sessionId: target.sessionId });
    await conversation?.attach(part);
  }

  dispose() {
    this.disposed = true;
    this.generation++;
    clearTimeout(this.timer);
    this.decoration.dispose();
    this.subscriptions.forEach(subscription => subscription.dispose());
  }
}
