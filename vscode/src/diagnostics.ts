import type { Notice, SessionSnapshot, TranscriptEntry } from "./protocol";
import type { ShellEntry } from "./shell";

export interface Server {
  server_name: string;
  status: string;
  tool_count: number;
}

export interface Diagnostics {
  servers: Server[];
  providers: Record<string, number>;
  notices: { provider: string; code: string; cached: boolean }[];
}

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
export function inspectionReport(section: "tools" | "plugins" | "lsp", raw: string, filter = "") {
  const data = JSON.parse(raw);
  const field = (value: unknown) => typeof value === "string" ? value.replace(/\s+/g, " ").slice(0, 200) : "unknown";
  const lines: string[] = [];
  if (section === "plugins") {
    if (!data.plugins.length) return "No loaded plugins.";
    lines.push(`Plugins · ${data.plugins.length}`);
    for (const plugin of data.plugins) {
      lines.push(`${field(plugin.name)} ${field(plugin.version)} · ${field(plugin.state)} · ${plugin.tool_names.length} tools · ${plugin.skill_count} skills · ${plugin.facet_count} facets · ${plugin.subagent_count} subagents`);
    }
  } else if (section === "lsp") {
    lines.push("Language servers");
    for (const server of data.active) lines.push(`${field(server.server_id)} · ${field(server.state)}`);
    for (const group of data.failure_history ?? []) {
      const last = group.events.at(-1);
      if (last) lines.push(`${field(group.server_id)} · last failure: ${field(last.phase)} · ${field(last.kind)}`);
    }
    for (const key of ["installed", "missing"]) {
      const names = data[key].map((server: { server_id: string }) => field(server.server_id));
      if (names.length) lines.push(`${key === "installed" ? "Installed" : "Missing"}: ${names.join(", ")}`);
    }
    if (lines.length === 1) lines.push("No language servers for this workspace.");
  } else {
    lines.push(`Tools · ${field(data.facet)} · ${field(data.model)}`);
    const query = filter.toLowerCase();
    for (const [bucket, label] of [["full_schema", "Loaded"], ["revealed", "Revealed"],
      ["deferred_catalog", "Deferred"], ["hidden", "Hidden"], ["unresolved_names", "Unresolved"]]) {
      const names = (data.plan[bucket] ?? []).map((tool: string | { name: string }) =>
        field(typeof tool === "string" ? tool : tool.name)).filter((name: string) => name.toLowerCase().includes(query));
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

  add(after: string | undefined, level: Diagnostic["level"], text: string) {
    const message: Diagnostic = { id: `diagnostic:${++this.sequence}`, kind: "diagnostic", level, text };
    this.append(after, message);
    return message;
  }

  append(after: string | undefined, message: LocalEntry) {
    if (this.entries.some(entry => entry.message.id === message.id)) return;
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
      if (current) current.text = text;
      else this.issues.set(key, this.add(after, "warning", text));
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
    this.entries = [];
    this.issues.clear();
    this.servers.clear();
  }

  merge(messages: TranscriptEntry[]): TranscriptEntry[] {
    if (!this.entries.length) return messages;
    const groups = new Map<string | undefined, LocalEntry[]>();
    for (const entry of this.entries) {
      const group = groups.get(entry.after) ?? [];
      // Warning text can change in place. Preserve what the panel actually saw.
      group.push(entry.message.kind === "diagnostic" ? { ...entry.message } : entry.message);
      groups.set(entry.after, group);
    }
    const combined: TranscriptEntry[] = [...groups.get(undefined) ?? []];
    for (const message of messages) {
      combined.push(message, ...groups.get(message.id) ?? []);
    }
    return combined;
  }
}
