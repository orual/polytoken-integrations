import * as vscode from "vscode";
import { mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { EditEntry, SessionSnapshot } from "./protocol";
import type { MonitorJob } from "./monitor";
import { excerpt } from "./selection";
import { AttributionDiff, attributionBase } from "./attribution/diff";
import { attributionDiff, previewDiff, type DiffView } from "./diff";
import { editStarts, matchEdits, type Edit } from "./attribution/matches";
import { previousPath } from "./changes";
import { remember } from "./recent";
import type { Conversation } from "./conversation";
import { native, type SessionRef, type Sessions } from "./sessions";
import { sessionDirectory } from "./sessions/search";
import type { AttributionAuthor, AttributionEdit, AttributionMatch } from "../native";

interface AuthorIndex {
  title: string;
  author: AttributionAuthor;
  edits: AttributionEdit[];
  previews: Map<string, DiffView>;
}

type Filter = { sessionId: string; worker?: string | null } | { model: string };

const maxRenamedFiles = 512;
const maxPreviousPaths = 16;
const maxHoverTargets = 16;

const command = "polytoken.showAttribution";
const possibleShellEdits = "polytoken.possibleShellEdits";
const discuss = "polytoken.discussAttribution";
const comment = "polytoken.commentAttribution";
const context = "polytoken.attributionContext";
const plan = "polytoken.attributionPlan";
const enabled = () => vscode.workspace.getConfiguration("polytoken").get<boolean>("agentAttribution", true);
const title = (edit: Edit) => (edit.title || edit.sessionId).replace(/\s+/g, " ");
const label = (edit: Edit) => [title(edit).slice(0, 48), edit.worker, edit.inferred && !edit.fileOnly && "Inferred from shell"].filter(Boolean).join(" · ");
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
  private readonly hidden = new WeakSet<vscode.TextDocument>();
  private readonly shellStatus = vscode.window.createStatusBarItem(possibleShellEdits, vscode.StatusBarAlignment.Right);
  private readonly gutters = new Map<string, vscode.TextEditorDecorationType>();
  private gutterVisible = false;
  private editor?: vscode.TextEditor;
  private matches: Edit[] = [];
  private allMatches: Edit[] = [];
  private readonly filters = new WeakMap<vscode.TextDocument, Filter>();
  private readonly renames = new Map<string, string[]>();
  private readonly archived = new Map<string, Promise<Map<string, DiffView>>>();
  private previous?: Promise<string | undefined>;
  private paused = false;
  private generation = 0;
  private documentVersion?: number;
  private hoverId = 0;
  private readonly hovers = new Map<number, { range: vscode.Range; edits: string }>();
  private timer?: NodeJS.Timeout;
  private scanTimer?: NodeJS.Timeout;
  private scanning?: Promise<void>;
  private rescan = false;
  private writes = Promise.resolve();
  private readonly indexed = new Map<string, Map<string | undefined, AuthorIndex>>();
  private scm?: AttributionDiff;
  private disposed = false;

  constructor(private readonly storage: string,
    private readonly open: (target: SessionRef) => Promise<Pick<Conversation, "attach" | "revealEdit"> | undefined>,
    private readonly annotate: (document: vscode.TextDocument, range: vscode.Range, target: SessionRef) => Promise<void>,
    private readonly current: (sessionId: string) => Pick<Conversation, "editContext" | "showPlan" | "reindex" | "hasPartialHistory"> | undefined) {
    this.db = join(storage, "attribution.sqlite");
    this.shellStatus.name = "Polytoken: Possible Shell Edits";
    this.shellStatus.command = possibleShellEdits;
    this.shellStatus.tooltip = "Show agent commands that targeted this file. The history doesn’t confirm which lines changed.";
    this.subscriptions = [
      this.shellStatus,
      vscode.commands.registerCommand(possibleShellEdits, () => this.showPossibleShellEdits()),
      vscode.commands.registerCommand("polytoken.toggleAttribution", () => {
        const doc = this.editor?.document;
        if (!doc || !this.enabled) return;
        if (!this.hidden.delete(doc)) this.hidden.add(doc);
        this.updateGutterVisibility();
        this.renderGutter();
        if (this.gutterVisible && !this.allMatches.length) this.refresh();
      }),
      vscode.commands.registerCommand("polytoken.nextAttribution", () => this.jump(1)),
      vscode.commands.registerCommand("polytoken.previousAttribution", () => this.jump(-1)),
      vscode.commands.registerCommand("polytoken.filterAttribution", () => this.chooseFilter()),
      vscode.workspace.onDidRenameFiles(({ files }) => {
        for (const { oldUri, newUri } of files) {
          const root = vscode.workspace.getWorkspaceFolder(oldUri);
          if (!this.enabled || !root || root.uri.fsPath !== vscode.workspace.getWorkspaceFolder(newUri)?.uri.fsPath) continue;
          const prior = this.renames.get(oldUri.fsPath) ?? [];
          this.renames.delete(oldUri.fsPath);
          const aliases = [oldUri.fsPath, ...prior.filter(path => path !== newUri.fsPath)];
          remember(this.renames, newUri.fsPath, aliases.slice(0, maxPreviousPaths), maxRenamedFiles);
        }
        this.previous = undefined;
        this.refresh();
      }),
      vscode.window.onDidChangeActiveColorTheme(() => {
        for (const type of this.gutters.values()) type.dispose();
        this.gutters.clear();
        this.renderGutter();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      vscode.window.onDidChangeWindowState(state => {
        if (state.focused) {
          this.previous = undefined;
          this.refresh();
        }
      }),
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

  get enabled() { return enabled() && !this.paused; }

  watchHistory(sessions: Sessions) {
    const schedule = (delay = 500) => {
      if (this.disposed || !this.enabled || this.scanTimer) return;
      this.scanTimer = setTimeout(() => {
        this.scanTimer = undefined;
        if (this.enabled) void this.scan(sessions);
      }, delay);
    };
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(sessionDirectory(), "*/{log,subagent-*}.jsonl"),
    );
    // Only complete live projections can replace the saved session index.
    const logChanged = (uri: vscode.Uri) => {
      const open = this.current(basename(dirname(uri.fsPath)));
      if (!open || open.hasPartialHistory) schedule(3000);
    };
    this.subscriptions.push(
      watcher, watcher.onDidCreate(logChanged), watcher.onDidChange(logChanged), watcher.onDidDelete(logChanged),
      sessions.onDidChangeTreeData(() => schedule()),
      vscode.window.onDidChangeWindowState(state => { if (state.focused) schedule(); }),
      vscode.commands.registerCommand("polytoken.manageAttribution", () => this.manage(sessions)),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("polytoken.agentAttribution")) schedule();
      }),
    );
    schedule();
  }

  private scan(sessions: Sessions, rebuild = false) {
    if (this.scanning) {
      this.rescan = true;
      return this.scanning;
    }
    this.scanning = this.scanHistory(sessions, rebuild).finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  private async scanHistory(sessions: Sessions, rebuild: boolean) {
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
          if (this.disposed || !this.enabled) return;
          // Enqueue one session at a time so live writes can run between scans.
          this.writes = this.writes.then(async () => {
            if (this.disposed || !this.enabled || !sessions.inWorkspace(projectPath)) return;
            const open = this.current(sessionId);
            if (open && !open.hasPartialHistory) {
              if (rebuild) open.reindex();
              return;
            }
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
      if (changed) {
        this.archived.clear();
        this.refresh();
      }
    }
  }

  private async manage(sessions: Sessions) {
    const roots = vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? [];
    if (!roots.length) return vscode.window.showInformationMessage("Open a workspace to inspect attribution.");
    const stats = await Promise.all(roots.map(async root => {
      const counts = await native.manageAttribution(this.db, root, false);
      return `${root}: ${counts.sessions} sessions, ${counts.files} files, ${counts.edits} edits`;
    }));
    const rebuild = "Rebuild index";
    const clear = "Clear index";
    const choice = await vscode.window.showInformationMessage("Workspace attribution index", {
      modal: true, detail: [...stats, "", this.db, "",
        "Clearing pauses indexing in this window until you rebuild or reload. Session history and review comments are preserved."].join("\n"),
    }, ...(enabled() ? [rebuild, clear] : [clear]));
    if (!choice || this.disposed) return;
    if (choice === rebuild && !await native.cliPath()) {
      return vscode.window.showWarningMessage("Install Polytoken before rebuilding the index.");
    }
    this.paused = true;
    clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
    this.refresh();
    try {
      await this.scanning;
      await this.writes;
      for (const root of roots) await native.manageAttribution(this.db, root, true);
      this.indexed.clear();
      this.renames.clear();
    } catch (error) {
      this.paused = false;
      this.refresh();
      throw error;
    }
    if (choice === rebuild) {
      this.paused = false;
      await this.scan(sessions, true);
      await this.writes;
      this.refresh();
    }
  }

  private applyFilter() {
    if (!this.editor) return;
    const filter = this.filters.get(this.editor.document);
    this.matches = !filter ? this.allMatches : this.allMatches.filter(edit =>
      "model" in filter ? edit.model === filter.model :
        edit.sessionId === filter.sessionId && (filter.worker === undefined || (edit.worker ?? null) === filter.worker));
    if (this.gutterVisible) this.renderGutter();
    this.render();
  }

  private async chooseFilter() {
    const doc = this.editor?.document;
    if (!doc || !this.enabled) return;
    const items: (vscode.QuickPickItem & { filter?: Filter })[] = [{ label: "All edits" }];
    for (const edit of parents(this.allMatches)) {
      const sessionId = edit.sessionId;
      items.push({ label: title(edit), description: sessionId, filter: { sessionId } });
      const workers = new Set(this.allMatches.filter(hit => hit.sessionId === sessionId).map(hit => hit.worker ?? null));
      if (workers.size === 1 && workers.has(null)) continue;
      for (const worker of workers) {
        items.push({ label: worker ?? "Main agent", description: title(edit), filter: { sessionId, worker } });
      }
    }
    for (const model of new Set(this.allMatches.map(edit => edit.model))) {
      if (model) items.push({ label: model, description: "Model", filter: { model } });
    }
    const picked = await vscode.window.showQuickPick(items, { title: "Filter agent edits in this file", matchOnDescription: true });
    if (!picked || doc !== this.editor?.document) return;
    if (picked.filter) this.filters.set(doc, picked.filter);
    else this.filters.delete(doc);
    this.applyFilter();
  }

  private jump(direction: 1 | -1) {
    const editor = this.editor;
    if (!editor) return;
    const starts = editStarts(this.matches);
    if (!starts.length) {
      vscode.window.setStatusBarMessage("Polytoken: No matching agent edits in this file.", 2500);
      return;
    }
    if (direction < 0) starts.reverse();
    const line = starts.find(line => direction * (line - editor.selection.active.line) > 0) ?? starts[0];
    const position = editor.document.lineAt(line).range.start;
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(editor.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  forget(project: string, sessionId: string) {
    this.indexed.delete(JSON.stringify([project, sessionId]));
    if (!this.disposed) this.refresh();
  }

  index(project: string, session: SessionSnapshot, workers: string[]) {
    this.write(project, session, { parent: workers }, session.messages);
  }

  indexWorker(project: string, session: SessionSnapshot, job: MonitorJob, calls: EditEntry[]) {
    if (job.subagentHandle) this.write(project, session, { worker: job.subagentHandle }, calls, job.model);
  }

  private write(project: string, session: SessionSnapshot, author: AttributionAuthor,
    rows: SessionSnapshot["messages"], model?: string) {
    if (!this.enabled) return;
    const previews = new Map<string, DiffView>();
    const edits = rows.flatMap<AttributionEdit>(row => {
      if (row.kind === "shell" && row.source === "Agent" && row.editCallId && row.exitCode === 0) {
        const cwd = row.cwd ?? ("parent" in author ? project : undefined);
        const writes = native.shellWrites(project, row.command, row.stderr, cwd);
        const callId = row.editCallId;
        return writes.map(write => ({ ...write, inferred: true, callId,
          model: row.model ?? model, timestamp: row.timestamp }));
      }
      if (row.kind !== "tool" || !row.editCallId || !row.diff || row.status !== "Completed") return [];
      const diff = attributionDiff(row.diff);
      const file = diff.files[0];
      if (!file || (!isAbsolute(file.path) && "worker" in author)) return [];
      const path = isAbsolute(file.path) ? file.path : join(project, file.path);
      previews.set(row.editCallId, { ...diff, files: [{ ...file, path }] });
      return [{ path, callId: row.editCallId, inferred: false, model: row.model ?? model, timestamp: row.timestamp,
        additions: file.lines.flatMap(line => line.kind === "added" ? [line.text] : []) }];
    });
    const key = JSON.stringify([project, session.id]);
    const worker = "worker" in author ? author.worker : undefined;
    const authors = this.indexed.get(key) ?? new Map<string | undefined, AuthorIndex>();
    const prior = authors.get(worker);
    if (prior && prior.title === session.title && isDeepStrictEqual(prior.author, author) &&
        isDeepStrictEqual(prior.edits, edits) && isDeepStrictEqual(prior.previews, previews)) return;
    if ("parent" in author) {
      const retained = new Set(author.parent);
      for (const handle of authors.keys()) if (handle && !retained.has(handle)) authors.delete(handle);
    }
    // Edits are fresh projections. Only preview lines and the caller's list
    // of retained workers can still change while the write is queued.
    for (const [id, preview] of previews) {
      const existing = prior?.previews.get(id);
      previews.set(id, existing && isDeepStrictEqual(existing, preview) ? existing : structuredClone(preview));
    }
    const snapshot: AuthorIndex = { title: session.title, edits,
      author: "parent" in author ? { parent: author.parent.slice() } : author,
      previews };
    const sessionId = session.id;
    authors.set(worker, snapshot);
    this.indexed.set(key, authors);
    // Keep snapshot order even when a rewind arrives during a slow write.
    this.writes = this.writes.then(async () => {
      await mkdir(this.storage, { recursive: true, mode: 0o700 });
      await native.indexEdits(this.db, project, sessionId, snapshot.title, snapshot.author, snapshot.edits);
      if (this.matches.some(hit => hit.sessionId === sessionId) ||
          snapshot.edits.some(edit => edit.path === this.editor?.document.uri.fsPath)) this.refresh();
    }).catch(error => {
      if (authors.get(worker) === snapshot) authors.delete(worker);
      console.warn("Polytoken: could not index edits", error);
    });
  }

  private updateGutterVisibility() {
    const doc = this.editor?.document;
    const visible = !!doc && ["file", "vscode-remote"].includes(doc.uri.scheme) && !this.hidden.has(doc) && this.enabled;
    if (visible === this.gutterVisible) return;
    this.gutterVisible = visible;
    void vscode.commands.executeCommand("setContext", "polytoken.fileAttributionVisible", visible);
  }

  private refresh() {
    if (this.disposed) return;
    clearTimeout(this.timer);
    const generation = ++this.generation;
    const editor = vscode.window.activeTextEditor;
    // A background reindex can finish while the pointer is over a link.
    // Keep the current matches usable until their replacement is ready.
    if (editor !== this.editor || editor?.document.version !== this.documentVersion || !this.enabled) {
      this.hovers.clear();
      this.editor?.setDecorations(this.decoration, []);
      if (this.editor && this.gutterVisible) {
        for (const type of this.gutters.values()) this.editor.setDecorations(type, []);
      }
      this.matches = this.allMatches = [];
    }
    if (this.editor?.document !== editor?.document || !this.enabled) {
      this.shellStatus.hide();
      this.archived.clear();
      this.previous = undefined;
    }
    this.editor = editor;
    this.documentVersion = editor?.document.version;
    this.updateGutterVisibility();
    if (!this.gutterVisible || this.scm?.document !== editor?.document) this.clearDiff();
    if (!editor || !this.enabled) return;
    const doc = editor.document;
    if (!["file", "vscode-remote"].includes(doc.uri.scheme)) return;
    if (doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 2 * 1024 * 1024) {
      this.shellStatus.hide();
      return this.clearDiff();
    }
    this.timer = setTimeout(async () => {
      try {
        const hits = await this.findMatches(doc, doc.getText(), generation);
        if (generation !== this.generation) return;
        // ISO strings with different offsets don't sort chronologically in SQLite.
        this.allMatches = hits.sort((a, b) => (editTime(b) ?? -Infinity) - (editTime(a) ?? -Infinity));
        this.applyFilter();
      } catch (error) {
        if (generation === this.generation) {
          this.allMatches = [];
          this.applyFilter();
          this.shellStatus.hide();
          this.clearDiff();
        }
        console.warn("Polytoken: could not match edits", error);
      }
    }, 150);
  }

  private async findMatches(doc: vscode.TextDocument, text: string, generation: number) {
    const path = doc.uri.fsPath;
    const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
    const paths = [path];
    if (root) {
      const aliases = this.renames.get(path);
      if (aliases) {
        paths.push(...aliases);
      } else if (this.gutterVisible) {
        this.previous ??= previousPath(root, path);
        const prior = await this.previous;
        if (generation !== this.generation) return [];
        if (prior) paths.push(prior);
      }
    }
    const projects = vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? [];
    const candidates = await native.attributionCandidates(this.db, paths, root ? undefined : projects);
    const previews = [];
    for (const edit of candidates.edits) {
      if (generation !== this.generation) return [];
      let diff: DiffView | undefined;
      if (!edit.inferred) {
        const author = this.indexed.get(JSON.stringify([edit.projectPath, edit.sessionId]))?.get(edit.worker ?? undefined);
        if (author) diff = author.previews.get(edit.callId);
        else if (projects.includes(edit.projectPath)) {
          const key = JSON.stringify([edit.projectPath, edit.sessionId, edit.worker, edit.path]);
          let request = this.archived.get(key);
          if (!request) {
            request = this.loadPreviews(edit);
            this.archived.set(key, request);
          }
          diff = (await request).get(edit.callId);
        }
      }
      previews.push(diff?.files[0]?.path === edit.path ? diff : undefined);
    }
    if (!previews.length || generation !== this.generation) return [];
    return matchEdits(candidates, path, text, previews);
  }

  private async loadPreviews(edit: AttributionMatch) {
    const path = edit.path;
    const previews = new Map<string, DiffView>();
    try {
      const saved = await native.savedEditPreviews(sessionDirectory(), edit.projectPath, edit.sessionId, path, edit.worker ?? undefined);
      for (const { callId, tool, preview } of saved) {
        const diff = previewDiff(preview, tool, path);
        if (diff) previews.set(callId, diff);
      }
    } catch {
      // A removed or changing log must not hide exact fingerprint matches.
    }
    return previews;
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
    const previews = this.matches.flatMap(edit => edit.diff ? [{ ...edit, diff: edit.diff, lines: edit.exact }] : []);
    if (!previews.length) return this.clearDiff();
    const base = attributionBase(document.getText(), previews);
    if (base === undefined) return this.clearDiff();
    const sessions = parents(previews);
    const name = sessions.length === 1 ? `Polytoken · ${title(sessions[0]).slice(0, 48)}` : "Polytoken edits";
    if (this.scm?.label !== name || this.scm.document !== document) {
      this.clearDiff();
      this.scm = new AttributionDiff(document, name, base);
    } else this.scm.update(base);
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
    const possible = this.matches.filter(edit => edit.fileOnly).length;
    if (this.gutterVisible && possible) {
      this.shellStatus.text = `$(terminal) ${possible} possible shell edit${possible === 1 ? "" : "s"}`;
      this.shellStatus.show();
    } else this.shellStatus.hide();
    this.renderDiff(editor.document);
    const groups = new Map<string, vscode.DecorationOptions[]>();
    if (this.gutterVisible) {
      // Matches are newest first. Keep older calls in the picker without
      // stacking multiple icons on one line.
      const seen = new Set<number>();
      const colours = new Map<string, string>();
      for (const edit of this.matches) {
        if (edit.fileOnly) continue;
        const colour = colours.get(edit.sessionId) ?? sessionColour(edit.sessionId, vscode.window.activeColorTheme.kind);
        colours.set(edit.sessionId, colour);
        const group = groups.get(colour) ?? [];
        groups.set(colour, group);
        for (const line of edit.lines) {
          if (seen.has(line)) continue;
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
    const target = this.hovers.get(id);
    if (!target || this.editor?.document.version !== this.documentVersion) return;
    if (this.editKeys(this.hits(target.range)) === target.edits) return target.range;
  }

  private editKeys(hits: Edit[]) {
    return JSON.stringify(hits.map(edit => [edit.projectPath, edit.sessionId, edit.worker, edit.callId, edit.path]));
  }

  private hits(range: vscode.Range | undefined) {
    if (!range) return [];
    const last = range.end.line - Number(!range.isEmpty && range.end.character === 0);
    return this.matches.filter(edit => edit.lines.some(line => line >= range.start.line && line <= last));
  }

  private hover(target: vscode.Range, hits: Edit[], sessions: Edit[]) {
    const id = ++this.hoverId;
    remember(this.hovers, id, { range: target, edits: this.editKeys(hits) }, maxHoverTargets);
    const args = `?${encodeURIComponent(JSON.stringify([id]))}`;
    const hover = new vscode.MarkdownString();
    hover.isTrusted = { enabledCommands: [command, discuss, comment, context, plan] };
    const action = sessions.length > 1 ? "Choose conversation" : hits.some(hit => hit.worker) ? "Discuss in parent" : "Discuss in session";
    const view = hits.length > 1 ? `Browse ${hits.length} edits` : hits[0].worker ? "View subagent edit" : "View edit";
    for (const session of sessions.slice(0, 5)) {
      hover.appendMarkdown("**").appendText(title(session)).appendMarkdown("**");
      if (title(session) !== session.sessionId) hover.appendMarkdown(" · ").appendText(session.sessionId);
      const edits = hits.filter(edit => edit.sessionId === session.sessionId && edit.projectPath === session.projectPath);
      const details = new Set(edits.map(edit => [edit.inferred && "Inferred from shell", edit.worker, edit.model, timestamp(edit)].filter(Boolean).join(" · ")));
      for (const detail of [...details].slice(0, 5)) {
        if (detail) hover.appendMarkdown("  \n").appendText(detail);
      }
      hover.appendMarkdown("\n\n");
    }
    const edit = hits[0];
    if (edit.renamedFrom) hover.appendText(`Renamed from ${edit.renamedFrom}`).appendMarkdown("\n\n");
    if (hits.some(hit => hit.partial.some(line => line >= target.start.line && line <= target.end.line))) {
      hover.appendMarkdown("*Partial match · code changed since the edit.*\n\n");
    }
    const info = this.current(edit.sessionId)?.editContext(edit.callId, edit.worker ?? undefined);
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
    const partial = hits.some(hit => hit.partial.includes(line.lineNumber)) ? " · partial match" : "";
    const latest = editTime(hits[0]);
    const when = latest === undefined ? "" : ` · ${hits.length > 1 ? "latest " : ""}${date.format(latest)}`;
    const end = line.range.end;
    editor.setDecorations(this.decoration, [{ range: new vscode.Range(end, end),
      hoverMessage: this.hover(editor.selection.isEmpty ? line.range : editor.selection, hits, sessions),
      renderOptions: { after: { contentText: `Polytoken · ${summary}${when}${partial}` } } }]);
  }

  private async showPossibleShellEdits() {
    const candidates = this.matches.filter(edit => edit.fileOnly);
    if (!candidates.length) return vscode.window.showInformationMessage("No possible shell edits for this file.");
    return this.openEdit(candidates, false, "Possible shell edits · file path only, changes unconfirmed");
  }

  private async show(range?: vscode.Range, showContext = false) {
    const hits = this.hits(range);
    if (!hits.length && range && !showContext && this.matches.some(edit => edit.fileOnly)) return this.showPossibleShellEdits();
    if (!hits.length) return vscode.window.showInformationMessage("No matching Polytoken edits for this selection.");
    return this.openEdit(hits, showContext, "Matching Polytoken edits");
  }

  private async openEdit(hits: Edit[], showContext: boolean, pickerTitle: string) {
    const edit = hits.length === 1 && !hits[0].fileOnly ? hits[0] : (await vscode.window.showQuickPick(hits.map(edit => ({
      label: label(edit), description: edit.model ?? undefined,
      detail: [edit.sessionId, timestamp(edit), edit.fileOnly && edit.callId].filter(Boolean).join(" · "), edit,
    })), { title: pickerTitle }))?.edit;
    if (!edit) return;
    const conversation = await this.open({ projectPath: edit.projectPath, sessionId: edit.sessionId });
    conversation?.revealEdit(edit.callId, edit.worker ?? undefined, showContext);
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
