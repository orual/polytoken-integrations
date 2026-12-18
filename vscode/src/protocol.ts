import type { Activity, ChangedFile, ChangesOverview, MonitorDetail, MonitorJob } from "./monitor";
import type { Diagnostic } from "./diagnostics";
import { agentShellEntry, localShellEntry, type ShellEntry } from "./shell";
import { providerNotice, type ProviderNotice } from "./provider";
import type { Pending } from "./permissions";
import type { Excerpt } from "./selection";
import { settingNames, type Settings } from "./commands";
import { parseDecision, type DecisionRequest } from "./decision";
import type { RewindPoint as NativeRewindPoint } from "../native";
import { inputDiff, patchDiff, previewDiff, type DiffAnchor, type DiffFile, type DiffView } from "./diff";

export type SessionStatus = "connecting" | "idle" | "busy" | "disconnected";

export const maxAttachmentBytes = 20 * 1024 * 1024;
export const maxFileImageBytes = 5_000_000;
export const maxAttachments = 16;
export interface AttachmentInfo { id: number; name: string; size: number; preview?: string }
export interface StagedPrompt { caption: string; files: { name: string; path: string; image: boolean }[] }
export interface FileMatches { query: string; files: string[]; building: boolean; truncated: boolean; failed?: boolean }
export interface InputQueue {
  revision: string;
  items: { id: string; preview: string; images: number }[];
  canWithdraw: boolean;
}

export interface ToolLocation { path: string; line?: number }
export type EditEntry = ToolEntry | ShellEntry;
type RewindPoint = NativeRewindPoint & { batch?: string };
export interface ToolEntry {
  rewind?: RewindPoint;
  id: string;
  kind: "tool";
  editCallId?: string;
  model?: string;
  title: string;
  brief?: string;
  spawnModel?: string;
  spawnHandles?: string[];
  reasoningEffort?: string;
  input: { label: string; value: string }[];
  text?: string;
  status: "Running" | "Completed" | "Failed" | "Interrupted";
  durationMs?: number;
  timestamp?: string;
  summary?: string;
  locations: ToolLocation[];
  diff?: DiffView;
}

export interface Notice {
  id: string;
  kind: "notice";
  text: string;
  timestamp?: string;
  rewind?: RewindPoint;
  detail?: string;
  model?: string;
  effort?: string;
  failed?: boolean;
}

export type TranscriptEntry =
  | Diagnostic
  | ShellEntry
  | { id: string; kind: "failure"; text: string; timestamp?: string }
  | { id: string; kind: "thought"; text: string; durationMs?: number; timestamp?: string; model?: string }
  | { id: string; kind: "user" | "assistant"; text: string; replyTo?: { id: string; quote: string; row: string }; staged?: StagedPrompt; timestamp?: string; model?: string; promptId?: string; rawIndex?: number; rewind?: RewindPoint }
  | { id: string; kind: "compaction"; summary?: string; timestamp?: string; agent?: string; rewind?: RewindPoint }
  | ToolEntry
  | Notice;

export interface ReferenceModel {
  label: string;
  levels: string[];
  defaultLevel?: string;
}

export interface SessionSnapshot {
  id: string;
  skills: string[];
  subagents: string[];
  referenceModels: ReferenceModel[];
  modelGroups: string[];
  queue?: InputQueue;
  interruptedQueue?: { id: string; preview: string }[];
  notificationCount?: number;
  autoHandoffActive: boolean;
  canQueue: boolean;
  historyRevision?: string;
  providerWait?: ProviderNotice;
  blocked?: string;
  projectPath?: string;
  cwd?: string;
  title: string;
  updates: { text: string; timestamp?: string }[];
  goal?: { summary: string; lifecycle: string; path?: string; reason?: string };
  status: SessionStatus;
  promptId?: string;
  usage?: { used: number; limit: number; estimated: boolean };
  sourceControl?: { kind: string; label: string; dirty?: boolean; ahead?: number; behind?: number };
  plan?: { text: string; path?: string; directory?: string };
  model?: string;
  facet?: string;
  messages: TranscriptEntry[];
  flags: { path: string; mode: "included" | "referenced" }[];
  todos: { id: number; title: string; description: string; status: "pending" | "in_progress" | "done" | "blocked" }[];
}

export interface StreamPart { kind: "thought" | "text"; text: string }
export type AutoHideThoughts = "always" | "whenDone" | "never";
export interface TranscriptSettings {
  autoHideThoughts: AutoHideThoughts;
  autoCollapseShell: boolean;
  autoCollapseEdits: boolean;
}
export const transcriptDefaults: TranscriptSettings = {
  autoHideThoughts: "whenDone", autoCollapseShell: true, autoCollapseEdits: false,
};
export type ReportAction = "copy" | "upstream";

export interface SnapshotMessage {
  type: "snapshot";
  session: SessionSnapshot;
  sequence?: number;
  /** Retain this many rows from the immediately preceding snapshot. */
  keep?: number;
}

export function restoreSnapshot(message: SnapshotMessage, previous: SessionSnapshot | null, sequence?: number) {
  const { session, keep } = message;
  if (keep === undefined) return session;
  if (!previous || previous.id !== session.id || sequence === undefined ||
      message.sequence !== sequence + 1 || keep > previous.messages.length) return;
  const messages = keep === previous.messages.length && !session.messages.length
    ? previous.messages : previous.messages.slice(0, keep).concat(session.messages);
  return { ...session, messages };
}

export interface TranscriptQuote {
  id: string;
  quote: string;
  diff?: DiffAnchor;
  passage?: { block: number; start: number; length: number };
}
export interface ReviewComment {
  key: string;
  source: TranscriptQuote;
  comment: string;
  discussion?: { resolved: boolean; sending?: boolean; error?: string };
}
export type DiscussionAction =
  | { type: "replyDiscussion"; key: string; text: string }
  | { type: "resolveDiscussion"; key: string; resolved: boolean };

export type HostMessage =
  | { type: "revealMessage"; id: string; query: string; diffRow?: string }
  | { type: "draftRecovery"; key?: string }
  | { type: "report"; diagnostics: string; draft: string; diagnosticsOnly: boolean }
  | { type: "reportResult"; message: string }
  | { type: "shellFinished" }
  | { type: "fileMatches"; matches: FileMatches }
  | { type: "promptImages"; images: Record<string, string[]> }
  | { type: "attachmentPreview"; path: string; preview?: string }
  | { type: "attachments"; files: AttachmentInfo[] }
  | { type: "withdrawn"; content: string }
  | { type: "recalled"; text?: string }
  | { type: "sent"; queued: boolean }
  | { type: "provider"; notice?: ProviderNotice }
  | { type: "transcriptSettings"; settings: TranscriptSettings }
  | { type: "showActivity" }
  | { type: "compaction"; text: string; active: boolean; id?: string }
  | { type: "rewound"; text?: string }
  | { type: "avatar"; githubId?: string }
  | { type: "diffTotals"; base: string; totals?: { added: number; removed: number } }
  | { type: "fileNotes"; count: number; submitting: boolean; comments: ReviewComment[] }
  | { type: "reviewPreview"; id: string; payload: string }
  | { type: "context"; excerpts: (Excerpt & { id: number })[] }
  | { type: "highlightResult"; id: number; ranges: { start: number; end: number; kind: string }[] }
  | { type: "pending"; pending: Pending }
  | { type: "settings"; settings: Settings }
  | { type: "commandResult"; message: string }
  | { type: "stream"; handle?: string; part: StreamPart | null }
  | { type: "activity"; activity: Activity }
  | SnapshotMessage
  | { type: "disconnected"; retrying: boolean }
  | { type: "error"; message: string; action?: string };

export type WebviewMessage =
  | { type: "resync" }
  | { type: "reconnect" }
  | { type: "resume" }
  | { type: "shareReport"; action: ReportAction; text: string }
  | { type: "shell"; command: string; shared: boolean }
  | { type: "deleteTodo"; id: number }
  | { type: "cancelCompaction"; id: string }
  | { type: "promptHistory" }
  | { type: "copyMessage"; text: string }
  | { type: "inspectSession" }
  | { type: "searchFiles"; query: string }
  | { type: "rewind"; messageId: string; revision: string }
  | { type: "sendNotes" }
  | { type: "confirmReview"; id: string; send: boolean }
  | { type: "commentTranscript"; source: TranscriptQuote; comment: string }
  | { type: "updateComment"; key: string; comment: string | null }
  | DiscussionAction
  | { type: "highlight"; id: number; language: string; source: string }
  | { type: "setting"; name: string; value: string }
  | { type: "ready" }
  | { type: "send"; content: string; context: number[]; files: number[]; interruptPromptId?: string; resized?: { id: number; bytes: ArrayBuffer }[] }
  | { type: "withdraw"; revision: string; newest: string }
  | { type: "restoreQueued" | "dismissQueued"; id: string }
  | { type: "pickFiles" }
  | { type: "previewAttachment" | "openAttachment"; path: string }
  | { type: "attachFiles"; files: { name: string; bytes: ArrayBuffer }[] }
  | { type: "removeFile"; id: number }
  | { type: "removeContext"; id: number }
  | { type: "cancel"; promptId: string }
  | { type: "openTui" }
  | { type: "openPlan"; requestId?: string }
  | { type: "revealAgent"; handle: string | null }
  | { type: "answer"; id: string; answer: object }
  | { type: "inspect"; handle: string | null }
  | { type: "stopJob"; handle: string }
  | { type: "visibleJobs"; handles: string[] }
  | { type: "permission"; id: string; granted: boolean }
  | { type: "openFile"; path: string; line?: number };

export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const optionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";
const optionalNumber = (value: unknown): value is number | undefined => value === undefined || Number.isFinite(value);
const optionalBoolean = (value: unknown): value is boolean | undefined => value === undefined || typeof value === "boolean";
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
const status = (value: unknown): value is ToolEntry["status"] =>
  value === "Running" || value === "Completed" || value === "Failed" || value === "Interrupted";
const rewind = (value: unknown): value is RewindPoint | undefined => value === undefined ||
  (record(value) && typeof value.itemId === "string" && optionalString(value.callId) && optionalString(value.batch));
const totals = (value: unknown): value is { added: number; removed: number } =>
  record(value) && typeof value.added === "number" && typeof value.removed === "number";

export function isSettings(value: unknown): value is Settings {
  if (!record(value)) return false;
  return settingNames.every(name => {
    const selection = value[name];
    return selection === undefined || (record(selection) && typeof selection.value === "string" &&
      Array.isArray(selection.options) && selection.options.every(option =>
        record(option) && typeof option.value === "string" && typeof option.label === "string"));
  });
}

function imageLists(value: unknown): value is Record<string, string[]> {
  return record(value) && Object.values(value).every(strings);
}

function diffFile(value: unknown): value is DiffFile {
  return record(value) && typeof value.path === "string" && Array.isArray(value.lines) &&
    value.lines.every(line => record(line) && typeof line.text === "string" &&
      (line.kind === "hunk" || line.kind === "added" || line.kind === "removed" || line.kind === "context") &&
      optionalNumber(line.oldLine) && optionalNumber(line.newLine));
}

function diffView(value: unknown): value is DiffView {
  return record(value) && Array.isArray(value.files) && value.files.every(diffFile) &&
    optionalString(value.note) && optionalString(value.tooltip);
}

function entry(value: unknown): value is TranscriptEntry {
  if (!record(value) || typeof value.id !== "string" || !optionalString(value.timestamp)) return false;
  if (value.kind === "shell") return typeof value.command === "string" && typeof value.stdout === "string" &&
    typeof value.stderr === "string" && (value.source === "Agent" || value.source === "Private" || value.source === "Shared") &&
    optionalString(value.editCallId) && optionalString(value.cwd) && optionalString(value.model) &&
    optionalString(value.details) && optionalNumber(value.exitCode) && optionalNumber(value.durationMs) &&
    (value.status === undefined || status(value.status));
  if (value.kind === "diagnostic") return typeof value.text === "string" &&
    (value.level === "info" || value.level === "warning" || value.level === "error");
  if (value.kind === "thought") return typeof value.text === "string" &&
    optionalNumber(value.durationMs) && optionalString(value.model);
  if (value.kind === "compaction") return optionalString(value.summary) && optionalString(value.agent) && rewind(value.rewind);
  if (value.kind === "tool") {
    return typeof value.title === "string" && optionalString(value.brief) && optionalString(value.text) &&
      optionalString(value.editCallId) && optionalString(value.model) && optionalString(value.spawnModel) &&
      optionalString(value.reasoningEffort) && optionalString(value.summary) && optionalNumber(value.durationMs) &&
      (value.spawnHandles === undefined || strings(value.spawnHandles)) && rewind(value.rewind) &&
      Array.isArray(value.input) && value.input.every(field => record(field) && typeof field.label === "string" && typeof field.value === "string") &&
      Array.isArray(value.locations) && value.locations.every(location => record(location) &&
        typeof location.path === "string" && optionalNumber(location.line)) &&
      status(value.status) && (value.diff === undefined || diffView(value.diff));
  }
  if (value.kind === "failure") return typeof value.text === "string";
  if (value.kind === "notice") return typeof value.text === "string" && optionalString(value.detail) &&
    optionalString(value.model) && optionalString(value.effort) && optionalBoolean(value.failed) && rewind(value.rewind);
  return (value.kind === "user" || value.kind === "assistant") && typeof value.text === "string" &&
    optionalString(value.model) && optionalString(value.promptId) && optionalNumber(value.rawIndex) && rewind(value.rewind) &&
    (value.replyTo === undefined || (record(value.replyTo) && typeof value.replyTo.id === "string" &&
      typeof value.replyTo.quote === "string" && typeof value.replyTo.row === "string")) &&
    (value.staged === undefined || (record(value.staged) && typeof value.staged.caption === "string" &&
      Array.isArray(value.staged.files) && value.staged.files.every(file => record(file) &&
        typeof file.name === "string" && typeof file.path === "string" && typeof file.image === "boolean")));
}

function changedFile(value: unknown): value is ChangedFile {
  return record(value) && typeof value.path === "string" &&
    Array.isArray(value.previews) && value.previews.every(diffFile) && totals(value);
}

function changes(value: unknown): value is ChangesOverview {
  return record(value) && record(value.tool) && Array.isArray(value.tool.files) && value.tool.files.every(changedFile) &&
    (value.workspace === undefined || (record(value.workspace) && typeof value.workspace.root === "string" &&
      typeof value.workspace.base === "string" && totals(value.workspace.totals) && optionalBoolean(value.workspace.truncated) &&
      Array.isArray(value.workspace.files) && value.workspace.files.every(changedFile)));
}

function job(value: unknown): value is MonitorJob {
  return record(value) && typeof value.handle === "string" && typeof value.kind === "string" &&
    typeof value.status === "string" && typeof value.title === "string" && optionalNumber(value.endedAt) &&
    optionalNumber(value.exitCode) && optionalString(value.diffBase) && optionalString(value.parentHandle) &&
    optionalString(value.subagentHandle) && optionalString(value.model) && optionalString(value.spawnModel) &&
    optionalString(value.reasoningEffort) && optionalString(value.location) && optionalString(value.progress) &&
    optionalString(value.error) && (value.edits === undefined || totals(value.edits)) &&
    (value.currentTool === undefined || (record(value.currentTool) &&
      typeof value.currentTool.name === "string" && optionalString(value.currentTool.brief)));
}

function detail(value: unknown): value is MonitorDetail | null {
  if (value === null) return true;
  if (!record(value) || typeof value.handle !== "string") return false;
  if (value.state === "loading") return true;
  if (value.state === "error") return typeof value.message === "string";
  if (value.state === "output") return optionalString(value.stdout) && optionalString(value.stderr);
  return value.state === "transcript" && Array.isArray(value.messages) && value.messages.every(entry) &&
    changes(value.changes) && (value.earlierEdit === undefined ||
      (entry(value.earlierEdit) && (value.earlierEdit.kind === "tool" || value.earlierEdit.kind === "shell")));
}

function activity(value: unknown): value is Activity {
  return record(value) && Array.isArray(value.jobs) && value.jobs.every(job) &&
    (value.selectedHandle === null || typeof value.selectedHandle === "string") &&
    detail(value.detail) && optionalBoolean(value.stopping) && optionalString(value.revealEdit) &&
    record(value.focus) && (value.focus.kind === "parent" ||
      (value.focus.kind === "child" && typeof value.focus.handle === "string"));
}

function snapshot(s: unknown): s is SessionSnapshot {
  if (!record(s) || typeof s.id !== "string" || typeof s.title !== "string" ||
      !strings(s.skills) || !strings(s.subagents) || !strings(s.modelGroups) ||
      !Array.isArray(s.referenceModels) || !s.referenceModels.every(model => record(model) &&
        typeof model.label === "string" && strings(model.levels) && optionalString(model.defaultLevel)) ||
      typeof s.autoHandoffActive !== "boolean" || typeof s.canQueue !== "boolean" ||
      !optionalString(s.historyRevision) || !optionalString(s.blocked) || !optionalNumber(s.notificationCount) ||
      (s.queue !== undefined && (!record(s.queue) || typeof s.queue.revision !== "string" ||
        typeof s.queue.canWithdraw !== "boolean" || !Array.isArray(s.queue.items) ||
        !s.queue.items.every(item => record(item) && typeof item.id === "string" &&
          typeof item.preview === "string" && typeof item.images === "number"))) ||
      (s.providerWait !== undefined && (!record(s.providerWait) || typeof s.providerWait.text !== "string" ||
        (s.providerWait.level !== "warning" && s.providerWait.level !== "error"))) ||
      (s.goal !== undefined && (!record(s.goal) || typeof s.goal.summary !== "string" ||
        typeof s.goal.lifecycle !== "string" || !optionalString(s.goal.path) || !optionalString(s.goal.reason))) ||
      (s.sourceControl !== undefined && (!record(s.sourceControl) || typeof s.sourceControl.kind !== "string" ||
        typeof s.sourceControl.label !== "string" || !optionalBoolean(s.sourceControl.dirty) ||
        !optionalNumber(s.sourceControl.ahead) || !optionalNumber(s.sourceControl.behind))) ||
      (s.usage !== undefined && (!record(s.usage) || typeof s.usage.used !== "number" ||
        typeof s.usage.limit !== "number" || typeof s.usage.estimated !== "boolean")) ||
      (s.plan !== undefined && (!record(s.plan) || typeof s.plan.text !== "string" ||
        !optionalString(s.plan.path) || !optionalString(s.plan.directory))) ||
      (s.status !== "connecting" && s.status !== "idle" && s.status !== "busy" && s.status !== "disconnected") ||
      !optionalString(s.projectPath) || !optionalString(s.cwd) || !optionalString(s.model) || !optionalString(s.facet) ||
      (s.interruptedQueue !== undefined && (!Array.isArray(s.interruptedQueue) ||
        !s.interruptedQueue.every(item => record(item) && typeof item.id === "string" && typeof item.preview === "string"))) ||
      !Array.isArray(s.updates) || !s.updates.every(update =>
        record(update) && typeof update.text === "string" && optionalString(update.timestamp)) || !optionalString(s.promptId) ||
      !Array.isArray(s.messages) || !s.messages.every(entry) ||
      !Array.isArray(s.flags) || !s.flags.every((f: unknown) =>
        record(f) && typeof f.path === "string" && (f.mode === "included" || f.mode === "referenced")) ||
      !Array.isArray(s.todos) || !s.todos.every((t: unknown) =>
        record(t) && Number.isSafeInteger(t.id) && typeof t.title === "string" &&
        typeof t.description === "string" &&
        (t.status === "pending" || t.status === "in_progress" || t.status === "done" || t.status === "blocked"))) return false;
  return true;
}

export function parseHostMessage(value: unknown): Exclude<HostMessage, { type: "highlightResult" }> | null {
  if (!record(value)) return null;
  if (value.type === "revealMessage" && typeof value.id === "string" && typeof value.query === "string") {
    return { type: "revealMessage", id: value.id, query: value.query,
      ...(typeof value.diffRow === "string" && { diffRow: value.diffRow }) };
  }
  if (value.type === "draftRecovery" && optionalString(value.key)) {
    return { type: "draftRecovery", key: value.key };
  }
  if (value.type === "report" && typeof value.diagnostics === "string" && typeof value.draft === "string") {
    return { type: "report", diagnostics: value.diagnostics, draft: value.draft, diagnosticsOnly: value.diagnosticsOnly === true };
  }
  if (value.type === "reportResult" && typeof value.message === "string") {
    return { type: "reportResult", message: value.message };
  }
  if (value.type === "shellFinished") return { type: "shellFinished" };
  if (value.type === "fileMatches" && record(value.matches)) {
    const { query, files, building, truncated, failed } = value.matches;
    if (typeof query !== "string" || !Array.isArray(files) || !files.every(file => typeof file === "string")) return null;
    return { type: "fileMatches", matches: { query, files, building: building === true, truncated: truncated === true, failed: failed === true } };
  }
  if (value.type === "attachmentPreview" && typeof value.path === "string" && optionalString(value.preview)) {
    return { type: "attachmentPreview", path: value.path, preview: value.preview };
  }
  if (value.type === "promptImages" && imageLists(value.images)) return { type: "promptImages", images: value.images };
  if (value.type === "sent" && typeof value.queued === "boolean") return { type: "sent", queued: value.queued };
  if (value.type === "withdrawn" && typeof value.content === "string") return { type: "withdrawn", content: value.content };
  if (value.type === "recalled" && optionalString(value.text)) return { type: "recalled", text: value.text };
  if (value.type === "attachments" && Array.isArray(value.files) && value.files.every(file =>
    record(file) && Number.isSafeInteger(file.id) && typeof file.name === "string" &&
    Number.isSafeInteger(file.size) && optionalString(file.preview))) return { type: "attachments", files: value.files };
  if (value.type === "provider") {
    const notice = value.notice;
    if (!notice) return { type: "provider" };
    if (!record(notice) || typeof notice.text !== "string" || (notice.level !== "error" && notice.level !== "warning")) return null;
    return { type: "provider", notice: { level: notice.level, text: notice.text } };
  }
  if (value.type === "transcriptSettings" && record(value.settings)) {
    const { autoHideThoughts, autoCollapseShell, autoCollapseEdits } = value.settings;
    if ((autoHideThoughts === "always" || autoHideThoughts === "whenDone" || autoHideThoughts === "never") &&
        typeof autoCollapseShell === "boolean" && typeof autoCollapseEdits === "boolean") {
      return { type: "transcriptSettings", settings: { autoHideThoughts, autoCollapseShell, autoCollapseEdits } };
    }
    return null;
  }
  if (value.type === "showActivity") return { type: "showActivity" };
  if (value.type === "compaction" && typeof value.text === "string" && typeof value.active === "boolean" && optionalString(value.id)) {
    return { type: "compaction", text: value.text, active: value.active, id: value.id };
  }
  if (value.type === "rewound" && optionalString(value.text)) return { type: "rewound", text: value.text };
  if (value.type === "avatar") {
    const githubId = typeof value.githubId === "string" && /^\d+$/.test(value.githubId) ? value.githubId : undefined;
    return { type: "avatar", githubId };
  }
  if (value.type === "diffTotals" && typeof value.base === "string") {
    const totals = value.totals;
    if (totals === undefined) return { type: "diffTotals", base: value.base };
    if (!record(totals) || typeof totals.added !== "number" || typeof totals.removed !== "number") return null;
    return { type: "diffTotals", base: value.base, totals: { added: totals.added, removed: totals.removed } };
  }
  if (value.type === "reviewPreview" && typeof value.id === "string" && typeof value.payload === "string") {
    return { type: "reviewPreview", id: value.id, payload: value.payload };
  }
  if (value.type === "fileNotes" && typeof value.count === "number" && typeof value.submitting === "boolean" &&
      Array.isArray(value.comments) && value.comments.every(note => record(note) && typeof note.key === "string" &&
        typeof note.comment === "string" && record(note.source) && typeof note.source.id === "string" &&
        typeof note.source.quote === "string")) {
    return { type: "fileNotes", count: value.count, submitting: value.submitting, comments: value.comments };
  }
  if (value.type === "context" && Array.isArray(value.excerpts) && value.excerpts.every(item =>
    record(item) && Number.isSafeInteger(item.id) && typeof item.path === "string" && optionalString(item.projectPath) &&
    typeof item.language === "string" && typeof item.text === "string" && typeof item.dirty === "boolean" &&
    [item.startLine, item.startColumn, item.endLine, item.endColumn].every(Number.isSafeInteger))) {
    return { type: "context", excerpts: value.excerpts };
  }
  if (value.type === "pending" && record(value.pending) && typeof value.pending.needsTui === "boolean" &&
      Array.isArray(value.pending.permissions) && value.pending.permissions.every(item =>
        record(item) && typeof item.id === "string" && typeof item.question === "string" && typeof item.details === "string" &&
        optionalString(item.explanation) && optionalString(item.risk) && optionalString(item.permissiveness)) &&
      Array.isArray(value.pending.decisions)) {
    const decisions: DecisionRequest[] = [];
    for (const item of value.pending.decisions) {
      const decision = parseDecision(item);
      if (!decision) return null;
      decisions.push(decision);
    }
    const annotations = record(value.pending.annotations)
      ? Object.fromEntries(Object.entries(value.pending.annotations).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : undefined;
    const edited = Array.isArray(value.pending.edited) ? value.pending.edited.filter(id => typeof id === "string") : [];
    return { type: "pending", pending: { permissions: value.pending.permissions, decisions, needsTui: value.pending.needsTui, annotations, edited } };
  }
  if (value.type === "settings" && isSettings(value.settings)) return { type: "settings", settings: value.settings };
  if (value.type === "commandResult" && typeof value.message === "string") return { type: "commandResult", message: value.message };
  if (value.type === "stream" && optionalString(value.handle)) {
    const part = value.part;
    const handle = value.handle;
    if (part === null) return { type: "stream", handle, part };
    if (!record(part) || (part.kind !== "text" && part.kind !== "thought") || typeof part.text !== "string") return null;
    return { type: "stream", handle, part: { kind: part.kind, text: part.text } };
  }
  if (value.type === "activity" && activity(value.activity)) return { type: "activity", activity: value.activity };
  if (value.type === "disconnected") return { type: "disconnected", retrying: value.retrying === true };
  if (value.type === "error") return typeof value.message === "string" ?
    { type: "error", message: value.message,
      action: typeof value.action === "string" ? value.action : undefined } : null;
  if (value.type !== "snapshot" || !snapshot(value.session)) return null;
  if (value.sequence !== undefined && (typeof value.sequence !== "number" || !Number.isSafeInteger(value.sequence))) return null;
  if (value.keep !== undefined && (typeof value.keep !== "number" || !Number.isSafeInteger(value.keep) ||
      value.keep < 0 || value.sequence === undefined)) return null;
  return { type: "snapshot", session: value.session, sequence: value.sequence, keep: value.keep };
}

function readable(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export const commentTool = "plugin__comment__reply";
export const commentPreamble = `Use ${commentTool} to respond to individual comments.\n\n`;
export const reviewPreamble = "Review notes:\n\n";
export function commentReply(id: string, text: string, linked = true) {
  return `${linked ? commentPreamble : reviewPreamble}Reply to comment ${id}:\n${text}`;
}

function toolEntry(id: string, name: string, value: unknown, timestamp?: string): ToolEntry {
  const input = record(value) ? value : value == null ? {} : { value };
  const fields = Object.entries(input).filter(([, v]) => v != null)
    .map(([key, v]) => ({ label: key.replaceAll("_", " "), value: readable(v) }));
  const paths = Array.isArray(input.path) ? input.path : [input.path];
  const locations: ToolLocation[] = [];
  if (/^(file_|flag_important$|lsp$)/.test(name)) {
    for (const path of paths) if (typeof path === "string") locations.push({ path });
  }
  if (name === "patch_edit" && typeof input.patch === "string") {
    for (const match of input.patch.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)) {
      locations.push({ path: match[1].trim() });
    }
  }
  let brief: string | undefined;
  if (name === "subagent") {
    brief = [input.name, input.subagent_type].filter(Boolean).join(" · ");
  } else if (name === "ask_user_question" && Array.isArray(input.questions)) {
    const first = input.questions[0]?.question;
    if (typeof first === "string") brief = first;
  } else if (name === "glob" || name === "grep") {
    brief = [input.pattern, input.path].filter(Boolean).join(" in ");
  } else if (name === "flag_important") {
    brief = `${input.remove ? "Unpin" : input.mode ?? "Pin"} · ${paths.join(", ")}`;
  } else {
    const hint = input.command ?? input.path ?? input.title ?? input.job_id ?? input.query ??
      input.url ?? input.name ?? input.text ?? input.description ?? input.id ?? locations[0]?.path;
    if (hint != null) brief = String(hint);
  }
  return { id, kind: "tool", title: name, brief: brief?.slice(0, 240), input: fields,
    spawnModel: name === "subagent" && typeof input.model_override === "string" ? input.model_override : undefined,
    status: "Running", timestamp, locations };
}

export function compactionEvent(event: Record<string, unknown>): Extract<HostMessage, { type: "compaction" }> | undefined {
  if (event.subagent_handle) return;
  const id = typeof event.compaction_id === "string" ? event.compaction_id : undefined;
  const progress = (text: string, active = false) => ({ type: "compaction" as const, text, active, id });
  switch (event.type) {
    case "compaction_queued": return progress("Compaction queued", true);
    case "compaction_started": return progress("Compacting context…", true);
    case "compaction_retry": return progress(`Retrying compaction (${event.attempt}/${event.max_attempts})…`, true);
    case "compaction_complete": return progress("Context compacted");
    case "compaction_cancelled": return progress("Compaction cancelled");
    case "compaction_discarded": return progress(event.reason === "satisfied_by_automatic" ? "" : "Queued compaction discarded");
    case "compaction_failed": {
      const reason = record(event.reason) ? event.reason.type : undefined;
      const reasons = new Map([
        ["no_model_fits", "no model fits the context"], ["provider_error", "provider error"],
        ["rate_limited", "rate limited"], ["empty_summary", "empty summary"],
        ["summary_too_short", "summary too short"], ["internal_error", "internal error"],
      ]);
      const detail = typeof reason === "string" ? reasons.get(reason) : undefined;
      return progress(detail ? `Compaction failed: ${detail}` : "Compaction failed");
    }
  }
}

// Only the display text belongs in the webview, never signatures or replay data.
export function streamPart(delta: unknown): StreamPart | undefined {
  if (!record(delta) || typeof delta.text !== "string" || !delta.text) return;
  switch (delta.type) {
    case "text": return { kind: "text", text: delta.text };
    case "thinking":
    case "open_ai_reasoning_summary":
    case "copilot_reasoning_text_v1": return { kind: "thought", text: delta.text };
  }
}

export function isSpawn(type: unknown) {
  return ["subagent_spawn", "subagent_spawn_v0", "subagent_spawn_v1", "subagent_spawn_v2"].includes(String(type));
}

export function isCompletion(type: unknown) {
  return type === "subagent_complete" || type === "subagent_complete_v1";
}

export function spawnSelection(item: unknown) {
  if (!record(item) || typeof item.handle !== "string" || !isSpawn(item.type)) return;
  const selection = record(item.selection) ? item.selection : {};
  const model = item.model ?? selection.to_model;
  if (typeof model !== "string" || !model) return;
  return { handle: item.handle, model,
    effort: typeof selection.reasoning_effort === "string" ? selection.reasoning_effort : undefined };
}

export function queuedNotice(event: Record<string, unknown>): Notice | undefined {
  const notification = event.notification;
  if (event.type !== "notification_queued" || event.subagent_handle || !record(notification) ||
      typeof notification.id !== "string" || typeof notification.summary !== "string") return;
  const type = notification.notification_type;
  // Subagent completions have a durable history record with the full result summary.
  if (record(type) && type.type === "subagent_complete") return;
  const summary = notification.summary.trim();
  if (!summary) return;
  const first = summary.split("\n", 1)[0];
  const label = first.length > 120 ? `${first.slice(0, 119)}…` : first;
  const failed = record(type) && (type.type === "service_failed" ||
    (type.type === "job_complete" && typeof type.exit_code === "number" && type.exit_code !== 0));
  return {
    kind: "notice", id: `notification:${notification.id}`, text: `← ${label}`, failed,
    timestamp: typeof notification.timestamp === "string" ? notification.timestamp : undefined,
    detail: label !== first ? summary : summary.slice(first.length).trim() || undefined,
  };
}

// /sync.active_blocks accumulates a whole turn, including messages already
// committed to history. Only the event stream supplies provisional text.
export function transcript(history: unknown[], failures?: ReadonlyMap<string, string>): TranscriptEntry[] {
  const messages: TranscriptEntry[] = [];
  const tools = new Map<string, ToolEntry>();
  const directories: string[] = [];
  const shellDirectories = new Map<ToolEntry, string>();
  let batch: RewindPoint | undefined;
  const spawns = new Map<string, NonNullable<ReturnType<typeof spawnSelection>>>();
  for (const item of history) {
    const spawn = spawnSelection(item);
    if (spawn) spawns.set(spawn.handle, spawn);
  }
  let model: string | undefined;
  let sawSwitch = false;
  function text(value: unknown): string {
    if (typeof value === "string") return value;
    if (record(value) && typeof value.text === "string") return value.text;
    if (record(value) && record(value.text) && typeof value.text.text === "string") return value.text.text;
    if (Array.isArray(value)) return value.map(text).filter(Boolean).join("\n");
    return "";
  }
  function blocks(items: unknown[], prefix: string, durations: unknown, origin: { rawIndex?: number; promptId?: string },
    timestamp?: string, point?: RewindPoint) {
    let run = 0;
    let thought: Extract<TranscriptEntry, { kind: "thought" }> | undefined;
    items.forEach((block, i) => {
      if (!record(block)) return;
      if (["thinking", "redacted_thinking", "open_ai_reasoning_opaque", "copilot_reasoning_v1"].includes(String(block.type))) {
        if (!thought) {
          const duration = Array.isArray(durations) ? durations[run++]?.duration_ms : undefined;
          thought = { id: `${prefix}:${i}`, kind: "thought", text: "", timestamp, model,
            durationMs: Number.isSafeInteger(duration) && duration >= 0 ? duration : undefined };
          messages.push(thought);
        }
        const display = block.type === "thinking" ? block.text :
          block.type === "open_ai_reasoning_opaque" ? block.summary :
          block.type === "copilot_reasoning_v1" && record(block.record) ? block.record.reasoning_text : undefined;
        if (typeof display === "string" && display.trim()) thought.text += (thought.text ? "\n\n" : "") + display;
        return;
      }
      thought = undefined;
      if (block.type === "text") {
        const content = text(block.text);
        if (content) messages.push({ id: `${prefix}:${i}`, kind: "assistant", text: content, timestamp, model, ...origin });
      } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        const tool = toolEntry(`${prefix}:${i}`, block.name, block.input, timestamp);
        tool.model = model;
        if (tool.title === "shell_exec" && record(block.input) && block.input.background !== true &&
            typeof block.input.command === "string" && /[<>]|^\s*(?:nix flake|python3?|sed)\s/.test(block.input.command)) {
          tool.editCallId = block.id;
          const cwd = directories.at(-1);
          if (cwd) shellDirectories.set(tool, cwd);
        }
        if (point && block.name === "ask_user_question") tool.rewind = { ...point, callId: block.id, batch: batch?.batch };
        tools.set(block.id, tool);
        messages.push(tool);
      } else if (block.type === "tool_result") {
        result(block);
      }
    });
  }
  function result(item: Record<string, unknown>) {
    const id = typeof item.call_id === "string" ? item.call_id : item.tool_use_id;
    if (typeof id !== "string") return;
    const tool = tools.get(id);
    if (tool) {
      tool.status = item.is_error === true ? "Failed" : "Completed";
      if (tool.title === "shell_exec" && tool.timestamp && typeof item.emitted_at === "string") {
        const elapsed = Date.parse(item.emitted_at) - Date.parse(tool.timestamp);
        if (elapsed >= 0) tool.durationMs = elapsed;
      }
      const content = item.content_full ?? item.live_display ?? item.content;
      tool.text = text(content) || (record(content) && content.image ? "Image result" : readable(content ?? ""));
      if (tool.title === "subagent" && !item.is_error) {
        let payload: unknown;
        try { payload = JSON.parse(tool.text); } catch { /* Older results can be plain text. */ }
        if (record(payload)) {
          const handles = names(payload.handles);
          if (!handles.length && typeof payload.handle === "string") handles.push(payload.handle);
          tool.spawnHandles = handles;
          const spawn = spawns.get(handles[0]);
          if (spawn) {
            tool.spawnModel = spawn.model;
            tool.reasoningEffort = spawn.effort;
          }
        }
      }
      if (typeof item.write_target === "string") tool.locations = [{ path: item.write_target }];
      if (item.is_error !== true && (tool.title === "write_plan" || tool.title === "edit_plan")) {
        const path = /^plan (?:written|updated): (\/[^\n]+)$/i.exec(tool.text.trim())?.[1];
        if (path && !tool.locations.length) tool.locations = [{ path }];
      }
      const editName = tool.title.replace(/^scratch_/, "");
      if (item.is_error !== true && ["file_write", "file_edit_search_replace", "file_edit_hashline", "patch_edit"].includes(editName)) {
        const full = record(item.content_full) ? item.content_full.diff_preview : undefined;
        const live = record(item.live_display) ? item.live_display.diff_preview : undefined;
        const target = typeof item.write_target === "string" ? item.write_target : undefined;
        const saved = record(item.content) ? item.content.diff_preview : undefined;
        const written = editName === "file_write" ? tool.input.find(field => field.label === "content")?.value : undefined;
        tool.diff = previewDiff(full ?? live ?? saved, tool.title, target, written);
        const requested = tool.input.find(field => field.label === "path")?.value;
        if (tool.diff && !tool.title.startsWith("scratch_") &&
            (target || (target === undefined && requested && requested === tool.diff.files[0].path &&
              !requested.split("/").includes("..")))) tool.editCallId = id;
        if (!tool.diff && editName === "patch_edit") {
          tool.diff = patchDiff(tool.input.find(field => field.label === "patch")?.value);
        }
        if (!tool.diff) tool.diff = inputDiff(editName, tool.input);
        if (tool.diff) {
          tool.locations = tool.diff.files.map(file => ({ path: file.path }));
          tool.input = tool.input.filter(field => !["patch", "content", "old string", "new string", "edits"].includes(field.label));
          tool.text = undefined;
        }
      }
      if (record(item.search) && typeof item.search.count === "number" && item.is_error !== true) {
        const unit = tool.title === "glob" ? "file" : "result line";
        tool.summary = `${item.search.count} ${unit}${item.search.count === 1 ? "" : "s"}${item.search.partial ? " · partial" : ""}`;
        if (Array.isArray(item.search.locations)) tool.locations = item.search.locations;
      }
      tools.delete(id);
    }
  }
  history.forEach((item, i) => {
    if (!record(item)) return;
    if (item.type === "context_cleared") directories.length = 0;
    if (item.type === "state_update" && record(item.delta)) {
      if (item.delta.type === "pushd" && typeof item.delta.path === "string") directories.push(item.delta.path);
      if (item.delta.type === "popd") directories.pop();
    }
    const point = typeof item.item_id === "string" ? { itemId: item.item_id } : undefined;
    const origin = {
      rawIndex: typeof item.raw_history_index === "number" ? item.raw_history_index : undefined,
      promptId: typeof item.prompt_id === "string" ? item.prompt_id : undefined,
    };
    // A marker inside a tool batch (e.g. handoff_plan) cannot split the call from its result.
    const boundary = tools.size ? batch : point;
    const timestamp = typeof item.emitted_at === "string" ? item.emitted_at : undefined;
    function transition(label: string, from: unknown, to: unknown, rewind?: RewindPoint) {
      if (typeof to !== "string" || !to || from === to) return;
      const change = typeof from === "string" && from ? `${from} → ${to}` : to;
      const text = `${label}: ${change}`;
      const previous = messages.at(-1);
      if (previous?.kind === "notice" && previous.text === text) {
        previous.rewind ??= rewind;
        return;
      }
      messages.push({ kind: "notice", id: `history:${i}:${label}`, text, timestamp, rewind });
    }
    if (item.type === "compaction_fencepost" || item.type === "native_compaction_boundary_v1" || item.type === "subagent_compaction_notice") {
      const data = item.type === "native_compaction_boundary_v1" && record(item.boundary) ? item.boundary : item;
      if (typeof data.compaction_id !== "string") return;
      messages.push({
        id: `compaction:${data.compaction_id}`, kind: "compaction",
        rewind: item.type === "subagent_compaction_notice" ? undefined : boundary,
        timestamp: typeof data.emitted_at === "string" ? data.emitted_at : timestamp,
        summary: typeof data.summary === "string" ? data.summary : undefined,
        agent: typeof data.subagent_handle === "string" ? data.subagent_handle : undefined,
      });
    } else if (isSpawn(item.type) && typeof item.handle === "string") {
      const spawn = spawns.get(item.handle);
      messages.push({ kind: "notice", id: `history:${i}`, timestamp,
        text: `→ subagent ${item.handle} launched`, model: spawn?.model, effort: spawn?.effort });
    } else if (isCompletion(item.type) && typeof item.handle === "string") {
      const outcome = record(item.outcome) ? item.outcome.kind : item.outcome;
      const status = outcome === "success" ? "succeeded" : outcome === "failure" ? "failed" :
        outcome === "cancelled" ? "cancelled" : outcome === "salvaged" ? "salvaged" : "finished";
      messages.push({ kind: "notice", id: `history:${i}`, timestamp, failed: outcome === "failure",
        text: `← subagent ${item.handle} ${status}`,
        detail: typeof item.result_summary === "string" ? item.result_summary.trim() : undefined });
    } else if (item.type === "local_command" && item.shared_with_agent === true) {
      messages.push(localShellEntry(`history:${i}`, item));
    } else if (item.type === "facet_switch") {
      transition("Facet", item.from_facet, item.to_facet, boundary);
    } else if (item.type === "rewind_reask_disclosure_v1") {
      messages.push({ kind: "notice", id: `history:${i}`, text: "Rewound to question", timestamp });
    } else if (item.type === "context_cleared") {
      messages.push({ kind: "notice", id: `history:${i}`, text: "Context cleared", timestamp, rewind: boundary });
    } else if (item.type === "model_switch" || item.type === "model_switch_v1" || item.type === "model_switch_v2") {
      const selection = item.type === "model_switch" ? item : item.selection;
      if (!record(selection)) return;
      if (!sawSwitch && typeof selection.from_model === "string") {
        for (const message of messages) {
          if (message.kind === "assistant" || message.kind === "thought" || message.kind === "tool") {
            message.model = selection.from_model;
          }
        }
      }
      sawSwitch = true;
      model = typeof selection.to_model === "string" ? selection.to_model : undefined;
      transition("Model", selection.from_model, model);
      // A facet change can emit model selection and routing records before facet_switch.
      // Keep the first record's target when the two notices coalesce.
      transition("Facet", item.facet_from, item.facet_to, boundary);
    } else if (item.type === "user" && (item.kind === undefined || item.kind === null || item.kind === "human") && typeof item.content === "string") {
      // The daemon records its re-ask directive as a human turn immediately after the disclosure.
      const previous = history[i - 1];
      if (record(previous) && previous.type === "rewind_reask_disclosure_v1" &&
          item.content.startsWith("The user rewound the session to your earlier ask_user_question call,")) return;
      messages.push({ id: `history:${i}`, kind: "user", text: item.content, timestamp,
        rewind: item.prompt_id ? point : undefined, ...origin });
    } else if (item.type === "assistant" && item.harness_generated !== true && Array.isArray(item.blocks)) {
      const calls = item.blocks.filter(block => block?.type === "tool_use").map(block => block.name);
      batch = point && calls.length ? { ...point, batch: calls.join(", ") } : undefined;
      blocks(item.blocks, `history:${i}`, item.thinking_run_durations, origin, timestamp, point);
    } else if (item.type === "turn_outcome_v1" && item.outcome !== "completed") {
      for (const tool of tools.values()) tool.status = "Interrupted";
      tools.clear();
      if (item.outcome === "errored") {
        const detail = typeof item.prompt_id === "string" ? failures?.get(item.prompt_id) : undefined;
        messages.push({ id: `history:${i}:failed`, kind: "failure",
          text: detail ?? "Turn failed. Check the Polytoken session log for details.",
          timestamp: typeof item.ended_at === "string" ? item.ended_at : timestamp });
      }
    } else if (item.type === "tool_result") {
      if (Array.isArray(item.results)) item.results.forEach((r) => { if (record(r)) result(r); });
      else result(item);
    }
  });
  const comments = new Map<string, { id: string; quote: string; row: string }>();
  return messages.map(message => {
    if (message.kind === "user") {
      const prefix = [commentPreamble, reviewPreamble].find(value => message.text.startsWith(value));
      if (!prefix) return message;
      const reply = /^Reply to comment (c_[0-9a-f]{16}):\n([\s\S]+)$/.exec(message.text.slice(prefix.length));
      if (reply) {
        const [, id, text] = reply;
        const replyTo = comments.get(id);
        if (!replyTo) return message;
        comments.set(id, { id, quote: text.split("\n", 1)[0], row: message.id });
        return { ...message, text, replyTo };
      }
      for (const [, id, quote] of message.text.matchAll(/^Comment (c_[0-9a-f]{16}): (.+)$/gm)) {
        comments.set(id, { id, quote, row: message.id });
      }
    }
    if (message.kind !== "tool") return message;
    if (message.title === "shell_exec") return agentShellEntry(message, shellDirectories.get(message));
    if (message.title === commentTool && message.status === "Completed") {
      const id = message.input.find(field => field.label === "comment id")?.value;
      const body = message.input.find(field => field.label === "message")?.value;
      const replyTo = id && comments.get(id);
      if (replyTo && body?.trim()) {
        let receipt: unknown;
        try { receipt = JSON.parse(message.text ?? ""); } catch { return message; }
        if (record(receipt) && receipt.comment_id === id) {
          return { kind: "assistant", id: message.id, text: body, replyTo,
            model: message.model, timestamp: message.timestamp };
        }
      }
    }
    return message;
  });
}

// Polytoken 0.10.3 can retain drained IDs in /sync across later turns. Live
// events take precedence. On attach only infer ordering from UUIDv7 timestamps,
// never from prompt text or the random bits within the same millisecond.
function uuidTime(id: unknown) {
  if (typeof id !== "string" || !/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id)) return;
  return parseInt(id.slice(0, 13).replace("-", ""), 16);
}

export class QueueEvents {
  private readonly items = new Map<string, boolean>();

  observe(event: Record<string, unknown>) {
    if (event.subagent_handle) return;
    switch (event.type) {
      case "pending_turn_input_queued":
      case "pending_turn_input_dequeued":
        if (typeof event.item_id === "string") this.items.set(event.item_id, event.type === "pending_turn_input_queued");
        break;
      case "pending_turn_input_drained":
      case "pending_turn_input_discarded":
        if (Array.isArray(event.item_ids)) {
          for (const id of event.item_ids) if (typeof id === "string") this.items.set(id, false);
        }
        break;
      case "session_idle":
        this.items.clear();
        break;
    }
  }

  pending(id: string) { return this.items.get(id); }
}

function inputQueue(sync: Record<string, unknown>, events?: QueueEvents): InputQueue | undefined {
  const queue = sync.queue;
  if (!record(queue) || typeof queue.revision !== "string" || !Array.isArray(queue.items) || !queue.items.length) return;
  if (!record(sync.turn) || sync.turn.phase === "idle") return;
  const started = uuidTime(sync.turn.prompt_id);
  const items = [];
  for (const item of queue.items) {
    if (!record(item) || typeof item.queue_item_id !== "string" || typeof item.content_preview !== "string" ||
        typeof item.image_count !== "number") return;
    const queued = uuidTime(item.queue_item_id);
    const admittedThisTurn = started !== undefined && queued !== undefined && queued > started;
    if (!(events?.pending(item.queue_item_id) ?? admittedThisTurn)) continue;
    items.push({ id: item.queue_item_id, preview: item.content_preview, images: item.image_count });
  }
  if (!items.length) return;
  const canWithdraw = items.at(-1)?.id === queue.items.at(-1).queue_item_id &&
    record(sync.actions) && sync.actions.can_dequeue_newest === true;
  return { revision: queue.revision, items, canWithdraw };
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(name => typeof name === "string") : [];
}

function referenceModels(value: unknown): ReferenceModel[] {
  if (!Array.isArray(value)) return [];
  const models: ReferenceModel[] = [];
  for (const entry of value) {
    if (!record(entry) || typeof entry.label !== "string") continue;
    const capability = record(entry.reasoning) ? entry.reasoning : {};
    const levels = capability.type === "thinking" ? ["t"] :
      capability.type === "effort" ? names(capability.levels).filter(level => level && level !== "none") : [];
    if (levels.length && capability.can_disable === true) levels.unshift("none");
    const initial = capability.type === "thinking" ? "t" : capability.default_level;
    models.push({ label: entry.label, levels,
      defaultLevel: typeof initial === "string" && levels.includes(initial) ? initial : undefined });
  }
  return models;
}

export function sessionFromNative(value: unknown, identity: { id: string; projectPath: string },
  failures?: ReadonlyMap<string, string>, queueEvents?: QueueEvents): SessionSnapshot {
  if (!record(value) || !record(value.state) || !record(value.sync) || !Array.isArray(value.history) ||
      typeof value.turnInFlight !== "boolean") throw new Error("Invalid native session snapshot");
  const state = value.state;
  if (!Array.isArray(state.flags) || !Array.isArray(state.todos))
    throw new Error("Invalid native session state");
  const updates = Array.isArray(state.conversation_updates) ? state.conversation_updates
    .filter(update => typeof update?.text === "string" && update.text.trim())
    .map(update => ({ text: update.text, timestamp: typeof update.emitted_at === "string" ? update.emitted_at : undefined })) : [];
  const turn = value.sync.turn;
  const usage = state.context_usage;
  const scm = state.source_control;
  const goal = state.current_goal;
  const blocked = record(state.systemic_failure) ? state.systemic_failure.reason : undefined;
  const candidate = {
    id: identity.id, projectPath: identity.projectPath,
    skills: names(state.available_skills),
    subagents: names(state.available_subagents),
    referenceModels: referenceModels(state.available_models),
    modelGroups: names(state.model_groups),
    queue: inputQueue(value.sync, queueEvents),
    autoHandoffActive: state.adventurous_handoff_active === true,
    canQueue: record(value.sync.actions) && value.sync.actions.can_queue_input === true,
    providerWait: record(state.active_backoff) ? providerNotice({ ...state.active_backoff, type: "retry_wait" }) :
      record(state.active_cooldown) ? providerNotice({ ...state.active_cooldown, type: "provider_cooldown_wait" }) : undefined,
    blocked: typeof blocked === "string" ? `Session blocked: ${blocked.replaceAll("_", " ")}` : undefined,
    historyRevision: typeof value.historyRevision === "string" ? value.historyRevision : undefined,
    goal: record(goal) && typeof goal.summary === "string" && typeof goal.lifecycle === "string"
      ? { summary: goal.summary, lifecycle: goal.lifecycle,
        path: record(goal.file) && typeof goal.file.path === "string" ? goal.file.path : undefined,
        reason: record(goal.terminal_reason) && typeof goal.terminal_reason.detail === "string" ? goal.terminal_reason.detail : undefined }
      : undefined,
    sourceControl: record(scm) && typeof scm.kind === "string" && typeof scm.label === "string"
      ? { kind: scm.kind, label: scm.label, dirty: typeof scm.dirty === "boolean" ? scm.dirty : undefined,
        ahead: typeof scm.ahead === "number" ? scm.ahead : undefined,
        behind: typeof scm.behind === "number" ? scm.behind : undefined }
      : undefined,
    usage: record(usage) && typeof usage.used_tokens === "number" && usage.used_tokens >= 0 &&
      typeof usage.limit_tokens === "number" && usage.limit_tokens > 0
      ? { used: usage.used_tokens, limit: usage.limit_tokens, estimated: usage.source === "estimated" }
      : undefined,
    cwd: typeof state.cwd === "string" ? state.cwd : undefined,
    plan: typeof state.active_plan === "string" && state.active_plan.trim()
      ? { text: state.active_plan, path: typeof state.plan_path === "string" ? state.plan_path : undefined,
        directory: typeof state.session_dir === "string" ? state.session_dir : undefined }
      : undefined,
    title: typeof state.session_title === "string" ? state.session_title : "",
    updates,
    status: value.turnInFlight ? "busy" : "idle",
    promptId: record(turn) && typeof turn.prompt_id === "string" ? turn.prompt_id : undefined,
    model: typeof state.active_model === "string" ? state.active_model : undefined,
    facet: typeof state.active_facet === "string" ? state.active_facet : undefined,
    messages: transcript(value.history, failures), flags: state.flags, todos: state.todos,
  };
  const parsed = parseHostMessage({ type: "snapshot", session: candidate });
  if (!parsed || parsed.type !== "snapshot") throw new Error("Invalid native session data");
  return parsed.session;
}
