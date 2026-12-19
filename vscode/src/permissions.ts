import type { Session } from "../native";
import { parseDecision, type DecisionRequest } from "./decision";
import { record } from "./protocol";

export interface Approval {
  id: string;
  question: string;
  details: string;
  explanation?: string;
  risk?: string;
  permissiveness?: string;
}

export interface Pending {
  permissions: Approval[];
  decisions: DecisionRequest[];
  annotations?: Record<string, string>;
  edited?: string[];
  needsTui: boolean;
}

export function pendingRequests(items: unknown): Pending {
  if (!Array.isArray(items)) throw new Error("Invalid pending requests");
  const permissions: Approval[] = [];
  const decisions: DecisionRequest[] = [];
  for (const item of items) {
    const request = parseDecision(item);
    if (request) {
      decisions.push(request);
      continue;
    }
    if (!record(item) || item.interrogative_type !== "permission" || typeof item.interrogative_id !== "string" ||
        typeof item.question !== "string") continue;
    const report = record(item.permission_classifier_unsure_report) ? item.permission_classifier_unsure_report : {};
    const details = [item.permission_tool_call, item.permission_candidate_rule, item.extension_context]
      .filter(part => part != null).map(part => JSON.stringify(part, null, 2)).join("\n");
    permissions.push({
      id: item.interrogative_id, question: item.question, details,
      explanation: typeof report.explanation === "string" ? report.explanation : undefined,
      risk: typeof report.risk_level === "string" ? report.risk_level : undefined,
      permissiveness: typeof report.user_permissiveness_level === "string" ? report.user_permissiveness_level : undefined,
    });
  }
  const needsTui = permissions.length + decisions.length < items.length;
  if (needsTui) console.warn("Polytoken: unsupported pending request; use the TUI to respond.");
  return { permissions, decisions, needsTui };
}

// A transcript replay can race a decision or fail independently. Only reads
// started after the last answer may put a request back on screen.
export class Approvals {
  private revision = 0;
  private pending: Pending = { permissions: [], decisions: [], needsTui: false };
  private readonly answering = new Set<string>();

  constructor(private readonly source: Pick<Session, "pendingPermissions" | "answerPermission" | "answerRequest">,
    private readonly publish: (pending: Pending, requestIds?: Set<string>) => void) {}

  async refresh() {
    const revision = ++this.revision;
    const items = await this.source.pendingPermissions();
    if (revision !== this.revision) return;
    this.pending = pendingRequests(items);
    // Include requests that only the TUI can render, without forwarding their payloads.
    const ids = new Set<string>();
    for (const item of items) ids.add(record(item) && typeof item.interrogative_id === "string" ? item.interrogative_id : "unknown");
    this.publish(this.pending, ids);
  }

  plan(id: string) {
    const decision = this.pending.decisions.find(item => item.interrogative_id === id);
    if (decision?.type === "interrogative" && decision.interrogative_type === "plan_handoff") {
      return decision.plan_handoff.plan_text;
    }
  }

  answer(id: string, granted: boolean) {
    return this.submit(id, typeof granted === "boolean" && this.pending.permissions.some(item => item.id === id),
      () => this.source.answerPermission(id, granted));
  }

  respond(id: string, answer: object) {
    if (this.answering.has(id)) throw new Error("Already answering this request.");
    if (!this.pending.decisions.some(item => item.interrogative_id === id)) throw new Error("This request is no longer pending.");
    return this.submit(id, true, () => this.source.answerRequest(id, answer));
  }

  private async submit(id: string, valid: boolean, send: () => Promise<void>) {
    if (this.answering.has(id)) return;
    if (!valid) {
      this.publish(this.pending);
      return;
    }
    this.answering.add(id);
    try {
      await send();
      this.revision++;
      this.pending = {
        ...this.pending,
        permissions: this.pending.permissions.filter(item => item.id !== id),
        decisions: this.pending.decisions.filter(item => item.interrogative_id !== id),
      };
      this.publish(this.pending);
    } finally {
      this.answering.delete(id);
    }
  }
}
