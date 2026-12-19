import * as vscode from "vscode";
import type { ActivitySummary } from "../../native";
import type { SessionId } from "../identity";
import type { Pending } from "../permissions";
import { native, type Entry } from "../sessions";

const attention = {
  waiting: ["Needs input", "question", "notificationsWarningIcon.foreground"],
  permission: ["Permission needed", "shield", "notificationsWarningIcon.foreground"],
  plan: ["Review plan", "checklist", "notificationsWarningIcon.foreground"],
  tui: ["Respond in TUI", "terminal", "notificationsWarningIcon.foreground"],
} as const;

export const indicators = {
  ...attention,
  working: ["Working", "loading~spin", "charts.blue"],
  completed: ["Completed", "check", "testing.iconPassed"],
  failed: ["Failed", "error", "errorForeground"],
  reconnecting: ["Reconnecting", "sync~spin", "charts.yellow"],
  offline: ["Disconnected", "debug-disconnect", "descriptionForeground"],
  idle: ["Idle", "circle-outline", "descriptionForeground"],
} as const;
export type SessionIndicator = keyof typeof indicators;

export function pendingIndicator(pending?: Pending): keyof typeof attention | undefined {
  if (pending?.permissions.length) return "permission";
  if (pending?.decisions.some(d => d.type === "interrogative" && d.interrogative_type === "plan_handoff")) return "plan";
  if (pending?.decisions.length) return "waiting";
  if (pending?.needsTui) return "tui";
}

export function turnIndicator(outcome: unknown) {
  return outcome === "completed" ? "completed" : outcome === "errored" ? "failed" : "idle";
}

export class SidebarActivity {
  private readonly panels = new Map<SessionId, vscode.WebviewPanel>();
  private readonly states = new Map<SessionId, SessionIndicator>();
  private readonly completions = new Map<SessionId, NodeJS.Timeout>();
  private readonly unread = new Set<SessionId>();
  private readonly summaries = new Map<SessionId, ActivitySummary>();
  private timer?: NodeJS.Timeout;
  private checking = false;
  private visible = false;
  private disposed = false;
  private rows: Entry[] = [];
  private readonly focus = vscode.window.onDidChangeWindowState(({ focused }) => {
    if (focused) for (const [id, panel] of this.panels) if (panel.active) this.markRead(id);
  });

  constructor(private readonly changed: (id: SessionId, count: number) => void) {}

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    for (const timer of this.completions.values()) clearTimeout(timer);
    this.focus.dispose();
  }

  track(id: SessionId, panel: vscode.WebviewPanel) {
    this.panels.set(id, panel);
    this.summaries.delete(id);
    panel.onDidDispose(() => {
      this.panels.delete(id);
      this.schedule();
    });
  }

  markRead(id: SessionId) {
    if (vscode.window.state.focused && this.unread.delete(id)) this.changed(id, this.unread.size);
  }

  get(id: SessionId): { state?: SessionIndicator; unread: boolean } {
    const state = this.states.get(id);
    // Keep the underlying outcome so a repeated poll doesn't revive the checkmark.
    const expired = state === "completed" && !this.completions.has(id);
    return { state: expired ? "idle" : state, unread: this.unread.has(id) };
  }

  update(id: SessionId, state: SessionIndicator, activity = false) {
    if (this.disposed) return;
    const previous = this.states.get(id);
    const background = !this.panels.get(id)?.active || !vscode.window.state.focused;
    const unread = background && (activity || (state in attention && !(previous && previous in attention)));
    if (previous === state && !activity) return;
    clearTimeout(this.completions.get(id));
    this.completions.delete(id);
    if (state === "completed") {
      this.completions.set(id, setTimeout(() => {
        this.completions.delete(id);
        this.changed(id, this.unread.size);
      }, 30_000));
    }
    this.states.set(id, state);
    if (unread) this.unread.add(id);
    this.changed(id, this.unread.size);
  }

  show(visible: boolean, rows = this.rows) {
    this.visible = visible;
    this.rows = rows;
    const live = new Set(rows.map(row => row.sessionId));
    for (const id of this.states.keys()) {
      if (live.has(id) || this.panels.has(id)) continue;
      clearTimeout(this.completions.get(id));
      this.completions.delete(id);
      this.states.delete(id);
      this.summaries.delete(id);
      if (this.unread.delete(id)) this.changed(id, this.unread.size);
    }
    this.schedule();
  }

  private schedule(delay = 0) {
    clearTimeout(this.timer);
    if (this.disposed || this.checking || !this.visible) return;
    this.timer = setTimeout(() => void this.check(), delay);
  }

  private async check() {
    const rows = this.rows;
    const targets = rows.filter(row => !this.panels.has(row.sessionId));
    if (!targets.length) return;
    this.checking = true;
    try {
      const summaries = await native.sessionActivity(Object.fromEntries(targets.map(row => [row.sessionId, row.projectPath])),
        Object.fromEntries(this.summaries));
      if (this.disposed || !this.visible || rows !== this.rows) return;
      for (const { sessionId: id } of targets) {
        if (this.panels.has(id)) continue;
        const summary = summaries[id];
        if (!summary) {
          this.update(id, "offline");
          continue;
        }
        const previous = this.summaries.get(id);
        this.summaries.set(id, summary);
        const changed = previous && previous.epoch === summary.epoch &&
          (previous.busy || previous.historyTotal < summary.historyTotal);
        const state = summary.attention ? "waiting" : summary.busy ? "working" : turnIndicator(summary.outcome);
        this.update(id, state, changed && (state === "completed" || state === "failed"));
      }
    } catch (error) {
      console.warn("Polytoken: could not refresh live session indicators", error);
    } finally {
      this.checking = false;
      this.schedule(rows === this.rows ? 5000 : 0);
    }
  }
}
