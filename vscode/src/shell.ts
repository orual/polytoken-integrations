import type { ToolEntry } from "./protocol";
import type { ShellOutput } from "../native";

export interface ShellEntry {
  kind: "shell";
  editCallId?: string;
  cwd?: string;
  id: string;
  timestamp?: string;
  source: "Private" | "Shared" | "Agent";
  model?: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode?: number;
  status?: ToolEntry["status"];
  durationMs?: number;
  details?: string;
}

export function localShellEntry(id: string, result: Record<string, unknown> | ShellOutput, durationMs?: number): ShellEntry {
  return {
    kind: "shell", id, source: result.shared_with_agent === true ? "Shared" : "Private",
    timestamp: typeof result.emitted_at === "string" ? result.emitted_at : undefined,
    command: String(result.command ?? ""),
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    exitCode: typeof result.exit_code === "number" ? result.exit_code : undefined,
    durationMs,
  };
}

export function agentShellEntry(tool: ToolEntry, cwd?: string): ShellEntry | ToolEntry {
  const command = tool.input.find(field => field.label === "command")?.value;
  if (!command) return tool;
  const text = tool.text ?? "";
  // Polytoken puts log paths before the streams on failure and after them on success.
  const logs = /(?:^|\n)full_output:\n  stdout_log: [^\n]+\n  stderr_log: [^\n]+(?=\nstdout:\n|$)/.exec(text);
  const output = /^exit_code=(-?\d+)\nstdout:\n([\s\S]*?)\nstderr:\n([\s\S]*)$/.exec(
    logs ? text.slice(0, logs.index) + text.slice(logs.index + logs[0].length) : text);
  const details = tool.input.filter(field => field.label !== "command").map(field => `${field.label}: ${field.value}`);
  if (output && logs) details.push(logs[0].trim());
  return {
    kind: "shell", source: "Agent", model: tool.model, id: tool.id, timestamp: tool.timestamp, command,
    editCallId: output?.[1] === "0" && tool.status === "Completed" ? tool.editCallId : undefined,
    cwd,
    stdout: output?.[2] ?? text,
    stderr: output?.[3] ?? "",
    exitCode: output ? Number(output[1]) : undefined,
    status: tool.status, durationMs: tool.durationMs, details: details.join("\n"),
  };
}
