import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { SessionSnapshot } from "./protocol";
import { native, type SessionRef } from "./sessions";

interface Edit extends SessionRef {
  callId: string;
  title: string;
  model?: string;
  timestamp?: string;
  lines: number[];
}

const command = "polytoken.showAttribution";
const enabled = () => vscode.workspace.getConfiguration("polytoken").get<boolean>("agentAttribution", true);
const label = (edit: Edit) => (edit.title || edit.sessionId).replace(/\s+/g, " ").slice(0, 60);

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
  private readonly indexed = new Map<string, string>();
  private disposed = false;

  constructor(private readonly storage: string,
    private readonly open: (target: SessionRef, callId: string) => Promise<void>) {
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
    ];
    this.refresh();
  }

  index(project: string, session: SessionSnapshot) {
    if (!enabled()) return;
    const edits = session.messages.flatMap(row => {
      if (row.kind !== "tool" || !row.editCallId || !row.diff || row.status !== "Completed") return [];
      const file = row.diff.files[0];
      if (!file || !isAbsolute(file.path)) return [];
      return [{ path: file.path, callId: row.editCallId, model: row.model, timestamp: row.timestamp,
        additions: file.lines.flatMap(line => line.kind === "added" ? [line.text] : []) }];
    });
    const payload = JSON.stringify(edits);
    const key = JSON.stringify([project, session.id]);
    const digest = createHash("sha256").update(JSON.stringify(session.title)).update(payload).digest("hex");
    if (this.indexed.get(key) === digest) return;
    this.indexed.set(key, digest);
    // Keep snapshot order even when a rewind arrives during a slow write.
    this.writes = this.writes.then(async () => {
      await mkdir(this.storage, { recursive: true, mode: 0o700 });
      await native.indexEdits(this.db, project, session.id, session.title, payload);
      if (this.matches.some(hit => hit.sessionId === session.id) ||
          edits.some(edit => edit.path === this.editor?.document.uri.fsPath)) this.refresh();
    }).catch(error => {
      this.indexed.delete(key);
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
    if (!["file", "vscode-remote"].includes(doc.uri.scheme) || !vscode.workspace.getWorkspaceFolder(doc.uri)) return;
    if (doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 2 * 1024 * 1024) return;
    this.timer = setTimeout(async () => {
      try {
        const result = await native.matchEdits(this.db, doc.uri.fsPath, doc.getText());
        if (generation !== this.generation) return;
        this.matches = JSON.parse(result);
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
    hover.isTrusted = { enabledCommands: [command] };
    for (const edit of hits.slice(0, 5)) {
      hover.appendText([label(edit), edit.model, edit.timestamp && new Date(edit.timestamp).toLocaleString()]
        .filter(Boolean).join(" · ")).appendMarkdown("\n\n");
    }
    hover.appendMarkdown(`[${hits.length === 1 ? "Open edit" : `Browse ${hits.length} edits`}](command:${command})`);
    const line = editor.document.lineAt(editor.selection.start.line);
    const summary = hits.length === 1 ? label(hits[0]) : `${hits.length} matching edits`;
    editor.setDecorations(this.decoration, [{ range: line.range, hoverMessage: hover,
      renderOptions: { after: { contentText: `Polytoken · ${summary}` } } }]);
  }

  private async show() {
    const hits = this.selection();
    if (!hits.length) return vscode.window.showInformationMessage("No matching Polytoken edits for this selection.");
    const edit = hits.length === 1 ? hits[0] : (await vscode.window.showQuickPick(hits.map(edit => ({
      label: label(edit), description: edit.model, detail: `${edit.sessionId} · ${edit.timestamp ?? ""}`, edit,
    })), { title: "Matching Polytoken edits" }))?.edit;
    if (edit) await this.open({ projectPath: edit.projectPath, sessionId: edit.sessionId }, edit.callId);
  }

  dispose() {
    this.disposed = true;
    this.generation++;
    clearTimeout(this.timer);
    this.decoration.dispose();
    this.subscriptions.forEach(subscription => subscription.dispose());
  }
}
