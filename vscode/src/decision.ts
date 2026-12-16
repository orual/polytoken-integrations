export type QuestionOption = { id: string; label: string; description?: string; justification?: string | null };
type Interrogative = { type: "interrogative"; interrogative_id: string; question: string };
export type DecisionRequest =
  | { type: "ask_user_question"; interrogative_id: string; payload: { questions: {
      id: string; question: string; context?: string | null;
      mode: "text" | "single_select" | "multi_select";
      allow_free_text?: boolean; options?: QuestionOption[];
    }[] } }
  | (Interrogative & { interrogative_type: "confirmation" | "capability";
      extension_context?: { extension_name: string; manifest_summary: string; capabilities: string[];
        plugin_package_digest?: string | null;
        signature?: { status: "signed"; identity: string } | { status: "unsigned" } | null } | null })
  | (Interrogative & { interrogative_type: "clarification";
      clarification_options?: { key: string; label: string; description?: string; justification?: string | null }[] | null })
  | (Interrogative & { interrogative_type: "goal_proposal";
      goal_proposal: { title: string; proposed_summary: string; proposed_file_path?: string | null;
        action_labels: { accept: string; reject: string } } })
  | (Interrogative & { interrogative_type: "plan_handoff";
      plan_handoff: { title: string; plan_path: string; display_path: string; plan_text: string; target_facet: string;
        action_labels: { implement_new_context: string; implement_current_context: string; cancel: string; refuse?: string } } });

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => typeof value === "object" && value !== null && !Array.isArray(value);
const string = (value: unknown): value is string => typeof value === "string";
const optionalString = (value: unknown) => value == null || string(value);

function options(value: unknown, key: string): boolean {
  if (value == null) return true;
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  return value.every(item => {
    if (!record(item) || !string(item[key]) || !item[key].trim() || ids.has(item[key]) ||
        !string(item.label) || (item.description !== undefined && !string(item.description)) ||
        !optionalString(item.justification)) return false;
    ids.add(item[key]);
    return true;
  });
}

function project(event: DecisionRequest): DecisionRequest {
  const { type, interrogative_id } = event;
  if (event.type === "ask_user_question") {
    return { type: event.type, interrogative_id, payload: { questions: event.payload.questions.map(q => ({
      id: q.id, question: q.question, context: q.context, mode: q.mode, allow_free_text: q.allow_free_text,
      options: q.options?.map(o => ({ id: o.id, label: o.label, description: o.description, justification: o.justification })),
    })) } };
  }
  const base = { type, interrogative_id, question: event.question } as Interrogative;
  switch (event.interrogative_type) {
    case "confirmation": return { ...base, interrogative_type: "confirmation" };
    case "capability": {
      const ext = event.extension_context;
      return { ...base, interrogative_type: "capability", extension_context: ext && {
        extension_name: ext.extension_name, manifest_summary: ext.manifest_summary, capabilities: [...ext.capabilities],
        plugin_package_digest: ext.plugin_package_digest,
        signature: ext.signature?.status === "signed" ? { status: "signed", identity: ext.signature.identity } :
          ext.signature ? { status: "unsigned" } : ext.signature,
      } };
    }
    case "clarification":
      return { ...base, interrogative_type: "clarification", clarification_options: event.clarification_options?.map(o => ({
        key: o.key, label: o.label, description: o.description, justification: o.justification,
      })) };
    case "goal_proposal": {
      const goal = event.goal_proposal;
      return { ...base, interrogative_type: "goal_proposal", goal_proposal: {
        title: goal.title, proposed_summary: goal.proposed_summary, proposed_file_path: goal.proposed_file_path,
        action_labels: { accept: goal.action_labels.accept, reject: goal.action_labels.reject },
      } };
    }
    case "plan_handoff": {
      const plan = event.plan_handoff;
      return { ...base, interrogative_type: "plan_handoff", plan_handoff: {
        title: plan.title, plan_path: plan.plan_path, display_path: plan.display_path, plan_text: plan.plan_text, target_facet: plan.target_facet,
        action_labels: { implement_new_context: plan.action_labels.implement_new_context,
          implement_current_context: plan.action_labels.implement_current_context, cancel: plan.action_labels.cancel,
          refuse: plan.action_labels.refuse },
      } };
    }
  }
}

export function parseDecision(value: unknown): DecisionRequest | undefined {
  if (!record(value) || !string(value.interrogative_id) || !value.interrogative_id.trim()) return;
  if (value.type === "ask_user_question") {
    if (!record(value.payload) || !Array.isArray(value.payload.questions) || !value.payload.questions.length) return;
    const ids = new Set<string>();
    const valid = value.payload.questions.every(q => {
      if (!record(q) || !string(q.id) || !q.id.trim() || ids.has(q.id) || !string(q.question) ||
          !optionalString(q.context) || (q.allow_free_text !== undefined && typeof q.allow_free_text !== "boolean") ||
          !options(q.options, "id")) return false;
      ids.add(q.id);
      const count = Array.isArray(q.options) ? q.options.length : 0;
      return q.mode === "text" ? q.allow_free_text !== false && !count :
        (q.mode === "single_select" || q.mode === "multi_select") && (q.allow_free_text !== false || count > 0);
    });
    if (valid) return project(value as DecisionRequest);
    return;
  }
  if (value.type !== "interrogative" || !string(value.question)) return;
  switch (value.interrogative_type) {
    case "confirmation":
      return project(value as DecisionRequest);
    case "capability": {
      const ext = value.extension_context;
      if (ext != null && (!record(ext) || !string(ext.extension_name) || !string(ext.manifest_summary) ||
          !Array.isArray(ext.capabilities) || !ext.capabilities.every(string) || !optionalString(ext.plugin_package_digest) ||
          (ext.signature != null && (!record(ext.signature) ||
            !(ext.signature.status === "unsigned" || (ext.signature.status === "signed" && string(ext.signature.identity))))))) return;
      return project(value as DecisionRequest);
    }
    case "clarification":
      if (options(value.clarification_options, "key")) return project(value as DecisionRequest);
      return;
    case "goal_proposal": {
      const goal = value.goal_proposal;
      if (!record(goal) || !string(goal.title) || !string(goal.proposed_summary) ||
          !optionalString(goal.proposed_file_path) || !record(goal.action_labels) ||
          !string(goal.action_labels.accept) || !string(goal.action_labels.reject)) return;
      return project(value as DecisionRequest);
    }
    case "plan_handoff": {
      const plan = value.plan_handoff;
      if (!record(plan) || !string(plan.title) || !string(plan.plan_path) || !string(plan.display_path) ||
          !string(plan.plan_text) || !string(plan.target_facet) ||
          !record(plan.action_labels) || !string(plan.action_labels.implement_new_context) ||
          !string(plan.action_labels.implement_current_context) || !string(plan.action_labels.cancel) ||
          (plan.action_labels.refuse !== undefined && !string(plan.action_labels.refuse))) return;
      return project(value as DecisionRequest);
    }
  }
}
