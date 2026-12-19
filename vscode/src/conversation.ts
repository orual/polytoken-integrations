import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { diffQuote } from "./diff";
import { projectTranscript, type TranscriptPrefix, type TranscriptQuote } from "./protocol";
import type { Draft } from "./draft";
import type { Attribution } from "./attribution";
import { attachmentPreview, checkedAttachment, presentAttachments } from "./stagedFiles";
import { realpath } from "node:fs/promises";
import type { Session } from "../native";
import { events, native, openTui, resumeSession } from "./sessions";
import { openLocation, type Plans } from "./documents";
import { formatExcerpt, type Excerpt } from "./selection";
import type { ReviewQueue } from "./review";
import { commentTool, compactionEvent, maxAttachmentBytes, maxAttachments, queuedNotice, record, streamPart, transcriptDefaults, type WebviewMessage, type HostMessage, type SessionSnapshot, type EditEntry } from "./protocol";
import { sessionFromNative } from "./conversation/snapshot";
import { QueueEvents } from "./conversation/inputQueue";
import type { PromptId, SessionId } from "./identity";
import { localShellEntry } from "./shell";
import { commands, isSetting, parseCommand } from "./commands";
import { ActivityMonitor } from "./activity";
import { diffTotals, editTools } from "./changes";
import { Approvals, type Pending } from "./permissions";
import type { Activity, MonitorJob } from "./monitor";
import type { WorkspaceFocus } from "./focus";
import type { SessionTree } from "./sessions/tree";
import { pendingIndicator, turnIndicator } from "./sessions/sidebarActivity";
import { providerNotice } from "./provider";
import { remember } from "./recent";
import { promptDraft, promptHistory } from "./promptHistory";
import { notificationCount } from "./notifications";
import { matchingRow, type SearchHit } from "./sessions/search";
import { modelOptions, optionValue } from "./modelOptions";
import { diagnosticSummary, shareReport } from "./feedback";
import { ThreadDiagnostics, inspectionReport, providerReport, serverStatus, sessionReport, type Diagnostics } from "./diagnostics";

const maxFailureDetails = 128;

export class Conversation {
  private closed = false;
  private connection: "reconnecting" | "offline" | {
    session: Session; monitor: ActivityMonitor; approvals: Approvals;
  } = "offline";
  private readonly lifetime = new AbortController();
  private get disconnected() { return !this.live; }
  private loading?: { source: Session; done: Promise<void> };
  private dirty = false;
  private readonly sessionId: SessionId;
  private get live() { return typeof this.connection === "string" ? undefined : this.connection; }
  private get connected() {
    const live = this.live;
    if (!live) throw new Error("Wait for the session to reconnect.");
    return live;
  }
  private get session() { return this.connected.session; }
  private get monitor() { return this.connected.monitor; }
  private get approvals() { return this.connected.approvals; }
  private activity?: Activity;
  private snapshot?: SessionSnapshot;
  private published?: SessionSnapshot["messages"];
  private panelReady = false;
  private reviewPreview?: { id: string; finish: (approved: boolean) => void };
  private searchTarget?: { hit: SearchHit; query: string } | { source: TranscriptQuote } | { callId: string; worker?: string; context?: boolean };
  private sequence = 0;
  private streamGroup = 0;
  private publishedGroup = 0;
  private pendingCall?: string;
  private historyTotal?: number;
  private historyStart = 0;
  private wantFullHistory = false;
  private historyRows?: unknown[];
  private prefix?: TranscriptPrefix;
  private readonly diagnostics = new ThreadDiagnostics();
  private diagnosticRevision = 0;
  private readonly failures = new Map<PromptId, string>();
  private queueEvents = new QueueEvents();
  private daemonEpoch?: string;
  private compaction?: Extract<HostMessage, { type: "compaction" }>;
  private totalsTimer?: NodeJS.Timeout;
  private totalsRevision = 0;
  private settingsRevision = 0;
  private avatarRevision = 0;
  private searchRevision = 0;
  private changingSetting = false;
  private rewinding = false;
  private shellRunning = false;
  private sharingReport = false;
  private cwd?: string;
  private promptId?: PromptId;
  private readonly toolFiles = new Set<string>();
  private get excerpts() { return this.draft.excerpts; }
  private get attachments() { return this.draft.attachments; }
  private sessionDirectory?: string;
  private stagedPaths = new Set<string>();
  private imageKey?: string;
  private readonly reviewListener: vscode.Disposable;
  private pending?: Pending;
  // Keep request identity across stream reconnects, even while the UI is cleared.
  private pendingIds = new Set<string>();
  private lastOutcome: "completed" | "failed" | "idle" = "idle";

  constructor(
    extension: vscode.Uri,
    private readonly panel: vscode.WebviewPanel,
    private readonly projectPath: string,
    session: Session | SessionId,
    private readonly refresh: () => void,
    private readonly workspaceFocus: WorkspaceFocus,
    private readonly plans: Plans,
    private readonly review: ReviewQueue,
    private readonly tree: SessionTree,
    private readonly draft: Draft,
    private readonly attribution?: Attribution,
  ) {
    this.sessionId = typeof session === "string" ? session : session.id;
    this.reviewListener = vscode.Disposable.from(
      vscode.workspace.onDidSaveTextDocument(document => {
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        if (folder?.uri.fsPath === projectPath || (this.cwd && document.uri.fsPath.startsWith(`${this.cwd}/`))) {
          this.refreshTotals(3000);
        }
      }),
      vscode.authentication.onDidChangeSessions(event => {
        if (event.provider.id === "github") void this.sendAvatar();
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("polytoken.githubAvatar")) void this.sendAvatar();
        if (event.affectsConfiguration("polytoken.agentAttribution")) {
          this.reindex();
        }
        if (Object.keys(transcriptDefaults).some(key => event.affectsConfiguration(`polytoken.${key}`))) this.sendTranscriptSettings();
        if (event.affectsConfiguration("polytoken.diffBase") || event.affectsConfiguration("polytoken.diffTrunk")) {
          this.refreshTotals();
        }
      }),
      plans.onDidChangeNotes(() => this.sendPending()),
      review.onDidChangeTreeData(() => this.sendNotesStatus()),
    );
    panel.onDidChangeViewState(() => {
      if (!panel.visible) {
        this.reviewPreview?.finish(false);
        this.panelReady = false;
        this.published = undefined;
      }
      this.live?.monitor.show(panel.visible);
      this.focusDirectory();
    });
    const root = vscode.Uri.joinPath(extension, "dist", "webview");
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [root] };
    webview.onDidReceiveMessage(message => {
      void this.receive(message).catch(error => this.failed(error, message?.type));
    });
    const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, file));
    const nonce = randomBytes(18).toString("base64");
    const remote = !!vscode.env.remoteName || vscode.env.uiKind === vscode.UIKind.Web;
    webview.html = `<!doctype html>
      <html lang="en"><head>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https://avatars.githubusercontent.com/u/; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
        <link rel="stylesheet" href="${uri("session.css")}">
      </head><body data-remote="${remote}"><div id="app"></div>
        <script type="module" nonce="${nonce}" src="${uri("session.js")}"></script>
      </body></html>`;
    if (typeof session === "string") void this.reconnect(0);
    else this.connect(session);
  }

  private connect(session: Session, attempts = 0) {
    this.connection = { session, approvals: this.createApprovals(session), monitor: this.createMonitor(session) };
    this.startWatching(attempts);
  }

  private createApprovals(session: Session) {
    return new Approvals(session, (pending, ids) => {
      if (this.closed || session !== this.live?.session) return;
      this.pending = pending;
      this.updateIndicator();
      this.sendPending();
      if (ids) {
        const newInput = [...ids].some(id => !this.pendingIds.has(id));
        this.pendingIds = ids;
        if (newInput) this.notify("input");
      }
    });
  }

  private updateIndicator() {
    const state = pendingIndicator(this.pending) ?? (this.snapshot?.status === "busy" ? "working" : this.lastOutcome);
    this.tree.activity.update(this.session.id, state);
  }

  reindex() {
    if (this.hasPartialHistory) return;
    this.live?.monitor.setIndexer(this.attribution?.enabled ? this.indexWorker : undefined);
    if (this.snapshot && this.live) this.attribution?.index(this.projectPath, this.snapshot, this.monitor.workerHandles);
  }

  private readonly indexWorker = (job: MonitorJob, calls: EditEntry[]) => {
    if (this.snapshot && !this.closed && !this.historyStart) this.attribution?.indexWorker(this.projectPath, this.snapshot, job, calls);
  };

  private createMonitor(session: Session) {
    return new ActivityMonitor(session, activity => {
      this.activity = activity;
      this.send({ type: "activity", activity });
      this.focusDirectory();
    }, error => this.failed(error), this.projectPath, !this.historyStart && this.attribution?.enabled ? this.indexWorker : undefined);
  }

  private startWatching(attempts = 0) {
    const started = Date.now();
    void this.watch().catch(error => {
      if (this.closed) return;
      console.warn("Polytoken event stream interrupted", error);
      this.session.detach();
      this.monitor.dispose();
      if (this.panel.active) this.workspaceFocus.clear();
      this.compaction = undefined;
      this.queueEvents = new QueueEvents();
      this.pending = undefined;
      this.activity = undefined;
      this.settingsRevision++;
      this.diagnosticRevision++;
      this.totalsRevision++;
      this.searchRevision++;
      this.imageKey = undefined;
      this.historyTotal = undefined;
      // A stream that immediately drops again must not reset the retry budget.
      void this.reconnect(Date.now() - started > 30_000 ? 0 : attempts);
    });
  }

  private async reconnect(attempts: number, resume = false) {
    const delays = resume ? [0] : [0, 500, 1000, 2000, 4000, 8000, 16_000, 30_000];
    this.connection = "reconnecting";
    this.tree.activity.update(this.sessionId, "reconnecting");
    this.send({ type: "disconnected", retrying: true });
    this.panel.title = `Reconnecting · ${this.sessionId}`;
    while (attempts < delays.length && !this.closed) {
      const delay = delays[attempts++];
      if (delay) {
        try {
          await wait(delay, undefined, { signal: this.lifetime.signal });
        } catch {
          // Disposing the tab aborts the backoff.
          return;
        }
      }
      if (this.closed) return;
      let candidate: Session | undefined;
      let state;
      try {
        candidate = resume
          ? await resumeSession(this.projectPath, this.sessionId, this.lifetime.signal)
          : await native.reconnectSession(this.projectPath, this.sessionId);
        if (this.closed) return candidate.detach();
        // Subscribe before reading history, so events during recovery are buffered.
        state = await this.readSnapshot(candidate);
      } catch (error) {
        candidate?.detach();
        if (this.closed) return;
        if (resume) this.failed(error);
        if (attempts === delays.length) console.warn("Polytoken reconnect failed", error);
        continue;
      }
      if (this.closed) return candidate.detach();
      this.connect(candidate, attempts);
      this.applySnapshot(state);
      this.refreshControls();
      this.refresh();
      return;
    }
    if (this.closed) return;
    this.connection = "offline";
    this.tree.activity.update(this.sessionId, "offline", true);
    this.panel.title = `Disconnected · ${this.sessionId}`;
    this.send({ type: "disconnected", retrying: false });
  }

  private refreshControls() {
    this.monitor.show(this.panel.visible);
    void this.approvals.refresh().catch(error => this.failed(error));
    void this.loadSettings().catch(error => this.failed(error));
    this.updateDiagnostics();
    this.refreshTotals();
  }

  dispose() {
    this.closed = true;
    this.reviewPreview?.finish(false);
    this.lifetime.abort();
    clearTimeout(this.totalsTimer);
    this.reviewListener.dispose();
    this.live?.monitor.dispose();
    this.live?.session.detach();
  }

  private refreshTotals(delay = 0) {
    if (this.closed || !this.panel.visible || this.disconnected) return;
    clearTimeout(this.totalsTimer);
    const revision = ++this.totalsRevision;
    this.totalsTimer = setTimeout(async () => {
      if (!this.panel.visible || this.disconnected) return;
      const settings = vscode.workspace.getConfiguration("polytoken", vscode.Uri.file(this.projectPath));
      const base = settings.get<string>("diffBase")?.trim() || "current";
      this.monitor.refreshDiffs(settings.get<string>("diffTrunk")?.trim() || "auto");
      const cwd = this.cwd;
      const kind = this.snapshot?.sourceControl?.kind;
      if (!cwd) return;
      const totals = kind ? await diffTotals(this.projectPath, cwd, kind, base) : undefined;
      if (revision === this.totalsRevision && cwd === this.cwd && kind === this.snapshot?.sourceControl?.kind) {
        this.send({ type: "diffTotals", totals, base });
        this.tree.directory(this.session.id, this.followedDirectory() ?? cwd, true);
      }
    }, delay);
  }

  private sendPending() {
    if (!this.pending) return;
    const annotations: Record<string, string> = {};
    const edited: string[] = [];
    for (const request of this.pending.decisions) {
      if (request.type === "interrogative" && request.interrogative_type === "plan_handoff") {
        annotations[request.interrogative_id] = this.plans.feedback(this.session.id, request.plan_handoff.plan_text);
        if (this.plans.edited(this.session.id, request.plan_handoff.plan_text)) edited.push(request.interrogative_id);
      }
    }
    this.send({ type: "pending", pending: { ...this.pending, annotations, edited } });
  }

  private followedDirectory() {
    const focus = this.activity?.focus;
    return focus?.kind === "child"
      ? this.activity?.jobs.find(job => job.subagentHandle === focus.handle)?.location
      : this.cwd;
  }

  private focusDirectory() {
    if (this.closed || this.disconnected) return;
    const cwd = this.followedDirectory();
    if (cwd) this.tree.directory(this.session.id, cwd);
    if (!this.panel.active) return;
    if (cwd) void this.workspaceFocus.focus(this.projectPath, cwd).catch(error => this.failed(error));
    else this.workspaceFocus.clear();
  }

  private sendNotesStatus() {
    const status = this.review.statusFor({ projectPath: this.projectPath, sessionId: this.sessionId });
    this.send({ type: "fileNotes", ...status });
  }

  private previewReview(payload: string): Promise<boolean> {
    if (!this.panelReady || this.closed || this.disconnected) return Promise.resolve(false);
    const id = randomBytes(16).toString("hex");
    return new Promise(resolve => {
      const finish = (approved: boolean) => {
        if (this.reviewPreview?.id !== id) return;
        this.reviewPreview = undefined;
        resolve(approved && !this.closed && !this.disconnected);
      };
      this.reviewPreview = { id, finish };
      const message: HostMessage = { type: "reviewPreview", id, payload };
      void this.panel.webview.postMessage(message).then(sent => {
        if (!sent) finish(false);
      }, () => finish(false));
    });
  }

  private send(message: HostMessage) {
    if (!this.closed) void this.panel.webview.postMessage(message);
  }

  private sendContext() {
    this.send({ type: "context", excerpts: Array.from(this.excerpts, ([id, part]) => ({ ...part, id })) });
  }

  private sendFiles() {
    this.send({ type: "attachments", files: this.attachments.list() });
  }

  private async saveDraft() {
    if (this.closed) return;
    try {
      await this.draft.save();
      this.send({ type: "draftRecovery", key: this.draft.recoveryKey });
    } catch {
      this.send({ type: "draftRecovery" });
      this.failed("Could not save draft attachments or queued messages. They may be lost on reload.");
    }
  }

  private async sendPromptImages(history: readonly unknown[]) {
    const refs = history.flatMap(item => record(item) && item.type === "image_reference"
      ? [[item.prompt_id, item.item_id]] : []);
    const key = JSON.stringify(refs);
    if (key === this.imageKey) return;
    this.imageKey = key;
    try {
      const prompts = refs.length ? await this.session.promptImages(this.historyStart) : {};
      if (this.imageKey !== key) return;
      const images = Object.fromEntries(Object.entries(prompts).map(([id, parts]) => [
        id, parts.map(part => part.type === "image" && part.data && part.mimeType ? `data:${part.mimeType};base64,${part.data}` : ""),
      ]));
      this.send({ type: "promptImages", images });
    } catch (error) {
      if (this.imageKey === key) this.imageKey = undefined;
      console.warn("Polytoken: could not load image previews", error);
    }
  }

  async removeFile(id: number) {
    this.attachments.remove(id);
    await this.saveDraft();
    this.sendFiles();
  }

  private async pickFiles() {
    const uris = await vscode.window.showOpenDialog({
      title: "Attach files to Polytoken", openLabel: "Attach", canSelectMany: true,
      canSelectFolders: false, defaultUri: vscode.Uri.file(this.cwd ?? this.projectPath),
    });
    if (!uris || this.closed) return;
    const files = [];
    let size = 0;
    if (uris.length > maxAttachments) throw new Error(`Select up to ${maxAttachments} files.`);
    for (const uri of uris) {
      const stat = await vscode.workspace.fs.stat(uri);
      if (!(stat.type & vscode.FileType.File) || size + stat.size > maxAttachmentBytes) {
        throw new Error("Select files totalling at most 20 MiB.");
      }
      const bytes = Uint8Array.from(await vscode.workspace.fs.readFile(uri));
      size += bytes.length;
      files.push({ name: basename(uri.fsPath), bytes: bytes.buffer });
    }
    this.attachments.add(files);
    await this.saveDraft();
    this.sendFiles();
  }

  async attach(part: Excerpt) {
    if (this.closed || this.disconnected) throw new Error("Reopen this session before attaching a selection.");
    this.draft.attach(part);
    await this.saveDraft();
    this.sendContext();
  }

  async supportsCommentReplies() {
    if (this.closed || this.disconnected) return false;
    const tools = await this.session.inspect("tools");
    if (!record(tools) || !record(tools.plan)) return false;
    return [tools.plan.full_schema, tools.plan.deferred_catalog].some(list =>
      Array.isArray(list) && list.some(tool => tool?.name === commentTool));
  }

  async sendFeedback(content: string) {
    if (this.closed || this.disconnected) throw new Error("Reopen this session before sending feedback.");
    const queued = await this.session.sendFeedback(content);
    this.refreshTotals();
    void this.reload().catch(error => this.failed(error));
    return queued;
  }

  private failed(error: unknown, action?: string) {
    this.send({ type: "error", message: String(error), action });
  }

  private sendTranscriptSettings() {
    const config = vscode.workspace.getConfiguration("polytoken");
    this.send({ type: "transcriptSettings", settings: {
      autoHideThoughts: config.get("autoHideThoughts", transcriptDefaults.autoHideThoughts),
      autoCollapseShell: config.get("autoCollapseShell", transcriptDefaults.autoCollapseShell),
      autoCollapseEdits: config.get("autoCollapseEdits", transcriptDefaults.autoCollapseEdits),
    } });
  }

  private async sendAvatar() {
    const revision = ++this.avatarRevision;
    let githubId: string | undefined;
    if (vscode.workspace.getConfiguration("polytoken").get("githubAvatar", true)) {
      try {
        const accounts = await vscode.authentication.getAccounts("github");
        if (accounts.length === 1 && /^\d+$/.test(accounts[0].id)) githubId = accounts[0].id;
      } catch {
        // GitHub authentication is optional, including on VS Code forks.
      }
    }
    if (revision === this.avatarRevision) this.send({ type: "avatar", githubId });
  }

  private async loadSettings() {
    const revision = ++this.settingsRevision;
    const settings = await this.session.settings();
    if (revision === this.settingsRevision) this.send({ type: "settings", settings });
    return settings;
  }

  private async changeSetting(name: string, value: string) {
    if (!isSetting(name) || typeof value !== "string") throw new Error("Invalid session setting.");
    if (this.changingSetting) throw new Error("Wait for the current setting change to finish.");
    this.changingSetting = true;
    try {
      const settings = await this.loadSettings();
      const control = settings[name];
      if (!control?.options.length) throw new Error(`${name} is unavailable for this session.`);
      if (!value) {
        const choice = await vscode.window.showQuickPick(control.options.map(option => ({
          ...option, description: option.value === control.value ? "Current" : option.value,
        })), { title: `Polytoken: ${name}` });
        if (!choice) return;
        value = choice.value;
      }
      const choice = control.options.find(option => option.value === value);
      if (!choice) throw new Error(`Unknown ${name}: ${value}. Use the selector to see available options.`);
      if (value === control.value) return;
      if (name === "permission" && await vscode.window.showWarningMessage(
        `Change permission policy to ${choice.label}?`,
        { modal: true, detail: `Session ${this.session.id} (${control.value} → ${value}). ${value.startsWith("bypass") ? "Bypass modes allow tools to run without asking. " : ""}Affects all clients attached to this session.` },
        "Change Policy") !== "Change Policy") return;
      if (this.closed || this.disconnected) return;
      await this.session.setSetting(name, value);
    } finally {
      this.changingSetting = false;
      if (!this.closed && !this.disconnected) await this.loadSettings();
    }
  }

  private async rewind(request?: string | Extract<WebviewMessage, { type: "rewind" }>) {
    if (this.rewinding || this.closed || this.disconnected) return;
    if (this.historyStart) await this.loadHistory();
    const snapshot = this.snapshot;
    if (!snapshot || snapshot.status !== "idle") throw new Error("Wait for the turn to finish before rewinding.");
    if (!snapshot.historyRevision) throw new Error("Refresh the session before rewinding.");
    if (typeof request === "object" && request.revision !== snapshot.historyRevision) {
      throw new Error("Session history changed. Select the rewind point again.");
    }
    const choices = snapshot.messages.flatMap(message => {
      if (!("rewind" in message) || !message.rewind) return [];
      const label = message.kind === "tool" ? `Re-ask: ${message.brief || "Question"}` :
        message.kind === "compaction" ? `Compaction: ${message.summary || "Context compacted"}` :
        message.text || "(image prompt)";
      return [{
        label: label.trim().replace(/\s+/g, " ").slice(0, 140),
        description: message.timestamp ? new Date(message.timestamp).toLocaleString() : undefined,
        messageId: message.id, point: message.rewind,
        promptId: message.kind === "user" ? message.promptId : undefined,
        text: message.kind === "user" ? promptDraft(message.text) : undefined,
      }];
    }).reverse();
    if (!choices.length) throw new Error("Nothing to rewind to.");
    this.rewinding = true;
    try {
      const target = typeof request === "string" ? choices.find(choice => choice.promptId === request)
        : request ? choices.find(choice => choice.messageId === request.messageId)
        : await vscode.window.showQuickPick(choices, { title: "Rewind session", placeHolder: "Select a prompt, context change, facet switch, or question" });
      if (!target) {
        if (request) throw new Error("That rewind point is no longer available.");
        return;
      }
      const action = target.point.callId ? "Rewind and Re-ask" : "Rewind";
      const answer = await vscode.window.showWarningMessage(`${action}?`, {
        modal: true,
        detail: `${target.label}\n\n` +
          (target.point.batch ? `This discards the entire tool batch: ${target.point.batch}.\n\n` : "") +
          "Restores the session, todos, and flagged files to just before this point for all clients, discarding later history. Files on disk stay unchanged." +
          (target.point.callId ? " The model will re-ask the original question." : ""),
      }, action);
      if (answer !== action || this.closed || this.disconnected) return;
      await this.session.rewind(target.point, snapshot.historyRevision);
      this.send({ type: "rewound", text: target.text });
    } finally {
      this.rewinding = false;
    }
  }

  revealMessage(hit: SearchHit, query: string) {
    this.searchTarget = { hit, query };
    if (this.published) this.revealTarget();
  }

  revealSource(source: TranscriptQuote) {
    this.searchTarget = { source };
    if (this.published) this.revealTarget();
  }

  private matchesSource(source: TranscriptQuote) {
    const row = this.snapshot?.messages.find(row => row.id === source.id);
    if (source.diff === undefined) {
      const p = source.passage;
      return row?.kind === "assistant" && (p === undefined || !!p && Number.isSafeInteger(p.block) && p.block >= 0 &&
        Number.isSafeInteger(p.start) && p.start >= 0 && Number.isSafeInteger(p.length) && p.length > 0);
    }
    if (!source.diff || row?.kind !== "tool" || !row.diff) return false;
    const current = diffQuote(row.diff, source.diff.file, source.diff.index);
    return current?.quote === source.quote && isDeepStrictEqual(current?.diff, source.diff);
  }

  editContext(callId: string, worker?: string) {
    const rows = this.snapshot?.messages;
    if (!rows) return;
    const plan = !!this.snapshot?.plan;
    if (worker) {
      const launch = rows.find(row => row.kind === "tool" && row.spawnHandles?.includes(worker));
      const prompt = launch?.kind === "tool" ? launch.input.find(field => field.label === "prompt")?.value : undefined;
      return { plan, row: launch, prompt };
    }
    const index = rows.findIndex(row => "editCallId" in row && row.editCallId === callId);
    for (let i = index - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind === "user" || row.kind === "compaction") break;
      if (row.kind === "tool" || row.kind === "assistant" || (row.kind === "shell" && row.source === "Agent")) {
        return { plan, row };
      }
    }
    return { plan };
  }

  revealEdit(callId: string, worker?: string, context = false) {
    this.searchTarget = { callId, worker, context };
    if (this.published) this.revealTarget();
  }

  private revealTarget() {
    if (!this.searchTarget || !this.snapshot) return;
    if (this.historyStart) {
      if (!this.wantFullHistory) void this.loadHistory().catch(error => this.failed(error));
      return;
    }
    const target = this.searchTarget;
    this.searchTarget = undefined;
    if ("source" in target) {
      if (!this.matchesSource(target.source)) return this.failed("The original passage is no longer in this transcript.");
      const { id, quote, diff } = target.source;
      const query = quote.trim().split(/\r?\n/, 1)[0].slice(0, 160);
      return this.send({ type: "revealMessage", id, query, ...(diff && { diffRow: `${diff.file}:${diff.index}` }) });
    }
    if ("callId" in target && target.context) {
      const row = this.editContext(target.callId, target.worker)?.row;
      if (!row) return this.failed("No earlier agent context is available for this edit.");
      return this.send({ type: "revealMessage", id: row.id, query: "" });
    }
    if ("worker" in target && target.worker) {
      this.monitor.revealEdit(target.worker, target.callId);
      return;
    }
    const query = "query" in target ? target.query : "";
    const row = "hit" in target ? matchingRow(this.snapshot.messages, target.hit, query) :
      this.snapshot.messages.find(message => "editCallId" in message && message.editCallId === target.callId);
    if (row) this.send({ type: "revealMessage", id: row.id, query });
    else this.failed("The matching message is no longer in this transcript.");
  }

  private publishSnapshot() {
    if (!this.panelReady || !this.snapshot || this.disconnected) return;
    const messages = this.diagnostics.merge(this.snapshot.messages);
    const previous = this.published;
    let keep = 0;
    if (previous === messages) keep = messages.length;
    else if (previous) {
      const end = Math.min(previous.length, messages.length);
      while (keep < end && (previous[keep] === messages[keep] || isDeepStrictEqual(previous[keep], messages[keep]))) keep++;
    }
    // A result can update an earlier tool row; IDs alone don't imply equal content.
    this.published = messages;
    const interruptedQueue = [];
    for (const [id, item] of this.draft.queued) {
      if (this.daemonEpoch && item.epoch !== this.daemonEpoch) {
        interruptedQueue.push({ id, preview: item.text.slice(0, 80) || item.files[0]?.name || "Selection" });
      }
    }
    this.send({ type: "snapshot", sequence: ++this.sequence, keep: keep || undefined, streamGroup: this.publishedGroup,
      session: { ...this.snapshot, interruptedQueue, messages: keep ? messages.slice(keep) : messages } });
    this.revealTarget();
  }

  private async refreshDiagnostics() {
    const revision = ++this.diagnosticRevision;
    const data = await this.session.diagnostics().catch(() => {
      throw new Error("Could not read session diagnostics. Use /refresh to retry.");
    });
    if (revision === this.diagnosticRevision) {
      this.diagnostics.update(this.snapshot?.messages.at(-1)?.id, data);
      this.publishSnapshot();
    }
    return data;
  }

  private updateDiagnostics() {
    const source = this.session;
    void this.refreshDiagnostics().catch(error => {
      if (source !== this.live?.session) return;
      this.diagnostics.add(this.snapshot?.messages.at(-1)?.id, "error", String(error));
      this.publishSnapshot();
    });
  }

  private async manageServer(data: Diagnostics, args: string) {
    if (!data.servers.length) return "No MCP servers configured.";
    const [name, requested, extra] = args.split(/\s+/);
    if (extra) throw new Error("Use /mcp SERVER [enable|disable|reconnect|disconnect].");
    let selected = data.servers.find(server => server.server_name === name);
    if (!name) {
      const items = data.servers.map(server => ({ label: server.server_name, description: serverStatus(server), server }));
      const choice = await vscode.window.showQuickPick([...items, { label: "Show all in thread" }], {
        title: "Polytoken · MCP servers", placeHolder: "Select a server to manage its connection",
      });
      if (!choice) return "";
      if (!("server" in choice)) return items.map(item => `MCP ${item.label}: ${item.description}`).join("\n");
      selected = choice.server;
    }
    if (!selected) throw new Error("Unknown MCP server. Use /mcp to see configured servers.");
    const server = selected.server_name;
    const options = selected.status === "disabled" ? ["enable"] :
      selected.status === "connected" || selected.status === "reconnecting" ? ["disconnect", "disable"] : ["reconnect", "disable"];
    const action = requested ?? await vscode.window.showQuickPick(options, {
      title: `MCP · ${server} · ${serverStatus(selected)}`,
      placeHolder: "Choose a connection action",
    });
    if (!action) return "";
    if (!options.includes(action)) throw new Error(`Available actions for ${server}: ${options.join(", ")}.`);
    const confirm = action[0].toUpperCase() + action.slice(1);
    const detail = action === "enable" || action === "reconnect"
      ? "Starts a configured local process or connects to a remote MCP server on the workspace host."
      : "Tools from this server will be unavailable to all clients in this session.";
    if (await vscode.window.showWarningMessage(`${confirm} MCP server ${server}?`, { modal: true, detail }, confirm) !== confirm ||
        this.closed || this.disconnected) return "";
    try {
      await this.session.changeMcpServer(server, action);
    } catch {
      throw new Error(`MCP ${server}: ${action} failed. Check /mcp for the current status.`);
    }
    this.updateDiagnostics();
    return `MCP ${server}: ${action} requested`;
  }

  private async changeModelOption(args: string) {
    const state = modelOptions(await this.session.modelOptions());
    if (args === "status" || (!args && !state.options.length)) return state.report;
    const [key, input, extra] = args.split(/\s+/);
    if (extra) throw new Error("Use /model-option KEY VALUE or /model-option KEY inherit.");
    let option = state.options.find(item => item.key === key || item.declaration?.key_aliases.includes(key));
    if (!key) {
      const items = state.options.map(item => ({ label: item.key, description: item.description, option: item }));
      const choice = await vscode.window.showQuickPick([...items, { label: "Show status in thread" }], {
        title: `Model options · ${state.model}`, placeHolder: "Choose a request option",
      });
      if (!choice) return "";
      if (!("option" in choice)) return state.report;
      option = choice.option;
    }
    if (!option) throw new Error(`Unknown option for ${state.model}. Use /model-option status to see the available options.`);
    let value: string | boolean | undefined;
    if (input) {
      value = optionValue(option, input);
    } else {
      const choices = option.values.map(value => ({
        label: String(value), description: value === option.explicit ? "Current override" : "", value,
      }));
      const selected = await vscode.window.showQuickPick([...choices, {
        label: "Inherit", description: String(option.defaultValue ?? "Provider default"), value: undefined,
      }], { title: `${state.model} · ${option.key}`, placeHolder: option.description });
      if (!selected) return "";
      value = selected.value;
    }
    if (this.closed || this.disconnected) return "";
    if (value === option.explicit) return `${option.key}: ${option.description}`;
    if (this.changingSetting) throw new Error("Wait for the current setting change to finish.");
    this.changingSetting = true;
    try {
      await this.session.setModelOption(state.model, option.key, value);
      return modelOptions(await this.session.modelOptions()).report;
    } finally {
      this.changingSetting = false;
    }
  }

  private async sessionControl(name: "notifications" | "auto-handoff", args: string) {
    const handoff = name === "auto-handoff";
    const label = handoff ? "Automatic plan handoff" : "Notification auto-drain";
    const state: { enabled: boolean; config_default?: boolean } = handoff ? { enabled: await this.session.planHandoff() }
      : await this.session.notificationAutodrain();
    const describe = (enabled: boolean) => {
      const status = `${label}: ${enabled ? "on" : "off"}`;
      if (handoff) return enabled && !this.snapshot?.autoHandoffActive ? `${status} · inactive in this facet` : status;
      const count = this.snapshot?.notificationCount;
      return `${status}${count === undefined ? "" : ` · ${count} pending`} · configured default: ${state.config_default ? "on" : "off"}`;
    };
    if (args === "status") return describe(state.enabled);
    const detail = handoff
      ? "Lets the agent move from planning to implementation without waiting for your review when the facet supports plan handoff."
      : "Lets background notifications start agent work automatically instead of waiting for your next prompt.";
    const choice = args || (await vscode.window.showQuickPick([
      { label: "On", value: "on", description: state.enabled ? "Current" : "", detail },
      { label: "Off", value: "off", description: state.enabled ? "" : "Current" },
    ], { title: describe(state.enabled), placeHolder: "Applies to all clients of this session" }))?.value;
    if (!choice || this.closed || this.disconnected) return "";
    const enabled = choice === "on";
    if (enabled === state.enabled) return describe(enabled);
    if (enabled) {
      const answer = await vscode.window.showWarningMessage(`Enable ${label.toLowerCase()}?`, {
        modal: true, detail: `${detail}\n\nThis affects all clients of session ${this.session.id}.`,
      }, "Enable");
      if (answer !== "Enable" || this.closed || this.disconnected) return "";
    }
    if (this.changingSetting) throw new Error("Wait for the current setting change to finish.");
    this.changingSetting = true;
    try {
      if (handoff) {
        await this.session.planHandoff(enabled);
      } else {
        const updated = await this.session.notificationAutodrain(enabled);
        if (updated.enabled !== enabled) throw new Error("Could not update notification auto-drain.");
      }
      await this.reload();
      return describe(enabled);
    } finally {
      this.changingSetting = false;
    }
  }

  private async inspectSession() {
    if (this.closed) return;
    if (this.disconnected) return this.showReport(true, "");
    if (!this.snapshot) return;
    const items = [
      { label: "Session details", name: "session", description: this.session.id },
      { label: "Model options", name: "model-option", description: this.snapshot.model },
      { label: "Background notifications", name: "notifications",
        description: this.snapshot.notificationCount === undefined ? undefined : `${this.snapshot.notificationCount} pending` },
      { label: "Automatic plan handoff", name: "auto-handoff", description: this.snapshot.autoHandoffActive ? "Active" : "Configure" },
      { label: "Providers", name: "providers", description: this.snapshot.model },
      { label: "MCP servers", name: "mcp", description: "Status and connection controls" },
      { label: "Effective tools", name: "tools", description: this.snapshot.facet },
      { label: "Plugins", name: "plugins" },
      { label: "Language servers", name: "lsp" },
      { label: "Diagnostics", name: "diagnostics", description: "Preview and copy locally" },
      { label: "Feedback", name: "feedback", description: "VS Code extension or Polytoken" },
    ] as const;
    const item = await vscode.window.showQuickPick(items, { title: "Polytoken · Inspect session" });
    if (!item || this.closed || this.disconnected) return;
    if (item.name === "session") {
      this.diagnostics.add(this.snapshot.messages.at(-1)?.id, "info", sessionReport(this.snapshot));
      this.publishSnapshot();
    } else {
      await this.runCommand({ name: item.name, args: "" });
    }
  }

  private async showReport(diagnosticsOnly: boolean, draft: string) {
    const snapshot = this.disconnected && this.snapshot ? { ...this.snapshot, status: "disconnected" as const } : this.snapshot;
    const diagnostics = await diagnosticSummary(this.live?.session, snapshot);
    this.send({ type: "report", diagnosticsOnly, diagnostics, draft });
  }

  private async searchPrompts() {
    if (!this.snapshot || this.closed || this.disconnected) return;
    if (this.historyStart) await this.loadHistory();
    const entries = promptHistory(this.snapshot.messages);
    if (!entries.length) {
      void vscode.window.showInformationMessage("No previous text prompts in this session.");
      return;
    }
    const selected = await vscode.window.showQuickPick(entries.map(entry => ({
      label: entry.text.replace(/\s+/g, " ").trim().replaceAll("$(", "\\$("),
      description: entry.timestamp ? new Date(entry.timestamp).toLocaleString() : undefined,
      text: entry.text,
    })), {
      title: "Polytoken · Prompt history",
      placeHolder: "Search prompts · Enter loads into composer",
    });
    if (!this.closed) this.send({ type: "recalled", text: selected?.text });
  }

  private async runCommand({ name, args }: NonNullable<ReturnType<typeof parseCommand>>): Promise<string> {
    switch (name) {
      case "history": await this.searchPrompts(); return "";
      case "inspect": await this.inspectSession(); return "";
      case "feedback": case "diagnostics": await this.showReport(name === "diagnostics", args); return "";
      case "notifications": case "auto-handoff": case "model-option": case "plugins": case "lsp": case "tools": case "mcp": case "providers": {
        try {
          let text: string;
          if (name === "notifications" || name === "auto-handoff") {
            text = await this.sessionControl(name, args);
          } else if (name === "model-option") {
            text = await this.changeModelOption(args);
          } else if (name === "mcp" || name === "providers") {
            const data = await this.refreshDiagnostics();
            text = name === "mcp" ? await this.manageServer(data, args) : providerReport(data);
          } else {
            text = inspectionReport(name, await this.session.inspect(name), args);
          }
          if (text) this.diagnostics.add(this.snapshot?.messages.at(-1)?.id, "info", text);
        } catch (error) {
          this.diagnostics.add(this.snapshot?.messages.at(-1)?.id, "error", String(error));
        }
        this.publishSnapshot();
        return "";
      }
      case "help": {
        const matches = commands.filter(command => !args || command.name === args.replace(/^\//, ""));
        return matches.map(command => `/${command.name}   ${command.description}`).join("\n") || "No such command.";
      }
      case "model": case "reasoning": case "facet": case "permissions":
        await this.changeSetting(name === "permissions" ? "permission" : name, args);
        return "";
      case "detach": this.panel.dispose(); return "";
      case "tui": await openTui({ projectPath: this.projectPath, sessionId: this.session.id }); return "";
      case "refresh": this.refresh(); this.refreshTotals(); await Promise.all([this.approvals.refresh(), this.loadSettings(), this.refreshDiagnostics()]); return "";
      case "pins": return this.snapshot?.flags.map(file => `${file.mode}: ${file.path}`).join("\n") || "No flagged files.";
      case "plan": await this.showPlan(); return "";
      case "rewind": await this.rewind(args || undefined); return "";
      case "todo": {
        const todos = this.snapshot?.todos ?? [];
        if (!args) return todos.map(todo => `${todo.id} · ${todo.status} · ${todo.title}`).join("\n") || "No todos.";
        const todo = todos.find(item => item.id === Number(args.split(/\s+/).at(-1)));
        if (!todo) throw new Error("Unknown todo. Use /todo to list the current IDs.");
        if (!args.startsWith("delete")) return `${todo.title} · ${todo.status}\n${todo.description}`;
        await this.deleteTodo(todo.id);
        return "";
      }
      case "fyi": return this.snapshot?.updates.at(-1)?.text ?? "No status updates.";
      case "jobs": case "subagents": {
        const jobs = this.activity?.jobs.filter(job => name === "jobs" || job.subagentHandle) ?? [];
        if (!jobs.length) return "No matching jobs.";
        const selected = args ? jobs.find(job => job.handle === args || job.subagentHandle === args)
          : await vscode.window.showQuickPick(jobs.map(job => ({ label: job.title, description: job.status, handle: job.handle })));
        if (args && !selected) throw new Error(`Unknown job: ${args}`);
        if (selected) {
          this.monitor.select(selected.handle);
          this.send({ type: "showActivity" });
        }
        return "";
      }
      default: {
        if (name === "clear" || name === "reset-shell" || (name === "goal" && args === "clear")) {
          const action = name === "clear" ? "Clear working context" : name === "goal" ? "Clear goal" : "Reset shell";
          if (await vscode.window.showWarningMessage(`${action} for ${this.session.id}?`, { modal: true }, action) !== action) return "";
        }
        const result = await this.session.command(name, args);
        if (result.prompt) {
          await this.session.prompt(result.prompt);
          this.refreshTotals();
        }
        if (name === "title" || name === "star-session") this.refresh();
        if (name === "daemon-reload") await this.loadSettings();
        // The response only acknowledges admission. Progress comes from the event stream.
        return name === "compact" ? "" : result.message;
      }
    }
  }

  async showPlan(requestId?: string) {
    const text = requestId ? this.approvals.plan(requestId) : this.snapshot?.plan?.text;
    if (!text) throw new Error("No current plan is available.");
    const plan = this.snapshot?.plan;
    await this.plans.show(this.session.id, text, plan?.text === text ? plan.path : undefined,
      plan?.directory, (original, feedback) => this.submitReview(original, feedback));
  }

  private async submitReview(original: string, feedback: string) {
    if (this.closed || this.disconnected) throw new Error("Reopen this session and its plan before submitting.");
    await this.approvals.refresh();
    const handoff = this.pending?.decisions.find(request =>
      request.type === "interrogative" && request.interrogative_type === "plan_handoff");
    if (handoff) {
      if (this.approvals.plan(handoff.interrogative_id) !== original) {
        throw new Error("The agent submitted a different revision. Open the latest plan before reviewing.");
      }
      await this.approvals.respond(handoff.interrogative_id, {
        kind: "plan_handoff_answer", decision: { refuse: { feedback } },
      });
      return "Review submitted. Changes requested.";
    }
    const queued = await this.session.submitReview(feedback);
    return queued ? "Review queued for the agent." : "Review sent to the agent.";
  }

  private async deleteTodo(id: number) {
    const todo = this.snapshot?.todos.find(item => item.id === id);
    if (!todo) throw new Error("This todo is no longer available.");
    if (this.snapshot?.status !== "idle") throw new Error("Wait for the turn to finish before deleting a todo.");
    const choice = await vscode.window.showWarningMessage(`Delete todo #${id}?`, {
      modal: true, detail: todo.title,
    }, "Delete");
    if (choice !== "Delete" || this.closed || this.disconnected) return;
    if (!this.snapshot.todos.some(item => item.id === id && item.title === todo.title)) {
      throw new Error("The todo changed. Select it again.");
    }
    await this.session.deleteTodo(BigInt(todo.id));
    await this.reload();
  }

  private async runShell(command: string, shared: boolean) {
    if (this.closed || this.disconnected) throw new Error("Reconnect before running a command.");
    if (this.shellRunning) throw new Error("A shell command is already pending.");
    if (typeof command !== "string" || !command.trim() || typeof shared !== "boolean") throw new Error("Invalid shell command.");
    if (shared && this.snapshot?.status !== "idle") throw new Error("Wait for the turn to finish before sharing output.");
    this.shellRunning = true;
    try {
      const started = performance.now();
      const result = await this.session.localShell(command, shared);
      if (!shared) {
        const entry = localShellEntry(`private:${started}`, result, Math.round(performance.now() - started));
        this.diagnostics.append(this.snapshot?.messages.at(-1)?.id, entry);
        this.publishSnapshot();
      }
      this.send({ type: "shellFinished" });
      this.refreshTotals();
      void this.reload().catch(error => this.failed(error));
    } finally {
      this.shellRunning = false;
    }
  }

  private async receive(message: WebviewMessage) {
    switch (message?.type) {
      case "shareReport": {
        if (this.sharingReport) return;
        this.sharingReport = true;
        try {
          const result = await shareReport(this.live?.session, message.action, message.text);
          this.send({ type: "reportResult", message: result });
        } catch {
          this.send({ type: "reportResult", message: "Could not complete the action. You can still select and copy the text." });
        } finally {
          this.sharingReport = false;
        }
        return;
      }
      case "shell":
        return this.runShell(message.command, message.shared);
      case "deleteTodo":
        return this.deleteTodo(message.id);
      case "cancelCompaction":
        if (this.compaction?.active && this.compaction.id && message.id === this.compaction.id) {
          await this.session.cancelCompaction(message.id);
        }
        return;
      case "promptHistory":
        return this.searchPrompts();
      case "copyMessage":
        if (typeof message.text === "string") await vscode.env.clipboard.writeText(message.text);
        return;
      case "inspectSession":
        return this.inspectSession();
      case "searchFiles": {
        const { query } = message;
        if (typeof query !== "string" || query.length > 1024) return;
        const revision = ++this.searchRevision;
        try {
          const { files, building, truncated } = await this.session.searchFiles(query);
          if (revision === this.searchRevision) {
            this.send({ type: "fileMatches", matches: { query, files, building, truncated } });
          }
        } catch {
          if (revision === this.searchRevision) {
            this.send({ type: "fileMatches", matches: { query, files: [], building: false, truncated: false, failed: true } });
          }
        }
        return;
      }
      case "rewind":
        if (typeof message.messageId !== "string" || typeof message.revision !== "string") return;
        await this.rewind(message);
        return this.reload();
      case "highlight": {
        const { id, language, source } = message;
        if (!Number.isSafeInteger(id) || typeof language !== "string" || typeof source !== "string") return;
        try {
          const ranges = await native.highlight(language, source);
          this.send({ type: "highlightResult", id, ranges });
        } catch (error) {
          console.warn("Polytoken: syntax highlighting unavailable", error);
          this.send({ type: "highlightResult", id, ranges: [] });
        }
        return;
      }
      case "reconnect":
      case "resume":
        if (this.connection === "offline" && !this.closed) await this.reconnect(0, message.type === "resume");
        return;
      case "resync":
        this.published = undefined;
        return this.publishSnapshot();
      case "loadHistory":
        await this.loadEarlierHistory();
        this.send({ type: "historyLoaded" });
        return;
      case "loadFullHistory":
        await this.loadHistory();
        this.send({ type: "historyLoaded" });
        return;
      case "ready": {
        if (message.restoreReading) this.wantFullHistory = true;
        this.reviewPreview?.finish(false);
        this.panelReady = true;
        this.published = undefined;
        this.imageKey = undefined;
        this.historyTotal = undefined;
        if (this.compaction) this.send(this.compaction);
        this.sendTranscriptSettings();
        void this.sendAvatar();
        this.sendNotesStatus();
        this.send({ type: "draftRecovery", key: this.draft.recoveryKey });
        this.sendContext();
        this.sendFiles();
        if (this.disconnected) {
          if (this.snapshot) this.send({ type: "snapshot", session: this.snapshot, streamGroup: this.publishedGroup });
          return this.send({ type: "disconnected", retrying: this.connection === "reconnecting" });
        }
        const source = this.session;
        try {
          await this.reload();
        } catch (error) {
          // Without a first snapshot the composer cannot recover even if
          // the event stream stays open. Detach to trigger normal recovery.
          if (!this.closed && source === this.live?.session) source.detach();
          console.warn("Polytoken could not load the session", error);
          return;
        }
        if (!this.closed && !this.disconnected && source === this.session) this.refreshControls();
        return;
      }
      case "setting":
        await this.changeSetting(message.name, message.value);
        return this.reload();
      case "inspect":
        return this.monitor.select(message.handle);
      case "stopJob":
        if (this.closed || this.disconnected || typeof message.handle !== "string") return;
        try {
          await this.monitor.stop(message.handle);
        } catch (error) {
          void vscode.window.showErrorMessage(`Could not stop job ${message.handle}: ${error}`);
        }
        return;
      case "visibleJobs":
        if (Array.isArray(message.handles)) this.live?.monitor.visibleJobs(message.handles);
        return;
      case "revealAgent": {
        if (this.closed || this.disconnected) return;
        const job = this.activity?.jobs.find(item => item.handle === message.handle);
        if (message.handle !== null && (!job?.subagentHandle || this.activity?.selectedHandle !== job.handle ||
            this.activity.detail?.state !== "transcript")) return;
        const directory = job ? job.location : this.cwd;
        if (!directory) return;
        // Set the explicit target first so the monitor's synchronous update
        // doesn't also trigger automatic navigation.
        const reveal = this.workspaceFocus.reveal(this.projectPath, directory);
        this.monitor.setFocus(job?.subagentHandle ? { kind: "child", handle: job.subagentHandle } : { kind: "parent" });
        return reveal;
      }
      case "removeContext":
        this.excerpts.delete(message.id);
        await this.saveDraft();
        this.sendContext();
        return;
      case "pickFiles":
        return this.pickFiles();
      case "attachFiles":
        this.attachments.add(message.files);
        await this.saveDraft();
        return this.sendFiles();
      case "removeFile":
        return this.removeFile(message.id);
      case "restoreQueued":
      case "dismissQueued": {
        const item = this.draft.queued.get(message.id);
        if (!item || !this.daemonEpoch || item.epoch === this.daemonEpoch) return;
        if (message.type === "restoreQueued") {
          if (this.attachments.size || this.excerpts.size) throw new Error("Remove your current attachments before restoring.");
          this.draft.restoreParts(item);
          this.sendFiles();
          this.sendContext();
          this.send({ type: "recalled", text: item.text });
        }
        this.draft.queued.delete(message.id);
        this.publishSnapshot();
        await this.saveDraft();
        return;
      }
      case "withdraw": {
        const queue = this.snapshot?.queue;
        if (this.disconnected || !queue?.canWithdraw || queue.revision !== message.revision ||
            queue.items.at(-1)?.id !== message.newest || this.queueEvents.pending(message.newest) === false) {
          throw new Error("The queue changed. Check the latest message.");
        }
        if (this.attachments.size || this.excerpts.size) throw new Error("Send or remove your draft attachments before withdrawing.");
        // The dequeue event can clear our recovery copy before the HTTP
        // response arrives. Keep the original parts until withdrawal succeeds.
        const original = this.draft.queued.get(message.newest);
        const epoch = this.daemonEpoch;
        try {
          const item = await this.session.withdrawNewest(queue.revision);
          const local = original?.epoch === epoch && item.id === message.newest ? original : undefined;
          if (local) this.draft.restoreParts(local);
          else this.attachments.restoreImages(item.images ?? []);
          if (this.draft.queued.delete(item.id) || this.attachments.size || this.excerpts.size) await this.saveDraft();
          this.sendFiles();
          this.sendContext();
          this.send({ type: "withdrawn", content: local?.text ?? promptDraft(item.content) });
        } finally {
          void this.reload().catch(error => this.failed(error));
        }
        return;
      }
      case "commentTranscript": {
        const { source, comment } = message;
        if (this.closed || typeof source?.quote !== "string" || typeof comment !== "string") return;
        if (!this.matchesSource(source)) throw new Error("The original passage is no longer in this transcript.");
        this.review.addTranscript({ projectPath: this.projectPath, sessionId: this.sessionId }, source, comment);
        return;
      }
      case "replyDiscussion":
      case "resolveDiscussion":
        if (this.closed) return;
        return this.review.discuss({ projectPath: this.projectPath, sessionId: this.sessionId }, message);
      case "updateComment":
        if (this.closed) return;
        return this.review.updateComment({ projectPath: this.projectPath, sessionId: this.sessionId },
          message.key, message.comment);
      case "sendNotes":
        if (this.closed || this.disconnected) return;
        return this.review.submit({ projectPath: this.projectPath, sessionId: this.session.id },
          payload => this.previewReview(payload));
      case "confirmReview":
        if (this.reviewPreview && this.reviewPreview.id === message.id) this.reviewPreview.finish(message.send === true);
        return;
      case "send": {
        if (this.disconnected) throw new Error("Wait for the session to reconnect.");
        const source = this.session;
        if (typeof message.content !== "string" || !Array.isArray(message.files) || !Array.isArray(message.context)) return;
        const command = parseCommand(message.content);
        if (command) {
          const result = await this.runCommand(command);
          this.send({ type: "commandResult", message: result });
        } else {
          const ids = new Set(message.context);
          const excerpts = Array.from(ids, id => {
            const part = this.excerpts.get(id);
            if (!part) throw new Error("Selection context changed. Check the attachments before sending.");
            return part;
          });
          const prompt = message.content.replace(/^(\s*)\/\//, "$1/");
          const { images, content, files } = await this.attachments.prepare(message.files, this.sessionDirectory,
            [prompt, ...excerpts.map(part => formatExcerpt(part))].filter(Boolean).join("\n\n"), message.resized);
          if (this.closed || source !== this.live?.session) {
            throw new Error("Connection changed while preparing your message. Nothing was sent.");
          }
          const epoch = this.daemonEpoch;
          const events = this.queueEvents;
          const queueId = await source.sendMessage(content, images);
          const queued = !!queueId;
          // Drain can race the HTTP receipt. Only retain this tab's own inputs.
          if (queueId && epoch && events.pending(queueId) !== false) {
            this.draft.queued.set(queueId, { epoch, text: message.content, files, excerpts });
          }
          // Admission and cancellation are separate daemon operations. A
          // failed stop must never put an already delivered draft back.
          if (queued && message.interruptPromptId && message.interruptPromptId === this.promptId && source === this.live?.session) {
            void source.cancel(message.interruptPromptId).catch(error =>
              this.failed(`Message queued, but could not stop the current turn: ${error}`, "cancel"));
          }
          this.refreshTotals();
          for (const id of ids) this.excerpts.delete(id);
          for (const id of message.files) this.attachments.remove(id);
          if (ids.size || message.files.length || (queueId && epoch)) await this.saveDraft();
          if (ids.size) this.sendContext();
          if (message.files.length) this.sendFiles();
          this.send({ type: "sent", queued });
        }
        void this.reload().catch(error => this.failed(error));
        return;
      }
      case "cancel":
        if (this.promptId && this.promptId === message.promptId) await this.session.cancel(this.promptId);
        return this.reload();
      case "permission":
      case "answer":
        try {
          if (message.type === "permission") await this.approvals.answer(message.id, message.granted);
          else {
            const plan = this.approvals.plan(message.id);
            if (plan && this.plans.edited(this.session.id, plan) && "decision" in message.answer &&
                typeof message.answer.decision === "string" && message.answer.decision.startsWith("implement_")) {
              throw new Error("Submit your edited plan before implementing.");
            }
            const decision = "decision" in message.answer ? message.answer.decision : undefined;
            const refusal = decision && typeof decision === "object" && "refuse" in decision ? decision.refuse : undefined;
            if (plan && refusal && typeof refusal === "object" && "feedback" in refusal && typeof refusal.feedback === "string") {
              await this.plans.prepare(this.session.id, plan, refusal.feedback);
            }
            await this.approvals.respond(message.id, message.answer);
            if (plan && refusal) this.plans.submitted(this.session.id, plan);
          }
        } catch (error) {
          this.failed(error);
        }
        void this.approvals.refresh().catch(error => this.failed(error));
        return this.reload();
      case "openTui":
        return openTui({ projectPath: this.projectPath, sessionId: this.sessionId });
      case "openPlan":
        return this.showPlan(message.requestId);
      case "previewAttachment": {
        const preview = await attachmentPreview(message.path, this.stagedPaths).catch(() => undefined);
        return this.send({ type: "attachmentPreview", path: message.path, preview });
      }
      case "openAttachment":
        await checkedAttachment(message.path, this.stagedPaths);
        await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(message.path), vscode.ViewColumn.Beside);
        return;
      case "openFile": {
        const detail = this.activity?.detail;
        const childLink = detail?.state === "transcript" && detail.messages.some(entry =>
          entry.kind === "tool" && entry.locations.some(file => file.path === message.path));
        const changed = detail?.state === "transcript" && [detail.changes.tool, detail.changes.workspace]
          .some(group => group?.files.some(file => file.path === message.path));
        const pinned = this.snapshot?.flags.some(file => file.path === message.path) || this.snapshot?.goal?.path === message.path;
        if (!this.toolFiles.has(message.path) && !pinned && !childLink && !changed) {
          throw new Error("That file is no longer referenced by this session. Refresh the session and try again.");
        }
        if (message.path === this.snapshot?.plan?.path) return this.showPlan();
        return openLocation(this.projectPath, message);
      }
    }
  }

  private notify(kind: "input" | "completion" | "failure") {
    const mode = vscode.workspace.getConfiguration("polytoken").get<string>(`${kind}Notifications`, "background");
    if (mode === "off" || (mode === "background" && this.panel.active && vscode.window.state.focused)) return;
    const title = this.panel.title || this.sessionId;
    const action = "Open session";
    const notification = kind === "failure"
      ? vscode.window.showErrorMessage(`Polytoken turn failed: ${title}`, action)
      : vscode.window.showInformationMessage(
          kind === "input" ? `Polytoken needs your input: ${title}` : `Polytoken finished: ${title}`, action);
    void Promise.resolve(notification).then(choice => {
      if (choice === action && !this.closed) this.panel.reveal();
    }).catch(error => console.warn("Polytoken notification failed", error));
  }

  private async watch() {
    const edits = new Set<string>();
    for await (const event of events(this.session, () => {
      this.diagnostics.add(this.snapshot?.messages.at(-1)?.id, "warning", "An event could not be displayed. Refreshing the session.");
      this.historyTotal = undefined;
      void this.reload().catch(error => this.failed(error));
    })) {
      if (this.closed) return;
      this.queueEvents.observe(event);
      if (event.type.startsWith("pending_turn_input_") && this.draft.queued.size) {
        const before = this.draft.queued.size;
        for (const id of this.draft.queued.keys()) {
          if (this.queueEvents.pending(id) === false) this.draft.queued.delete(id);
        }
        if (before !== this.draft.queued.size) void this.saveDraft();
      }
      if (event.type === "turn_outcome_v1" && !event.subagent_handle && !event.superseded_by) {
        this.lastOutcome = turnIndicator(event.outcome);
        this.tree.activity.update(this.session.id, this.lastOutcome, this.lastOutcome !== "idle");
        if (this.lastOutcome === "completed") this.notify("completion");
        if (this.lastOutcome === "failed") this.notify("failure");
      }
      const notice = providerNotice(event);
      if (notice) {
        if (event.subagent_handle) {
          this.send({ type: "provider", notice: { ...notice, text: `${event.subagent_handle}: ${notice.text}` } });
        } else if (notice.level === "error" && typeof event.prompt_id === "string") {
          // The daemon can send the reason after it has already ended the turn.
          remember(this.failures, event.prompt_id as PromptId, notice.text, maxFailureDetails);
          this.historyTotal = undefined;
          void this.reload().catch(error => this.failed(error));
        } else {
          this.send({ type: "provider", notice });
        }
      }
      if (!event.subagent_handle && ["message_start", "turn_outcome_v1", "session_idle", "session_rewound"].includes(event.type)) {
        this.send({ type: "provider" });
      }
      const progress = compactionEvent(event);
      if (progress) {
        this.compaction = progress.active ? progress : undefined;
        this.send(progress);
        if (!progress.active) void this.reload().catch(error => this.failed(error));
        continue;
      }
      if (event.type === "tool_call" && typeof event.call_id === "string" && typeof event.name === "string" &&
          (editTools.has(event.name) || event.name === "shell_exec")) {
        edits.add(event.call_id);
      }
      if (event.type === "tool_result" && typeof event.call_id === "string" && edits.delete(event.call_id) && !event.is_error) this.refreshTotals(3000);
      if (event.type === "session_idle") {
        edits.clear();
        this.refreshTotals();
      }
      const handle = event.subagent_handle ?? undefined;
      if (event.type === "content_block_delta") {
        const part = streamPart(event.delta);
        if (part && (!handle || this.monitor.inspectingChild(handle))) {
          this.send({ type: "stream", handle, part, group: handle ? this.monitor.streamGroup : this.streamGroup });
        }
        continue;
      }
      // A tool call closes a streamed response, but the webview may still
      // be waiting for the history that replaces it. Never clear it early.
      const reset = ["session_rewound", "context_cleared", "turn_cancelled"].includes(event.type);
      if (reset || ["message_start", "tool_call", "message_complete", "turn_outcome_v1", "session_idle"].includes(event.type)) {
        if (!handle) {
          this.streamGroup++;
          this.pendingCall = event.type === "tool_call" && typeof event.call_id === "string" ? event.call_id : undefined;
          if (reset) this.send({ type: "stream", group: this.streamGroup, part: null });
        } else if (this.monitor.inspectingChild(handle)) {
          this.monitor.streamGroup++;
          if (reset) this.send({ type: "stream", handle, group: this.monitor.streamGroup, part: null });
        }
      }
      if (event.type.startsWith("job_") || event.type.startsWith("subagent_") ||
          event.source_subagent_handle || (event.subagent_handle &&
          ["message_complete", "tool_call", "tool_result"].includes(event.type))) {
        this.monitor.refresh();
      }
      if (event.subagent_handle && !["interrogative", "interrogative_withdrawn", "ask_user_question"].includes(event.type)) continue;
      if (event.type === "notification_queued") {
        const notification = queuedNotice(event);
        if (notification) {
          this.diagnostics.append(this.snapshot?.messages.at(-1)?.id, notification);
          this.publishSnapshot();
        }
      }
      if (["interrogative", "interrogative_withdrawn", "ask_user_question", "session_idle",
           "turn_outcome_v1", "tool_result", "context_cleared"].includes(event.type)) {
        void this.approvals.refresh().catch(error => this.failed(error));
      }
      if (["model_switch", "facet_switch", "model_options_changed", "permission_monitor_switch",
           "reload_completed", "daemon_catalog_changed"].includes(event.type)) {
        void this.loadSettings().catch(error => this.failed(error));
      }
      if (["session_rewound", "context_cleared"].includes(event.type)) this.monitor.reset();
      if (event.type === "session_rewound") {
        this.historyTotal = undefined;
        this.diagnostics.clear();
        this.refresh();
        void Promise.all([this.approvals.refresh(), this.loadSettings()]).catch(error => this.failed(error));
      }
      if (event.type === "mcp_server_catalog_shrank") {
        this.diagnostics.add(this.snapshot?.messages.at(-1)?.id, "warning", `MCP ${event.server_name}: fewer tools available`);
        this.publishSnapshot();
      }
      if (event.type.startsWith("mcp_server_") || ["session_rewound", "reload_completed", "daemon_catalog_changed"].includes(event.type)) {
        this.updateDiagnostics();
      }
      if (["message_start", "message_complete", "turn_outcome_v1", "session_idle",
        "notification_queued", "notifications_drained", "notification_autodrain_switch", "subagent_started", "subagent_completed",
        "pending_turn_input_queued", "pending_turn_input_dequeued", "pending_turn_input_drained", "pending_turn_input_discarded",
        "session_state_changed", "session_title_changed", "session_rewound", "context_cleared", "goal_driver_update", "systemic_failure_changed_v1",
        "tool_call", "tool_result", "interrogative", "interrogative_withdrawn", "ask_user_question",
        "model_switch", "facet_switch"].includes(event.type)) {
        if (event.type === "session_title_changed") this.refresh();
        void this.reload().catch(error => this.failed(error));
      }
    }
  }

  private async readSnapshot(source: Session) {
    const group = this.streamGroup;
    const call = this.pendingCall;
    const full = this.wantFullHistory || this.searchTarget !== undefined;
    const previous = source === this.live?.session && this.historyTotal !== undefined &&
      !(full && this.historyStart) ? this.snapshot : undefined;
    const prefix = previous ? this.prefix : undefined;
    const recent = !full && !this.snapshot && this.panelReady;
    const raw = await source.snapshot(previous?.historyRevision, this.historyTotal, prefix?.turn, recent);
    const { history } = raw;
    const offset = raw.historyOffset ?? 0;
    const start = history === null || (offset > 0 && prefix) ? this.historyStart : offset;
    const projection = history === null ? undefined :
      projectTranscript(history, this.failures, offset ? prefix : undefined, offset);
    const session = sessionFromNative(raw,
      { id: this.sessionId, projectPath: this.projectPath }, this.failures, this.queueEvents,
      projection?.messages ?? previous?.messages);
    session.earlierHistory = start > 0;
    const directory = raw.state.session_dir;
    const root = directory && directory !== this.sessionDirectory
      ? await realpath(directory).catch(() => directory) : directory;
    session.notificationCount = await notificationCount(root, source.id);
    const epoch = typeof raw.sync?.daemon_epoch === "string" ? raw.sync.daemon_epoch : undefined;
    const waiting = call && session.status === "busy" && !history?.some(row =>
      record(row) && row.type === "assistant" && Array.isArray(row.blocks) &&
      row.blocks.some(block => block?.type === "tool_use" && block.id === call));
    return { session, root, history, epoch, projection, offset, start,
      streamGroup: waiting ? this.publishedGroup : group };
  }

  private applySnapshot({ session, root, history, epoch, projection, offset, start, streamGroup }: Awaited<ReturnType<Conversation["readSnapshot"]>>) {
    this.publishedGroup = streamGroup;
    if (streamGroup === this.streamGroup) this.pendingCall = undefined;
    this.daemonEpoch = epoch;
    const priorStart = this.historyStart;
    this.historyStart = start;
    if (!!priorStart !== !!start) {
      this.monitor.setIndexer(!start && this.attribution?.enabled ? this.indexWorker : undefined);
    }
    if (history !== null) {
      if (!start) this.historyRows = undefined;
      else if (offset === start) this.historyRows = history;
      else if (this.historyRows && offset >= start && offset <= start + this.historyRows.length) {
        this.historyRows = this.historyRows.slice(0, offset - start).concat(history);
      } else this.historyRows = undefined;
      if (!start) {
        void this.review.syncReplies({ projectPath: this.projectPath, sessionId: session.id }, session.messages)
          .catch(error => console.warn("Polytoken: could not restore comments", error));
      }
      this.historyTotal = offset + history.length;
      this.prefix = projection?.checkpoint;
      this.lastOutcome = "idle";
      for (let i = history.length - 1; i >= 0; i--) {
        const row = history[i];
        if (!record(row)) continue;
        if (row.type === "user") break;
        if (row.type === "turn_outcome_v1") {
          this.lastOutcome = turnIndicator(row.superseded_by ? undefined : row.outcome);
          break;
        }
      }
      const retained = root === this.sessionDirectory ? projection?.retained : 0;
      this.sessionDirectory = root;
      this.stagedPaths = root ? presentAttachments(session.messages, root, retained) : new Set();
      this.toolFiles.clear();
      for (const message of session.messages) {
        if (message.kind === "tool") for (const file of message.locations) this.toolFiles.add(file.path);
      }
    }
    session.cwd = resolve(this.projectPath, session.cwd ?? ".");
    const changed = session.cwd !== this.cwd || session.sourceControl?.kind !== this.snapshot?.sourceControl?.kind;
    this.snapshot = session;
    this.updateIndicator();
    this.cwd = session.cwd;
    this.focusDirectory();
    this.monitor.refresh(projection?.references);
    if (history !== null && !start) this.attribution?.index(this.projectPath, session, this.monitor.workerHandles);
    this.promptId = session.promptId;
    this.panel.title = session.title || this.session.id;
    this.publishSnapshot();
    if (projection) void this.sendPromptImages(projection.references);
    if (changed) this.refreshTotals();
  }

  get hasPartialHistory() { return !this.snapshot || this.historyStart > 0; }

  private async loadEarlierHistory() {
    const source = this.live?.session;
    if (!source) return;
    await this.loading?.done;
    if (this.closed || source !== this.live?.session) return;
    const start = this.historyStart;
    if (!start) return;
    const revision = this.snapshot?.historyRevision;
    if (!revision || !this.historyRows) return this.loadHistory();
    const page = await source.historyBefore(start, revision);
    await this.loading?.done;
    if (this.closed || source !== this.live?.session || this.historyStart !== start) return;
    const snapshot = this.snapshot;
    if (!page || snapshot?.historyRevision !== revision || page.historyTotal !== this.historyTotal ||
        !this.historyRows) return this.loadHistory();
    // A page can split a tool call from its result. Reproject the joined rows
    // without advancing the live stream past the last published snapshot.
    const history = page.history.concat(this.historyRows);
    const offset = page.historyOffset;
    const projection = projectTranscript(history, this.failures, undefined, offset);
    const session = { ...snapshot, messages: projection.messages, earlierHistory: offset > 0 };
    this.applySnapshot({ session, root: this.sessionDirectory, epoch: this.daemonEpoch, history,
      projection, offset, start: offset, streamGroup: this.publishedGroup });
  }

  private async loadHistory() {
    this.wantFullHistory = true;
    if (!this.historyStart) return;
    try {
      await this.reload();
    } catch (error) {
      this.wantFullHistory = false;
      throw error;
    }
  }

  private reload(): Promise<void> {
    if (this.closed || this.disconnected) return Promise.resolve();
    const source = this.session;
    this.dirty = true;
    if (this.loading?.source === source) return this.loading.done;
    const done = this.drainSnapshots(source);
    this.loading = { source, done };
    return done;
  }

  private async drainSnapshots(source: Session) {
    try {
      while (this.dirty && !this.closed && !this.disconnected && this.session === source) {
        this.dirty = false;
        try {
          const state = await this.readSnapshot(source);
          if (this.closed || this.disconnected || this.session !== source) return;
          if (!this.dirty) this.applySnapshot(state);
        } catch (error) {
          if (!this.dirty && !this.disconnected && this.session === source) throw error;
        }
      }
    } finally {
      if (this.loading?.source === source) this.loading = undefined;
    }
  }
}
