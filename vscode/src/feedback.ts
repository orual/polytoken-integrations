import * as vscode from "vscode";
import type { Session } from "../native";
import type { Diagnostics } from "./diagnostics";
import type { ReportAction, SessionSnapshot } from "./protocol";

export async function diagnosticSummary(session: Session | undefined, snapshot?: SessionSnapshot) {
  const [version, data] = await Promise.all([
    session?.inspect("version").then(raw => JSON.parse(raw).version).catch(() => undefined),
    session?.diagnostics().then((raw): Diagnostics => JSON.parse(raw)).catch(() => undefined),
  ]);
  const extension = vscode.extensions.getExtension("orual.polytoken")?.packageJSON.version;
  const remote = vscode.env.remoteName;
  const host = !remote ? "local" : ["ssh-remote", "tunnel", "wsl", "dev-container"].includes(remote) ? remote : "remote";
  // Only include aggregate counts and platform facts. Even model and server names can be private.
  const lines = [
    `Polytoken extension: ${extension ?? "unknown"}`,
    `VS Code: ${vscode.version} (${vscode.env.uiKind === vscode.UIKind.Web ? "web" : "desktop"})`,
    `Workspace host: ${host}, ${process.platform}-${process.arch}, Node ${process.versions.node}`,
    `Daemon: ${typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version : "unavailable"}`,
  ];
  if (snapshot) {
    lines.push(`Session: ${snapshot.status} · ${snapshot.messages.length} transcript entries`,
      `Queue: ${snapshot.queue?.items.length ?? 0} prompts · ${snapshot.notificationCount ?? "unknown"} notifications`);
    if (snapshot.usage) lines.push(`Context: ${snapshot.usage.used}/${snapshot.usage.limit} tokens`);
  }
  if (data) {
    lines.push(`Providers: ${Object.keys(data.providers).length} · ${data.notices.length} discovery warnings`,
      `MCP: ${data.servers.filter(s => s.status === "connected").length}/${data.servers.length} connected`);
  }
  return lines.join("\n");
}

export async function shareReport(session: Session | undefined, action: ReportAction, text: string) {
  if (typeof text !== "string" || !text.trim()) return "Enter a report first.";
  if (action === "copy") {
    await vscode.env.clipboard.writeText(text);
    return "Copied.";
  }
  if (action !== "upstream") return "Unknown feedback destination.";
  if (!session) return "Reconnect before sending feedback.";
  const send = "Send to Polytoken";
  const choice = await vscode.window.showWarningMessage("Send this report to Polytoken?", {
    modal: true, detail: text,
  }, send);
  if (choice !== send) return "Cancelled.";
  try {
    return await session.reportFeedback(text);
  } catch {
    return "Could not confirm feedback delivery. Check before sending again.";
  }
}
