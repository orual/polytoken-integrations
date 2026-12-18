import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { SessionSnapshot, ToolEntry } from "./protocol";
import type { MonitorJob } from "./monitor";
import { excerpt } from "./selection";
import { AttributionDiff, attributionBase } from "./attributionDiff";
import type { DiffView } from "./diff";
import type { Conversation } from "./conversation";
import { native, type SessionRef, type Sessions } from "./sessions";
import { sessionDirectory } from "./sessionSearch";

interface AuthorIndex {
  digest: string;
  previews: Map<string, DiffView>;
}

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
const comment = "polytoken.commentAttribution";
const context = "polytoken.attributionContext";
const plan = "polytoken.attributionPlan";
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

// Polytoken's first six Crockford digits count seconds. A golden-angle turn
// separates consecutive seconds without a short repeating colour cycle.
const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
const goldenAngle = 180 * (3 - Math.sqrt(5));

export function sessionHue(id: string) {
  let seconds = 0;
  for (const char of id.slice(0, 6)) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return 0;
    seconds = seconds * 32 + digit;
  }
  // Bound the number of decoration types a window can create.
  return Math.round((seconds * goldenAngle % 360) / 15) * 15 % 360;
}

function sessionColour(id: string, theme: vscode.ColorThemeKind) {
  const hue = sessionHue(id);
  const light = theme === vscode.ColorThemeKind.Light || theme === vscode.ColorThemeKind.HighContrastLight;
  const highContrast = theme === vscode.ColorThemeKind.HighContrast || theme === vscode.ColorThemeKind.HighContrastLight;
  const brightness = highContrast ? (light ? 24 : 80) : (light ? 36 : 68);
  return `hsl(${hue}, ${highContrast ? 95 : 68}%, ${brightness}%)`;
}

function gutterIcon(colour: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect x="11" width="3" height="16" fill="${colour}"/></svg>`;
  return vscode.Uri.parse(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
}

export class Attribution implements vscode.Disposable {
  private readonly db: string;
  private readonly decoration = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor("editorCodeLens.foreground"), margin: "0 0 0 2em" },
  });
  private readonly subscriptions: vscode.Disposable[];
  private readonly marked = new WeakSet<vscode.TextDocument>();
  private readonly gutters = new Map<string, vscode.TextEditorDecorationType>();
  private gutterVisible = false;
  private editor?: vscode.TextEditor;
  private matches: Edit[] = [];
  private generation = 0;
  private hoverId = 0;
  private hoverRange?: vscode.Range;
  private timer?: NodeJS.Timeout;
  private scanTimer?: NodeJS.Timeout;
  private scanning = false;
  private rescan = false;
  private writes = Promise.resolve();
  private readonly indexed = new Map<string, Map<string | undefined, AuthorIndex>>();
  private scm?: AttributionDiff;
  private disposed = false;

  constructor(private readonly storage: string,
    private readonly open: (target: SessionRef) => Promise<Pick<Conversation, "attach" | "revealEdit"> | undefined>,
    private readonly annotate: (document: vscode.TextDocument, range: vscode.Range, target: SessionRef) => Promise<void>,
    private readonly current: (sessionId: string) => Pick<Conversation, "editContext" | "showPlan"> | undefined) {
    this.db = join(storage, "attribution.sqlite");
    this.subscriptions = [
      vscode.commands.registerCommand("polytoken.toggleAttribution", () => {
        const doc = this.editor?.document;
        if (!doc || !enabled()) return;
        if (!this.marked.delete(doc)) this.marked.add(doc);
        this.updateGutterVisibility();
        this.renderGutter();
      }),
      vscode.window.onDidChangeActiveColorTheme(() => {
        for (const type of this.gutters.values()) type.dispose();
        this.gutters.clear();
        this.renderGutter();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      vscode.window.onDidChangeWindowState(state => { if (state.focused) this.refresh(); }),
      vscode.window.onDidChangeTextEditorSelection(event => {
        if (event.textEditor === this.editor) this.render();
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document === this.editor?.document && event.contentChanges.length) this.refresh();
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("polytoken.agentAttribution") ||
            event.affectsConfiguration("scm.diffDecorations") ||
            event.affectsConfiguration("scm.diffDecorationsGutterAction")) this.refresh();
      }),
      vscode.commands.registerCommand("polytoken.commentChange", (uri, changes, index) =>
        this.discuss(this.changeRange(uri, changes, index), true)),
      vscode.commands.registerCommand("polytoken.viewChange", (uri, changes, index) =>
        this.show(this.changeRange(uri, changes, index))),
      vscode.commands.registerCommand(command, (id?: number) => this.show(this.range(id))),
      vscode.commands.registerCommand(discuss, (id?: number) => this.discuss(this.range(id))),
      vscode.commands.registerCommand(comment, (id: number) => this.discuss(this.range(id), true)),
      vscode.commands.registerCommand(context, (id: number) => this.show(this.range(id), true)),
      vscode.commands.registerCommand(plan, (id: number) => {
        const sessions = parents(this.hits(this.range(id)));
        if (sessions.length === 1) return this.current(sessions[0].sessionId)?.showPlan();
      }),
    ];
    this.refresh();
  }

  get enabled() { return enabled(); }

  watchHistory(sessions: Sessions) {
    const schedule = () => {
      clearTimeout(this.scanTimer);
      if (this.disposed || !enabled()) return;
      this.scanTimer = setTimeout(() => void this.scan(sessions), 500);
    };
    this.subscriptions.push(
      sessions.onDidChangeTreeData(schedule),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("polytoken.agentAttribution")) schedule();
      }),
    );
    schedule();
  }

  private async scan(sessions: Sessions) {
    if (this.scanning) {
      this.rescan = true;
      return;
    }
    this.scanning = true;
    let changed = false;
    try {
      if (!await native.cliPath()) return;
      const directory = sessionDirectory();
      await mkdir(this.storage, { recursive: true, mode: 0o700 });
      do {
        this.rescan = false;
        // The sidebar's “all sessions” mode is not permission to read other projects.
        const entries = await sessions.getChildren(false);
        for (const { projectPath, sessionId, label } of entries) {
          if (this.disposed || !enabled()) return;
          // Enqueue one session at a time so live writes can run between scans.
          this.writes = this.writes.then(async () => {
            if (this.disposed || !enabled() || !sessions.inWorkspace(projectPath) || this.current(sessionId)) return;
            if (await native.indexSavedEdits(this.db, directory, projectPath, sessionId, label)) changed = true;
          }).catch(error => {
            console.warn(`Polytoken: could not index saved session ${sessionId}`, error);
          });
          await this.writes;
        }
      } while (this.rescan);
    } catch (error) {
      console.warn("Polytoken: could not list saved sessions for attribution", error);
    } finally {
      this.scanning = false;
      if (changed) this.refresh();
    }
  }

  forget(project: string, sessionId: string) {
    this.indexed.delete(JSON.stringify([project, sessionId]));
    if (this.gutterVisible && !this.disposed) this.renderGutter();
  }

  index(project: string, session: SessionSnapshot, workers: string[]) {
    this.write(project, session, { parent: workers }, session.messages);
  }

  indexWorker(project: string, session: SessionSnapshot, job: MonitorJob, calls: ToolEntry[]) {
    if (job.subagentHandle) this.write(project, session, { worker: job.subagentHandle }, calls, job.model);
  }

  private write(project: string, session: SessionSnapshot, author: { parent: string[] } | { worker: string },
    rows: SessionSnapshot["messages"], model?: string) {
    if (!enabled()) return;
    const previews = new Map<string, DiffView>();
    const edits = rows.flatMap(row => {
      if (row.kind !== "tool" || !row.editCallId || !row.diff || row.status !== "Completed") return [];
      const file = row.diff.files[0];
      if (!file || !isAbsolute(file.path)) return [];
      previews.set(row.editCallId, row.diff);
      return [{ path: file.path, callId: row.editCallId, model: row.model ?? model, timestamp: row.timestamp,
        additions: file.lines.flatMap(line => line.kind === "added" ? [line.text] : []) }];
    });
    const payload = JSON.stringify(edits);
    const scope = JSON.stringify(author);
    const key = JSON.stringify([project, session.id]);
    const worker = "worker" in author ? author.worker : undefined;
    const authors = this.indexed.get(key) ?? new Map<string | undefined, AuthorIndex>();
    const digest = createHash("sha256").update(JSON.stringify(session.title)).update(scope).update(payload)
      .update(JSON.stringify([...previews.values()])).digest("hex");
    if (authors.get(worker)?.digest === digest) return;
    if ("parent" in author) {
      const retained = new Set(author.parent);
      for (const handle of authors.keys()) if (handle && !retained.has(handle)) authors.delete(handle);
    }
    authors.set(worker, { digest, previews });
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

  private updateGutterVisibility() {
    const visible = !!this.editor && this.marked.has(this.editor.document) && enabled();
    if (visible === this.gutterVisible) return;
    this.gutterVisible = visible;
    void vscode.commands.executeCommand("setContext", "polytoken.fileAttributionVisible", visible);
  }

  private refresh() {
    if (this.disposed) return;
    clearTimeout(this.timer);
    const generation = ++this.generation;
    this.hoverRange = undefined;
    this.editor?.setDecorations(this.decoration, []);
    if (this.editor && this.gutterVisible) {
      for (const type of this.gutters.values()) this.editor.setDecorations(type, []);
    }
    this.matches = [];
    const editor = this.editor = vscode.window.activeTextEditor;
    this.updateGutterVisibility();
    if (!this.gutterVisible || this.scm?.document !== editor?.document) this.clearDiff();
    if (!editor || !enabled()) return;
    const doc = editor.document;
    if (!["file", "vscode-remote"].includes(doc.uri.scheme)) return;
    if (doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 2 * 1024 * 1024) return this.clearDiff();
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
        if (this.gutterVisible) this.renderGutter();
        this.render();
      } catch (error) {
        if (generation === this.generation) this.clearDiff();
        console.warn("Polytoken: could not match edits", error);
      }
    }, 150);
  }

  private clearDiff() {
    this.scm?.dispose();
    this.scm = undefined;
  }

  private renderDiff(document: vscode.TextDocument) {
    if (!this.gutterVisible) return this.clearDiff();
    const config = vscode.workspace.getConfiguration("scm", document.uri);
    if (!["all", "gutter"].includes(config.get("diffDecorations", "all")) ||
        config.get<string>("diffDecorationsGutterAction") === "none") return this.clearDiff();
    const previews = this.matches.flatMap(edit => {
      const key = JSON.stringify([edit.projectPath, edit.sessionId]);
      const diff = this.indexed.get(key)?.get(edit.worker ?? undefined)?.previews.get(edit.callId);
      return diff?.files[0]?.path === document.uri.fsPath ? [{ ...edit, diff }] : [];
    });
    const base = previews.length && attributionBase(document.getText(), previews);
    if (!base) {
      this.clearDiff();
      return;
    }
    const sessions = parents(previews);
    const name = sessions.length === 1 ? `Polytoken · ${title(sessions[0]).slice(0, 48)}` : "Polytoken edits";
    if (this.scm?.label !== name || this.scm.document !== document) {
      this.clearDiff();
      this.scm = new AttributionDiff(document, name, base.text);
    } else this.scm.update(base.text);
    return base.covered;
  }

  private changeRange(uri: vscode.Uri, changes: { modifiedStartLineNumber: number; modifiedEndLineNumber: number }[], index: number) {
    const doc = this.scm?.document;
    const change = changes?.[index];
    if (!doc || doc.uri.toString() !== uri?.toString() || !change) return;
    const { modifiedStartLineNumber: start, modifiedEndLineNumber: end } = change;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > doc.lineCount) return;
    return new vscode.Range(doc.lineAt(start - 1).range.start, doc.lineAt(end - 1).range.end);
  }

  private renderGutter() {
    const editor = this.editor;
    if (!editor) return;
    const covered = this.renderDiff(editor.document);
    const groups = new Map<string, vscode.DecorationOptions[]>();
    if (this.gutterVisible) {
      // Matches are newest first. Keep older calls in the picker without
      // stacking multiple icons on one line.
      const seen = new Set<number>();
      const colours = new Map<string, string>();
      for (const edit of this.matches) {
        const colour = colours.get(edit.sessionId) ?? sessionColour(edit.sessionId, vscode.window.activeColorTheme.kind);
        colours.set(edit.sessionId, colour);
        const group = groups.get(colour) ?? [];
        groups.set(colour, group);
        for (const line of edit.lines) {
          if (seen.has(line) || covered?.has(line)) continue;
          seen.add(line);
          group.push({ range: editor.document.lineAt(line).range });
        }
      }
    }
    for (const colour of groups.keys()) {
      if (!this.gutters.has(colour)) this.gutters.set(colour, vscode.window.createTextEditorDecorationType({
        gutterIconPath: gutterIcon(colour), gutterIconSize: "contain",
      }));
    }
    for (const [colour, type] of this.gutters) editor.setDecorations(type, groups.get(colour) ?? []);
  }

  private range(id?: number) {
    if (id === undefined) return this.editor?.selection;
    return id === this.hoverId ? this.hoverRange : undefined;
  }

  private hits(range: vscode.Range | undefined) {
    if (!range) return [];
    const last = range.end.line - Number(!range.isEmpty && range.end.character === 0);
    return this.matches.filter(edit => edit.lines.some(line => line >= range.start.line && line <= last));
  }

  private hover(target: vscode.Range, hits: Edit[], sessions: Edit[]) {
    // Bind links to this line, not the cursor. A refresh invalidates links
    // from a different document or an older attribution result.
    this.hoverRange = target;
    const args = `?${encodeURIComponent(JSON.stringify([++this.hoverId]))}`;
    const hover = new vscode.MarkdownString();
    hover.isTrusted = { enabledCommands: [command, discuss, comment, context, plan] };
    const action = sessions.length > 1 ? "Choose conversation" : hits.some(hit => hit.worker) ? "Discuss in parent" : "Discuss in session";
    const view = hits.length > 1 ? `Browse ${hits.length} edits` : hits[0].worker ? "View subagent edit" : "View edit";
    for (const session of sessions.slice(0, 5)) {
      hover.appendMarkdown("**").appendText(title(session)).appendMarkdown("**");
      if (title(session) !== session.sessionId) hover.appendMarkdown(" · ").appendText(session.sessionId);
      const edits = hits.filter(edit => edit.sessionId === session.sessionId && edit.projectPath === session.projectPath);
      const details = new Set(edits.map(edit => [edit.worker, edit.model, timestamp(edit)].filter(Boolean).join(" · ")));
      for (const detail of [...details].slice(0, 5)) {
        if (detail) hover.appendMarkdown("  \n").appendText(detail);
      }
      hover.appendMarkdown("\n\n");
    }
    const edit = hits[0];
    const info = this.current(edit.sessionId)?.editContext(edit.callId, edit.worker);
    if (hits.length === 1 && info?.prompt) {
      const text = info.prompt.replace(/\s+/g, " ").trim();
      hover.appendMarkdown("**Assignment:** ").appendText(text.length > 200 ? text.slice(0, 200) + "…" : text).appendMarkdown("\n\n");
    }
    const link = (label: string, id: string) => `[${label}](command:${id}${args})`;
    const links = [link(view, command)];
    if (hits.length > 1 || !info || info.row) {
      const label = hits.length > 1 ? "Browse context" : edit.worker ? "Subagent prompt" :
        !info ? "Edit context" : info.row?.kind === "assistant" ? "Previous message" : "Previous tool";
      links.push(link(label, context));
    }
    if (sessions.length === 1 && info?.plan) links.push(link("Current plan", plan));
    links.push(link("Comment", comment), link(action, discuss));
    hover.appendMarkdown(links.join("  ·  "));
    return hover;
  }

  private render() {
    const editor = this.editor;
    if (!editor) return;
    const hits = this.hits(editor.selection);
    if (!hits.length) return editor.setDecorations(this.decoration, []);
    const sessions = parents(hits);
    const line = editor.document.lineAt(editor.selection.start.line);
    const summary = sessions.length > 1 ? `${sessions.length} sessions · ${hits.length} edits` :
      hits.length === 1 ? label(hits[0]) : `${title(hits[0]).slice(0, 48)} · ${hits.length} edits`;
    const latest = editTime(hits[0]);
    const when = latest === undefined ? "" : ` · ${hits.length > 1 ? "latest " : ""}${date.format(latest)}`;
    const end = line.range.end;
    editor.setDecorations(this.decoration, [{ range: new vscode.Range(end, end),
      hoverMessage: this.hover(editor.selection.isEmpty ? line.range : editor.selection, hits, sessions),
      renderOptions: { after: { contentText: `Polytoken · ${summary}${when}` } } }]);
  }

  private async show(range?: vscode.Range, showContext = false) {
    const hits = this.hits(range);
    if (!hits.length) return vscode.window.showInformationMessage("No matching Polytoken edits for this selection.");
    const edit = hits.length === 1 ? hits[0] : (await vscode.window.showQuickPick(hits.map(edit => ({
      label: label(edit), description: edit.model, detail: [edit.sessionId, timestamp(edit)].filter(Boolean).join(" · "), edit,
    })), { title: "Matching Polytoken edits" }))?.edit;
    if (!edit) return;
    const conversation = await this.open({ projectPath: edit.projectPath, sessionId: edit.sessionId });
    conversation?.revealEdit(edit.callId, edit.worker, showContext);
  }

  private async discuss(range?: vscode.Range, addNote = false) {
    const editor = this.editor;
    const sessions = parents(this.hits(range));
    if (!editor || !range || !sessions.length) return vscode.window.showInformationMessage("No matching Polytoken edits for this selection.");
    const { document } = editor;
    const version = document.version;
    const target = sessions.length === 1 ? sessions[0] : (await vscode.window.showQuickPick(sessions.map(edit => ({
      label: title(edit), description: edit.sessionId, detail: edit.projectPath, edit,
    })), { title: addNote ? "Choose conversation for review note" : "Add selection to conversation draft" }))?.edit;
    if (!target || document.isClosed || version !== document.version) return;
    const session = { projectPath: target.projectPath, sessionId: target.sessionId };
    if (addNote) return this.annotate(document, range, session);
    const part = excerpt(document, range, vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath);
    const conversation = await this.open(session);
    await conversation?.attach(part);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.scanTimer);
    this.clearDiff();
    this.generation++;
    clearTimeout(this.timer);
    this.decoration.dispose();
    for (const type of this.gutters.values()) type.dispose();
    this.subscriptions.forEach(subscription => subscription.dispose());
  }
}
