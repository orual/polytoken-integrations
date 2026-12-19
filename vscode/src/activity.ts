import { isAbsolute } from "node:path";
import type { Session } from "../native";
import { running, type Activity, type MonitorJob, type MonitorFocus, type MonitorDetail } from "./monitor";
import { isCompletion, isSpawn, record, spawnSelection, transcript, type EditEntry } from "./protocol";
import { ToolChanges, workspaceChanges } from "./changes";

type Source = Pick<Session, "jobs" | "jobOutput" | "subagentHistory" | "cancelJob">;
const pageSize = 128;
const tailBytes = 32 * 1024;
const string = (value: unknown) => typeof value === "string" && value ? value : undefined;

export function projectJobs(rows: readonly unknown[], history: readonly unknown[],
  warn: () => void = () => console.warn("Polytoken: some activity data could not be displayed.")): MonitorJob[] {
  const jobs = new Map<string, MonitorJob>();
  const unavailable: MonitorJob[] = [];
  for (const value of rows) {
    const row = record(value) ? value : {};
    const state = record(row.status) ? row.status : {};
    const handle = string(row.handle), kind = string(row.kind), status = string(state.status);
    const usable = !!handle && !!status && (kind === "subagent" || kind === "shell") && !jobs.has(handle);
    const child = kind === "subagent";
    const tool = record(row.current_tool) ? row.current_tool : undefined;
    const toolName = string(tool?.tool_name);
    const parent = record(row.parent) ? row.parent : undefined;
    const date = typeof row.ended_at === "string" ? Date.parse(row.ended_at) : NaN;
    if (!usable || (row.current_tool != null && !toolName) ||
        (row.ended_at != null && !Number.isFinite(date))) warn();
    const job: MonitorJob = {
      handle: handle ?? "",
      ...(usable ? {} : { unavailable: true }),
      kind: kind ?? "unknown",
      model: string(row.model),
      reasoningEffort: string(row.reasoning_effort),
      status: status ?? "unknown",
      endedAt: Number.isFinite(date) ? date : undefined,
      title: (child ? string(row.subagent_handle) : string(row.command_line) ?? string(row.tool_name)) ?? handle ?? "Unavailable job",
      parentHandle: string(parent?.handle),
      subagentHandle: usable && child ? string(row.subagent_handle) ?? handle : undefined,
      progress: string(row.subagent_progress) ?? string(row.subagent_activity),
      currentTool: toolName ? { name: toolName, brief: string(tool?.brief) } : undefined,
      exitCode: typeof state.exit_code === "number" && Number.isInteger(state.exit_code) ? state.exit_code : undefined,
      error: string(state.error),
    };
    if (usable && handle) jobs.set(handle, job);
    else unavailable.push(job);
  }
  // Retained conversations can outlive the job registry.
  const children = new Map(Array.from(jobs.values()).filter(job => job.subagentHandle).map(job => [job.subagentHandle, job]));
  for (const item of history) {
    if (!record(item)) continue;
    const handle = string(item.handle);
    if (!handle) continue;
    if (isSpawn(item.type)) {
      let job = children.get(handle);
      if (!job) {
        job = { handle, subagentHandle: handle, title: handle,
          status: "history", kind: "subagent" };
        children.set(handle, job);
        jobs.set(handle, job);
      }
      job.location = record(item.launch) ? string(item.launch.cwd) : undefined;
      const spawn = spawnSelection(item);
      job.spawnModel = spawn?.model;
      job.model ??= job.spawnModel;
      if (job.spawnModel) job.reasoningEffort = spawn?.effort
        ?? (job.spawnModel === job.model ? job.reasoningEffort : undefined);
    } else if (isCompletion(item.type)) {
      const job = children.get(handle);
      if (job && job.status === "history") job.progress = string(item.result_summary);
    }
  }
  for (const [index, job] of unavailable.entries()) {
    let key = `unavailable:${index}`;
    while (jobs.has(key)) key = `_${key}`;
    job.handle = key;
    jobs.set(key, job);
  }
  return Array.from(jobs.values()).sort((a, b) => Number(running(b)) - Number(running(a)));
}

export class ChildHistory {
  private offset = 0;
  private readonly stack: string[] = [];
  private items: unknown[] = [];
  private readonly edits = new ToolChanges();
  private messages?: ReturnType<typeof transcript>;

  get cwd() { return this.stack.at(-1); }
  get totals() { return this.edits.totals(); }
  get changes() { return { tool: this.edits.snapshot() }; }
  get editCalls() { return this.edits.calls; }

  async read(source: Source, handle: string, launch?: string) {
    await this.update(source, handle, launch);
    return this.messages ??= transcript(this.items);
  }

  async update(source: Source, handle: string, launch?: string, maxPages = Infinity) {
    // Incremental reads keep long-running workers cheap to watch. Keep the
    // directory stack independently of the bounded transcript preview.
    for (let i = 0; i < maxPages; i++) {
      const page = await source.subagentHistory(handle, this.offset, pageSize);
      if (page.length > pageSize) throw new Error("Invalid subagent history");
      for (const item of page) {
        this.edits.accept(item, this.cwd ?? launch);
        if (!record(item)) continue;
        if (item.type === "context_cleared") this.stack.length = 0;
        if (item.type !== "state_update" || !record(item.delta)) continue;
        const delta = item.delta;
        if (delta.type === "popd") this.stack.pop();
        if (delta.type === "pushd" && typeof delta.path === "string" && isAbsolute(delta.path)) this.stack.push(delta.path);
      }
      if (page.length) {
        this.messages = undefined;
        this.items.push(...page);
        if (this.items.length > 256) this.items.splice(0, this.items.length - 256);
      }
      this.offset += page.length;
      if (page.length < pageSize) return true;
    }
    return false;
  }

}

async function output(source: Source, handle: string, channel: "stdout" | "stderr") {
  const start = await source.jobOutput(handle, channel, 0, tailBytes);
  if (start.total <= tailBytes) return start.content;
  const tail = await source.jobOutput(handle, channel, start.total - tailBytes, tailBytes);
  return `… latest 32 KiB\n${tail.content}`;
}

export class ActivityMonitor {
  streamGroup = 0;
  private timer?: NodeJS.Timeout;
  private visible = false;
  private reading = false;
  private dirty = false;
  private children = new Map<string, ChildHistory>();
  private readonly indexed = new Set<string>();
  private retained = new Set<string>();
  private reveal?: { worker: string; callId: string };
  private jumpPending = false;
  private disposed = false;
  private visibleHandles = new Set<string>();
  private workspaces = new Map<string, ReturnType<typeof workspaceChanges>>();
  private trunk = "auto";
  private jobs: MonitorJob[] = [];
  private warnedJobs = false;
  private history: Record<string, unknown>[] = [];
  private selected: string | null = null;
  private readonly stopping = new Set<string>();
  private focus: MonitorFocus = { kind: "parent" };
  private detail: MonitorDetail | null = null;

  constructor(private readonly source: Source,
    private readonly publish: (activity: Activity) => void,
    private readonly failed: (error: unknown) => void,
    private readonly projectPath?: string,
    private indexWorker?: (job: MonitorJob, calls: EditEntry[]) => void) {}

  setIndexer(indexWorker?: (job: MonitorJob, calls: EditEntry[]) => void) {
    this.indexWorker = indexWorker;
    this.indexed.clear();
    this.refresh();
  }

  get workerHandles() { return [...this.retained]; }

  dispose() {
    this.disposed = true;
    this.show(false);
  }

  revealEdit(worker: string, callId: string) {
    this.reveal = { worker, callId };
    this.jumpPending = true;
    this.refresh();
  }

  show(visible: boolean) {
    this.visible = visible;
    if (!visible) this.visibleHandles.clear();
    clearTimeout(this.timer);
    if (visible || this.dirty) this.refresh();
  }

  visibleJobs(handles: string[]) {
    this.visibleHandles = new Set(handles);
    this.refresh();
  }

  refreshDiffs(trunk: string) {
    this.trunk = trunk;
    this.workspaces.clear();
    this.refresh();
  }

  private readWorkspace(directory: string | undefined, previews: boolean) {
    if (!this.projectPath || !directory || this.projectPath === directory) return;
    const key = `${directory}\0${previews}`;
    const cached = this.workspaces.get(key);
    if (cached) return cached;
    const changes = workspaceChanges(this.projectPath, directory, this.trunk, previews);
    this.workspaces.set(key, changes);
    if (previews) this.workspaces.set(`${directory}\0false`, changes);
    return changes;
  }

  inspectingChild(handle: string) {
    return this.visible && this.jobs.some(job => job.handle === this.selected && job.subagentHandle === handle);
  }

  reset() {
    this.children.clear();
    this.indexed.clear();
    this.retained.clear();
    this.history = [];
    this.workspaces.clear();
    this.select(null);
    this.setFocus({ kind: "parent" });
  }

  select(handle: string | null) {
    if (handle !== null && !this.jobs.some(job => job.handle === handle && !job.unavailable)) return;
    this.reveal = undefined;
    this.jumpPending = false;
    this.selected = handle;
    this.detail = handle ? { state: "loading", handle } : null;
    this.emit();
    this.refresh();
  }

  async stop(handle: string) {
    if (!this.visible || handle !== this.selected || this.stopping.has(handle) ||
        !this.jobs.some(job => job.handle === handle && running(job))) return;
    this.stopping.add(handle);
    this.emit();
    try {
      await this.source.cancelJob(handle);
    } catch (error) {
      this.stopping.delete(handle);
      this.emit();
      throw error;
    } finally {
      this.refresh();
    }
  }

  setFocus(focus: MonitorFocus) {
    this.focus = focus;
    this.emit();
    this.refresh();
  }

  private emit(revealEdit?: string) {
    if (this.visible) this.publish({ jobs: this.jobs, selectedHandle: this.selected, detail: this.detail, revealEdit,
      stopping: this.selected !== null && this.stopping.has(this.selected), focus: this.focus });
  }

  refresh(history?: readonly unknown[]) {
    if (history) {
      this.history = history.filter((item): item is Record<string, unknown> =>
        record(item) && !!string(item.type)?.startsWith("subagent_"));
      this.retained = new Set(this.history.flatMap(item => {
        const handle = string(item.handle);
        return isSpawn(item.type) && handle ? [handle] : [];
      }));
      for (const key of this.indexed) if (!this.retained.has(key)) this.indexed.delete(key);
      for (const key of this.children.keys()) if (!this.retained.has(key)) this.children.delete(key);
    }
    if (this.disposed || (!this.visible && (!this.indexWorker || this.retained.size <= this.indexed.size))) return;
    clearTimeout(this.timer);
    if (this.reading) {
      this.dirty = true;
      return;
    }
    this.reading = true;
    void this.read().catch(error => {
      if (this.visible) this.failed(error);
    }).finally(() => {
      this.reading = false;
      if (this.disposed) return;
      if (this.dirty || (this.visible && this.jobs.some(running))) {
        this.timer = setTimeout(() => this.refresh(), this.dirty ? 100 : 1200);
      }
    });
  }

  private async read() {
    this.dirty = false;
    const rows = await this.source.jobs();
    const jobs = projectJobs(rows, this.history, () => {
      if (this.warnedJobs) return;
      this.warnedJobs = true;
      console.warn("Polytoken: some activity data could not be displayed.");
    });
    if (this.disposed) return;
    const reveal = this.reveal;
    if (reveal && this.visible) {
      const job = jobs.find(job => job.subagentHandle === reveal.worker);
      if (!job) {
        this.reveal = undefined;
        this.failed("The subagent is no longer in this conversation.");
      } else this.selected = job.handle;
    }
    const previous = new Map(this.jobs.map(job => [job.handle, job]));
    for (const job of jobs) {
      const prior = previous.get(job.handle);
      if (job.subagentHandle && prior && running(prior) && !running(job)) this.workspaces.clear();
      if (prior?.subagentHandle && prior.subagentHandle === job.subagentHandle && prior.status === job.status) {
        job.edits = prior.edits;
        job.diffBase = prior.diffBase;
      }
      if (job.status === "history") job.endedAt = 0;
      else if (!["completed", "cancelled", "failed"].includes(job.status)) job.endedAt = undefined;
      else if (!Number.isFinite(job.endedAt)) job.endedAt = prior?.endedAt ?? Date.now();
    }
    const selected = this.selected;
    const focus = this.focus;
    const worker = focus.kind === "child" ? focus.handle : null;
    const watched: MonitorJob[] = [];
    const backgroundRunning: MonitorJob[] = [];
    const backgroundCompleted: MonitorJob[] = [];
    let completedCount = 0;
    // Catch up collapsed and archived workers without blocking the inspector
    // on every history page or running git/jj for offscreen worktrees.
    for (const job of jobs) {
      const handle = job.subagentHandle;
      if (!handle) continue;
      if (this.visible && (job.handle === selected || handle === worker ||
          (this.visibleHandles.has(job.handle) && (running(job) || !job.edits || !!job.diffBase)))) {
        watched.push(job);
      } else if (this.indexWorker && this.retained.has(handle) && !this.indexed.has(handle)) {
        if (running(job)) backgroundRunning.push(job);
        else if (++completedCount <= 4) backgroundCompleted.push(job);
      }
    }
    if (completedCount > 4) this.dirty = true;
    const reading = watched.concat(backgroundRunning, backgroundCompleted);
    const handles = new Set<string>();
    for (const job of reading) handles.add(job.subagentHandle!);
    for (const key of this.children.keys()) if (!handles.has(key)) this.children.delete(key);
    let detail: MonitorDetail | null = null;
    for (const [index, job] of reading.entries()) {
      const offscreen = index >= watched.length;
      if (this.disposed) return;
      const handle = job.subagentHandle!;
      const existing = this.children.get(handle);
      const child = existing ?? new ChildHistory();
      this.children.set(handle, child);
      try {
        const launch = job.location;
        const inspecting = !offscreen && job.handle === selected;
        const streamGroup = this.streamGroup;
        const messages = inspecting ? await child.read(this.source, handle, launch) : undefined;
        if (!inspecting && (offscreen || running(job) || !job.edits || handle === worker || !existing) &&
            !await child.update(this.source, handle, launch, handle === worker ? Infinity : 1)) {
          job.edits = undefined;
          this.dirty = true;
          continue;
        }
        if (this.disposed || this.children.get(handle) !== child) return;
        if (this.indexWorker && this.retained.has(handle)) {
          this.indexWorker(job, child.editCalls);
          if (!running(job)) this.indexed.add(handle);
        }
        if (offscreen) {
          if (!running(job)) this.children.delete(handle);
          continue;
        }
        const workspace = await this.readWorkspace(child.cwd ?? launch, inspecting);
        if (messages) {
          const earlierEdit = reveal?.worker === handle &&
            !messages.some(row => "editCallId" in row && row.editCallId === reveal.callId)
            ? child.editCalls.find(row => row.editCallId === reveal.callId) : undefined;
          detail = { handle: job.handle, state: "transcript", messages, streamGroup, earlierEdit, changes: { ...child.changes, workspace } };
        }
        job.edits = workspace?.totals ?? child.totals;
        job.diffBase = workspace?.base;
        if (job.handle === selected || handle === worker) job.location = child.cwd ?? job.location;
      } catch (error) {
        if (offscreen) {
          if (!running(job) && this.retained.has(handle)) this.indexed.add(handle);
          this.children.delete(handle);
          console.warn("Polytoken: could not read worker edits", handle, error);
          continue;
        }
        if (job.handle === selected || handle === worker) job.location = undefined;
        if (job.handle === selected) detail = { handle: selected, state: "error", message: String(error) };
      }
    }
    if (!this.visible) return;
    if (selected && jobs.some(job => job.handle === selected && !job.unavailable && !job.subagentHandle)) {
      const [out, err] = await Promise.allSettled([
        output(this.source, selected, "stdout"), output(this.source, selected, "stderr"),
      ]);
      detail = out.status === "rejected" && err.status === "rejected"
        ? { handle: selected, state: "error", message: String(out.reason) }
        : { handle: selected, state: "output", stdout: out.status === "fulfilled" ? out.value : undefined,
          stderr: err.status === "fulfilled" ? err.value : undefined };
    }
    if (this.selected !== selected || this.focus !== focus || !this.visible || reveal !== this.reveal) return;
    this.jobs = jobs;
    for (const handle of this.stopping) {
      if (!jobs.some(job => job.handle === handle && running(job))) this.stopping.delete(handle);
    }
    this.detail = detail;
    if (!detail) this.selected = null;
    if (worker && !jobs.some(job => job.subagentHandle === worker)) this.focus = { kind: "parent" };
    if (reveal && this.jumpPending) {
      this.jumpPending = false;
      if (detail?.state === "transcript" && (detail.earlierEdit ||
          detail.messages.some(row => "editCallId" in row && row.editCallId === reveal.callId))) {
        return this.emit(reveal.callId);
      }
      this.failed("The matching edit is no longer available in this subagent’s history.");
    }
    this.emit();
  }
}
