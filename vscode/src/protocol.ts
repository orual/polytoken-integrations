import type { Activity } from "./monitor";
import type { Diagnostic } from "./diagnostics";
import { agentShellEntry, localShellEntry, type ShellEntry } from "./shell";
import type { ProviderNotice } from "./provider";
import type { InputQueue } from "./conversation/inputQueue";
import type { HistoryRevision, PromptId, QueueItemId, QueueRevision, SessionId } from "./identity";
import type { Pending } from "./permissions";
import type { Excerpt } from "./selection";
import type { Settings } from "./commands";
import type { CompletedTurn, RewindPoint as NativeRewindPoint, Span } from "../native";
import { inputDiff, patchDiff, previewDiff, type DiffAnchor, type DiffView } from "./diff";

export type SessionStatus = "connecting" | "idle" | "busy" | "disconnected";

export const maxAttachmentBytes = 20 * 1024 * 1024;
export const maxFileImageBytes = 5_000_000;
export const maxAttachments = 16;
export interface AttachmentInfo { id: number; name: string; size: number; preview?: string }
export interface StagedPrompt { caption: string; files: { name: string; path: string; image: boolean }[] }
export interface FileMatches { query: string; files: string[]; building: boolean; truncated: boolean; failed?: boolean }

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
  | { id: string; kind: "user" | "assistant"; text: string; replyTo?: { id: string; quote: string; row: string }; staged?: StagedPrompt; timestamp?: string; model?: string; promptId?: PromptId; rawIndex?: number; rewind?: RewindPoint }
  | { id: string; kind: "compaction"; summary?: string; timestamp?: string; agent?: string; rewind?: RewindPoint }
  | ToolEntry
  | Notice;

export interface ReferenceModel {
  label: string;
  levels: string[];
  defaultLevel?: string;
}

export interface SessionSnapshot {
  id: SessionId;
  skills: string[];
  subagents: string[];
  referenceModels: ReferenceModel[];
  modelGroups: string[];
  queue?: InputQueue;
  interruptedQueue?: { id: QueueItemId; preview: string }[];
  notificationCount?: number;
  autoHandoffActive: boolean;
  canQueue: boolean;
  historyRevision?: HistoryRevision;
  earlierHistory?: boolean;
  providerWait?: ProviderNotice;
  blocked?: string;
  projectPath?: string;
  cwd?: string;
  title: string;
  updates: { text: string; timestamp?: string }[];
  goal?: { summary: string; lifecycle: string; path?: string; reason?: string };
  status: SessionStatus;
  promptId?: PromptId;
  usage?: { used: number; limit: number; estimated: boolean };
  sourceControl?: { kind: string; label: string; dirty?: boolean; ahead?: number; behind?: number };
  plan?: { text: string; path?: string; directory?: string };
  model?: string;
  facet?: string;
  messages: TranscriptEntry[];
  flags: { path: string; mode: "included" | "referenced" }[];
  todos: { id: number; title: string; description: string; status: "pending" | "in_progress" | "done" | "blocked" }[];
  unavailable?: string[];
}

export interface StreamPart { kind: "thought" | "text"; text: string }
export interface StreamPreview extends StreamPart { group: number }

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
  streamGroup: number;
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
  | { type: "historyLoaded" }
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
  | { type: "highlightResult"; id: number; ranges: Span[] }
  | { type: "pending"; pending: Pending }
  | { type: "settings"; settings: Settings }
  | { type: "commandResult"; message: string }
  | { type: "stream"; handle?: string; group: number; part: StreamPart | null }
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
  | { type: "rewind"; messageId: string; revision: HistoryRevision }
  | { type: "sendNotes" }
  | { type: "confirmReview"; id: string; send: boolean }
  | { type: "commentTranscript"; source: TranscriptQuote; comment: string }
  | { type: "updateComment"; key: string; comment: string | null }
  | DiscussionAction
  | { type: "highlight"; id: number; language: string; source: string }
  | { type: "setting"; name: string; value: string }
  | { type: "ready"; restoreReading?: boolean }
  | { type: "loadHistory" }
  | { type: "loadFullHistory" }
  | { type: "send"; content: string; context: number[]; files: number[]; interruptPromptId?: PromptId; resized?: { id: number; bytes: ArrayBuffer }[] }
  | { type: "withdraw"; revision: QueueRevision; newest: QueueItemId }
  | { type: "restoreQueued" | "dismissQueued"; id: QueueItemId }
  | { type: "pickFiles" }
  | { type: "previewAttachment" | "openAttachment"; path: string }
  | { type: "attachFiles"; files: { name: string; bytes: ArrayBuffer }[] }
  | { type: "removeFile"; id: number }
  | { type: "removeContext"; id: number }
  | { type: "cancel"; promptId: PromptId }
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

// Do not dump unrecognised payloads: they can contain private prompts, provider
// signatures, credentials or shell output. Use only a bounded protocol tag.
function fallback(location: string, value: unknown): Notice {
  const tag = record(value) && typeof value.type === "string" && /^[\w.-]{1,64}$/.test(value.type)
    ? value.type : "unknown";
  console.warn(`Polytoken: cannot display ${location} (${tag})`);
  return { kind: "notice", id: `fallback:${location}`, text: `Unsupported ${tag} item`,
    detail: `Polytoken returned an unfamiliar or incomplete record at ${location}.` };
}

// These records describe the session, not visible messages. Never display
// private commands, synthetic prompts or internal model state as a fallback.
const metadata = new Set(["session_lifecycle", "state_update", "system_reminder", "classifier_decision",
  "classifier_decision_v1", "notification", "tool_exposure_reminder", "permission_mode_switch_v1",
  "model_options_changed_v1", "model_routing_v1", "inference_outcome_v1", "image_reference",
  "mcp_server_switch", "turn_outcome_v1", "local_command"]);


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
  return typeof type === "string" && ["subagent_spawn", "subagent_spawn_v0", "subagent_spawn_v1", "subagent_spawn_v2"].includes(type);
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

export function transcript(history: unknown[], failures?: ReadonlyMap<PromptId, string>): TranscriptEntry[] {
  return projectTranscript(history, failures).messages;
}

// Retain rendered rows and the small amount of state needed across turns,
// not a second copy of raw tool inputs, outputs and diff payloads.
export interface TranscriptPrefix {
  turn: CompletedTurn;
  messages: TranscriptEntry[];
  directories: string[];
  model?: string;
  sawSwitch: boolean;
  references: Record<string, unknown>[];
  comments: Map<string, { id: string; quote: string; row: string }>;
  compactions: Set<string>;
}

export function projectTranscript(history: unknown[], failures?: ReadonlyMap<PromptId, string>, prefix?: TranscriptPrefix,
  offset = prefix?.turn.offset ?? 0) {
  const messages = prefix?.messages.slice() ?? [];
  const retained = messages.length;
  const references = prefix?.references.slice() ?? [];
  const compactions = new Set(prefix?.compactions);
  const tools = new Map<string, ToolEntry>();
  const directories = prefix?.directories.slice() ?? [];
  const shellDirectories = new Map<ToolEntry, string>();
  let batch: RewindPoint | undefined;
  const spawns = new Map<string, NonNullable<ReturnType<typeof spawnSelection>>>();
  for (const item of references) {
    const spawn = spawnSelection(item);
    if (spawn) spawns.set(spawn.handle, spawn);
  }
  let completed: CompletedTurn | undefined;
  for (const [index, item] of history.entries()) {
    const spawn = spawnSelection(item);
    if (spawn) spawns.set(spawn.handle, spawn);
    if (record(item) && item.type === "turn_outcome_v1" && item.outcome === "completed" &&
        item.superseded_by == null && typeof item.prompt_id === "string" && item.prompt_id &&
        typeof item.ended_at === "string" && item.ended_at) {
      completed = { offset: offset + index, promptId: item.prompt_id as PromptId, endedAt: item.ended_at };
    }
  }
  let model = prefix?.model;
  let sawSwitch = prefix?.sawSwitch ?? false;
  let checkpoint = prefix;
  function text(value: unknown): string {
    if (typeof value === "string") return value;
    if (record(value) && typeof value.text === "string") return value.text;
    if (record(value) && record(value.text) && typeof value.text.text === "string") return value.text.text;
    if (Array.isArray(value)) return value.map(text).filter(Boolean).join("\n");
    return "";
  }
  function blocks(items: unknown[], prefix: string, durations: unknown, origin: { rawIndex?: number; promptId?: PromptId },
    timestamp?: string, point?: RewindPoint) {
    let run = 0;
    let thought: Extract<TranscriptEntry, { kind: "thought" }> | undefined;
    items.forEach((block, i) => {
      const location = `${prefix}:${i}`;
      if (!record(block)) {
        messages.push(fallback(location, block));
        return;
      }
      if (typeof block.type === "string" && ["thinking", "redacted_thinking", "open_ai_reasoning_opaque", "copilot_reasoning_v1"].includes(block.type)) {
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
        else if (typeof block.text !== "string") messages.push(fallback(location, block));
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
        result(block, location);
      } else {
        messages.push(fallback(location, block));
      }
    });
  }
  function result(item: unknown, location: string) {
    if (!record(item)) {
      messages.push(fallback(location, item));
      return;
    }
    const id = typeof item.call_id === "string" ? item.call_id : item.tool_use_id;
    if (typeof id !== "string") {
      messages.push(fallback(location, item));
      return;
    }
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
        if (Array.isArray(item.search.locations)) {
          tool.locations = item.search.locations.flatMap((entry: unknown, index) => {
            if (!record(entry) || typeof entry.path !== "string") {
              console.warn(`Polytoken: invalid search location at ${location}:${index}`);
              return [];
            }
            return [{ path: entry.path, ...(typeof entry.line === "number" && { line: entry.line }) }];
          });
        }
      }
      tools.delete(id);
    }
  }
  history.forEach((item, index) => {
    const i = index + offset;
    const location = `history:${i}`;
    if (!record(item)) {
      messages.push(fallback(location, item));
      return;
    }
    if (i === completed?.offset && !tools.size && i > offset) {
      checkpoint = {
        turn: completed,
        messages: messages.slice(), model, sawSwitch, directories: directories.slice(),
        references: references.slice(), compactions: new Set(compactions), comments: new Map(),
      };
    }
    if (item.type === "image_reference" || isSpawn(item.type) || isCompletion(item.type)) references.push(item);
    if (item.type === "context_cleared") directories.length = 0;
    if (item.type === "state_update" && record(item.delta)) {
      if (item.delta.type === "pushd" && typeof item.delta.path === "string") directories.push(item.delta.path);
      if (item.delta.type === "popd") directories.pop();
    }
    const point = typeof item.item_id === "string" ? { itemId: item.item_id } : undefined;
    const origin = {
      rawIndex: typeof item.raw_history_index === "number" ? item.raw_history_index : undefined,
      promptId: typeof item.prompt_id === "string" ? item.prompt_id as PromptId : undefined,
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
        if (!previous.rewind && rewind) messages[messages.length - 1] = { ...previous, rewind };
        return;
      }
      messages.push({ kind: "notice", id: `history:${i}:${label}`, text, timestamp, rewind });
    }
    if (item.type === "compaction_fencepost" || item.type === "native_compaction_boundary_v1" || item.type === "subagent_compaction_notice") {
      const data = item.type === "native_compaction_boundary_v1" && record(item.boundary) ? item.boundary : item;
      if (typeof data.compaction_id !== "string" || !data.compaction_id || compactions.has(data.compaction_id)) {
        messages.push(fallback(location, item));
        return;
      }
      compactions.add(data.compaction_id);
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
      if (!record(selection)) {
        messages.push(fallback(location, item));
        return;
      }
      if (!sawSwitch && typeof selection.from_model === "string") {
        for (const [position, message] of messages.entries()) {
          if (message.kind === "assistant" || message.kind === "thought" || message.kind === "tool" ||
              (message.kind === "shell" && message.source === "Agent")) {
            if (position < retained) messages[position] = { ...message, model: selection.from_model };
            else message.model = selection.from_model;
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
      const previous = history[index - 1];
      if (record(previous) && previous.type === "rewind_reask_disclosure_v1" &&
          item.content.startsWith("The user rewound the session to your earlier ask_user_question call,")) return;
      messages.push({ id: `history:${i}`, kind: "user", text: item.content, timestamp,
        rewind: item.prompt_id ? point : undefined, ...origin });
    } else if (item.type === "assistant" && item.harness_generated !== true && Array.isArray(item.blocks)) {
      const calls = item.blocks.flatMap((block: unknown) =>
        record(block) && block.type === "tool_use" && typeof block.name === "string" ? [block.name] : []);
      batch = point && calls.length ? { ...point, batch: calls.join(", ") } : undefined;
      blocks(item.blocks, `history:${i}`, item.thinking_run_durations, origin, timestamp, point);
    } else if (item.type === "turn_outcome_v1" && item.outcome !== "completed") {
      for (const tool of tools.values()) tool.status = "Interrupted";
      tools.clear();
      if (item.outcome === "errored") {
        const detail = origin.promptId ? failures?.get(origin.promptId) : undefined;
        messages.push({ id: `history:${i}:failed`, kind: "failure",
          text: detail ?? "Turn failed. Check the Polytoken session log for details.",
          timestamp: typeof item.ended_at === "string" ? item.ended_at : timestamp });
      }
    } else if (item.type === "tool_result") {
      if (Array.isArray(item.results)) item.results.forEach((r, index) => result(r, `${location}:${index}`));
      else result(item, location);
    } else if (!(item.type === "user" && item.kind != null && item.kind !== "human") &&
        !(item.type === "assistant" && item.harness_generated === true) &&
        !(typeof item.type === "string" && metadata.has(item.type))) {
      messages.push(fallback(location, item));
    }
  });
  let comments = new Map(prefix?.comments);
  function display(message: TranscriptEntry): TranscriptEntry {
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
  }
  for (let index = retained; index < messages.length; index++) {
    if (checkpoint && checkpoint !== prefix && index === checkpoint.messages.length) {
      checkpoint.comments = comments;
      comments = new Map(comments);
    }
    messages[index] = display(messages[index]);
    if (checkpoint && index < checkpoint.messages.length) checkpoint.messages[index] = messages[index];
  }
  if (checkpoint && checkpoint !== prefix && checkpoint.messages.length === messages.length) checkpoint.comments = comments;
  return { messages, checkpoint, references, retained };
}

export function names(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(name => typeof name === "string") : [];
}
