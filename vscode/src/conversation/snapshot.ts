import type { NativeSnapshot, SessionState } from "../../native";
import type { PromptId, SessionId } from "../identity";
import { inputQueue, type QueueEvents } from "./inputQueue";
import { names, record, transcript, type ReferenceModel, type SessionSnapshot, type TranscriptEntry } from "../protocol";
import { providerNotice } from "../provider";

function referenceModels(value: unknown[]): ReferenceModel[] {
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

function sidebar(state: SessionState) {
  const unavailable: string[] = [];
  function rows<T>(field: "todos" | "flags" | "conversation_updates", parse: (row: Record<string, unknown>) => T | undefined): T[] {
    const values = state[field] ?? [];
    const items: T[] = [];
    for (const [index, row] of values.entries()) {
      const item = record(row) ? parse(row) : undefined;
      if (item !== undefined) items.push(item);
      else {
        console.warn(`Polytoken: unsupported state.${field}[${index}]`);
        unavailable.push(`${field.replaceAll("_", " ")} · item ${index + 1} unavailable`);
      }
    }
    return items;
  }
  const paths = new Set<string>();
  const flags = rows<SessionSnapshot["flags"][number]>("flags", row => {
    if (typeof row.path !== "string" || !row.path || paths.has(row.path) ||
        (row.mode !== "included" && row.mode !== "referenced")) return;
    paths.add(row.path);
    return { path: row.path, mode: row.mode };
  });
  const ids = new Set<number>();
  const todos = rows<SessionSnapshot["todos"][number]>("todos", row => {
    const { id, title, status } = row;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0 || ids.has(id) || typeof title !== "string" ||
        (status !== "pending" && status !== "in_progress" && status !== "done" && status !== "blocked")) return;
    ids.add(id);
    return { id, title, status, description: typeof row.description === "string" ? row.description : "" };
  });
  const updates = rows("conversation_updates", row => typeof row.text === "string"
    ? { text: row.text, timestamp: typeof row.emitted_at === "string" ? row.emitted_at : undefined }
    : undefined).filter(update => update.text.trim());
  return { flags, todos, updates, unavailable };
}

export function sessionFromNative(value: NativeSnapshot, identity: { id: SessionId; projectPath: string },
  failures?: ReadonlyMap<PromptId, string>, queueEvents?: QueueEvents,
  messages: TranscriptEntry[] = transcript(value.history ?? [], failures)): SessionSnapshot {
  const state = value.state;
  const sync = value.sync ?? {};
  const turn = sync.turn;
  const usage = state.context_usage;
  const scm = state.source_control;
  const goal = state.current_goal;
  const blocked = record(state.systemic_failure) ? state.systemic_failure.reason : undefined;
  return {
    ...identity,
    ...sidebar(state),
    skills: state.available_skills,
    subagents: state.available_subagents,
    referenceModels: referenceModels(state.available_models ?? []),
    modelGroups: state.model_groups,
    queue: inputQueue(sync, queueEvents),
    autoHandoffActive: state.adventurous_handoff_active,
    canQueue: record(sync.actions) && sync.actions.can_queue_input === true,
    providerWait: record(state.active_backoff) ? providerNotice({ ...state.active_backoff, type: "retry_wait" }) :
      record(state.active_cooldown) ? providerNotice({ ...state.active_cooldown, type: "provider_cooldown_wait" }) : undefined,
    blocked: typeof blocked === "string" ? `Session blocked: ${blocked.replaceAll("_", " ")}` : undefined,
    historyRevision: value.historyRevision ?? undefined,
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
    cwd: state.cwd,
    plan: state.active_plan?.trim()
      ? { text: state.active_plan, path: state.plan_path, directory: state.session_dir }
      : undefined,
    title: state.session_title,
    status: value.turnInFlight ? "busy" : "idle",
    promptId: record(turn) && typeof turn.prompt_id === "string" ? turn.prompt_id as PromptId : undefined,
    model: state.active_model,
    facet: state.active_facet,
    messages,
  };
}
