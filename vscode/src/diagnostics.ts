import type { Notice, SessionSnapshot, TranscriptEntry } from "./protocol";
import type { ShellEntry } from "./shell";
import { record } from "./protocol";

import type { Diagnostics, DiagnosticServer as Server } from "../native";
export type { Diagnostics } from "../native";

export type Diagnostic = {
  id: string;
  kind: "diagnostic";
  timestamp?: string;
  level: "info" | "warning" | "error";
  text: string;
};

export function serverStatus(server: Server) {
  return server.status === "connected"
    ? `connected · ${server.tool_count} tool${server.tool_count === 1 ? "" : "s"}`
    : server.status;
}

function providerIssue(notice: Diagnostics["notices"][number]) {
  const reason = /^[a-z0-9_-]{1,80}$/i.test(notice.code) ? notice.code.replaceAll("_", " ") : "discovery warning";
  return `${notice.provider}: ${reason} · ${notice.cached ? "cached models available" : "no cached models"}`;
}

export function providerReport(data: Diagnostics) {
  const lines = Object.entries(data.providers).map(([name, count]) => `${name} · ${count} model${count === 1 ? "" : "s"}`);
  return ["Providers", ...(lines.length ? lines : ["No models available"]), ...data.notices.map(providerIssue)].join("\n");
}

export function sessionReport(session: SessionSnapshot) {
  return [
    `Session · ${session.id} · ${session.status}`,
    `Project: ${session.projectPath}`,
    `Directory: ${session.cwd ?? session.projectPath}`,
    `Model: ${session.model ?? "unknown"} · Facet: ${session.facet ?? "unknown"}`,
    `${session.queue?.items.length ?? 0} queued · ${session.skills.length} skills · ${session.subagents.length} subagent types`,
  ].join("\n");
}

// Allowlist display fields. Reports must not include server commands, raw errors or tool schemas.
export function inspectionReport(section: "tools" | "plugins" | "lsp", raw: unknown, filter = "") {
  let warned = false;
  const warn = () => {
    if (!warned) console.warn("Polytoken: some inspection data could not be displayed.");
    warned = true;
  };
  const object = (value: unknown): Record<string, unknown> => {
    if (record(value)) return value;
    warn(); return {};
  };
  const array = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value;
    if (value != null) warn();
    return [];
  };
  const data = object(raw);
  const field = (value: unknown) => {
    if (typeof value === "string") return value.replace(/\s+/g, " ").slice(0, 200);
    warn(); return "unknown";
  };
  const count = (value: unknown) => {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
    warn(); return "unknown";
  };
  const lines: string[] = [];
  if (section === "plugins") {
    const plugins = array(data.plugins);
    if (!plugins.length) return "No loaded plugins.";
    lines.push(`Plugins · ${plugins.length}`);
    for (const row of plugins) {
      const plugin = object(row);
      lines.push(`${field(plugin.name)} ${field(plugin.version)} · ${field(plugin.state)} · ${array(plugin.tool_names).length} tools · ${count(plugin.skill_count)} skills · ${count(plugin.facet_count)} facets · ${count(plugin.subagent_count)} subagents`);
    }
  } else if (section === "lsp") {
    lines.push("Language servers");
    for (const row of array(data.active)) {
      const server = object(row);
      lines.push(`${field(server.server_id)} · ${field(server.state)}`);
    }
    for (const row of array(data.failure_history)) {
      const group = object(row);
      const last = array(group.events).at(-1);
      if (last) {
        const event = object(last);
        lines.push(`${field(group.server_id)} · last failure: ${field(event.phase)} · ${field(event.kind)}`);
      }
    }
    for (const key of ["installed", "missing"]) {
      const names = array(data[key]).map(server => field(object(server).server_id));
      if (names.length) lines.push(`${key === "installed" ? "Installed" : "Missing"}: ${names.join(", ")}`);
    }
    if (lines.length === 1) lines.push("No language servers for this workspace.");
  } else {
    lines.push(`Tools · ${field(data.facet)} · ${field(data.model)}`);
    const query = filter.toLowerCase();
    const plan = object(data.plan);
    for (const [bucket, label] of [["full_schema", "Loaded"], ["revealed", "Revealed"],
      ["deferred_catalog", "Deferred"], ["hidden", "Hidden"], ["unresolved_names", "Unresolved"]]) {
      const names = array(plan[bucket]).map(tool =>
        field(typeof tool === "string" ? tool : object(tool).name)).filter(name => name.toLowerCase().includes(query));
      if (names.length) lines.push(`${label} (${names.length}): ${names.join(", ")}`);
    }
    if (lines.length === 1) lines.push("No matching tools.");
  }
  return lines.join("\n");
}

// Local notices are anchored to the transcript, never sent to the model.
type LocalEntry = Diagnostic | ShellEntry | Notice;

export class ThreadDiagnostics {
  private sequence = 0;
  private entries: { after?: string; message: LocalEntry }[] = [];
  private issues = new Map<string, Diagnostic>();
  private servers = new Map<string, string>();
  private merged?: { source: TranscriptEntry[]; rows: TranscriptEntry[] };

  add(after: string | undefined, level: Diagnostic["level"], text: string) {
    const message: Diagnostic = { id: `diagnostic:${++this.sequence}`, kind: "diagnostic", level, text };
    this.append(after, message);
    return message;
  }

  append(after: string | undefined, message: LocalEntry) {
    if (this.entries.some(entry => entry.message.id === message.id)) return;
    this.merged = undefined;
    this.entries.push({ after, message });
    if (this.entries.length > 50) {
      const removed = this.entries.shift();
      for (const [key, issue] of this.issues) if (issue === removed?.message) this.issues.delete(key);
    }
  }

  update(after: string | undefined, data: Diagnostics) {
    const next = new Map<string, string>();
    for (const notice of data.notices) {
      const key = `Provider ${notice.provider}`;
      next.set(key, [next.get(key), providerIssue(notice)].filter(Boolean).join("\n"));
    }
    for (const server of data.servers) {
      const previous = this.servers.get(server.server_name);
      const key = `MCP ${server.server_name}`;
      if (server.status === "disconnected" || server.status === "reconnecting") {
        next.set(key, `${key}: ${server.status}`);
      } else if (previous && previous !== server.status && !this.issues.has(key)) {
        this.add(after, "info", `${key}: ${serverStatus(server)}`);
      }
    }
    this.servers = new Map(data.servers.map(server => [server.server_name, server.status]));
    for (const [key, text] of next) {
      const current = this.issues.get(key);
      if (!current) this.issues.set(key, this.add(after, "warning", text));
      else if (current.text !== text) {
        current.text = text;
        this.merged = undefined;
      }
    }
    for (const key of this.issues.keys()) {
      if (!next.has(key)) {
        const server = data.servers.find(server => `MCP ${server.server_name}` === key);
        this.issues.delete(key);
        this.add(after, "info", `${key}: ${server ? serverStatus(server) : "warning cleared"}`);
      }
    }
  }

  clear() {
    this.merged = undefined;
    this.entries = [];
    this.issues.clear();
    this.servers.clear();
  }

  merge(messages: TranscriptEntry[]): TranscriptEntry[] {
    if (!this.entries.length) return messages;
    if (this.merged?.source === messages) return this.merged.rows;
    const groups = new Map<string | undefined, LocalEntry[]>();
    for (const entry of this.entries) {
      const group = groups.get(entry.after) ?? [];
      // Warning text can change in place. Preserve what the panel actually saw.
      group.push(entry.message.kind === "diagnostic" ? { ...entry.message } : entry.message);
      groups.set(entry.after, group);
    }
    const combined: TranscriptEntry[] = [...groups.get(undefined) ?? []];
    for (const message of messages) {
      combined.push(message);
      const after = groups.get(message.id);
      if (after) combined.push(...after);
    }
    this.merged = { source: messages, rows: combined };
    return combined;
  }
}
