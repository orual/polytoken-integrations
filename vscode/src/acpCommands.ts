import * as vscode from "vscode";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { chooseProject, native } from "./sessions";

const run = promisify(execFile);
const bridgeCommand = "polytoken-acp-subagent";

async function answer(child: ChildProcess, cwd: string, message: unknown) {
  if (!message || typeof message !== "object" || !("type" in message)) return;
  if (message.type === "ready") {
    void vscode.window.showInformationMessage(`ACP subagent bridge running in ${cwd}.`);
    return;
  }
  if (!("id" in message) || typeof message.id !== "string") return;
  let answer: boolean | string | null;
  if (message.type === "token") {
    answer = await vscode.window.showInputBox({
      password: true, prompt: "Enter the workspace host's POLYTOKEN_ACP_TOKEN (not saved)",
    }) ?? null;
  } else if (message.type === "permission" && "tool" in message) {
    const choice = await vscode.window.showWarningMessage(
      `Allow this ACP action in ${cwd}?`,
      { modal: true, detail: JSON.stringify(message.tool, null, 2) },
      "Allow Once");
    answer = choice === "Allow Once";
  } else return;
  if (child.connected) child.send({ id: message.id, answer });
}

export function acpCommands() {
  let bridge: ChildProcess | undefined;
  const stop = () => {
    const child = bridge;
    bridge = undefined;
    if (child?.connected) child.disconnect();
  };
  return vscode.Disposable.from(
    { dispose: stop },
    vscode.commands.registerCommand("polytoken.installAcpPlugin", async () => {
      const folder = await chooseProject();
      if (!folder) return;
      const cwd = folder.uri.fsPath;
      const confirm = await vscode.window.showWarningMessage(
        `Install the unsigned ACP subagent plugin in ${folder.name}?`,
        { modal: true, detail: "Your plugin trust settings and provider configuration will not change." },
        "Install", "Replace Existing");
      if (!confirm) return;
      const args = confirm === "Replace Existing" ? ["--replace", cwd] : [cwd];
      const cli = await native.cliPath() ?? "polytoken";
      const { stdout } = await run(bridgeCommand, ["--config"], { cwd });
      await run("polytoken-install-acp-subagent", args, { cwd, env: { ...process.env, POLYTOKEN_CLI: cli } });
      const config = await vscode.workspace.openTextDocument({ language: "yaml", content: stdout });
      await vscode.window.showTextDocument(config);
      void vscode.window.showInformationMessage("Merge the generated entries into your Polytoken config and restart the daemon. Approve acp-subagent on first load.");
    }),
    vscode.commands.registerCommand("polytoken.startAcp", async () => {
      const folder = await chooseProject();
      if (!folder) return;
      if (bridge) throw new Error("Stop the current ACP bridge before starting another.");
      const cwd = folder.uri.fsPath;
      const child = spawn(bridgeCommand, [], { cwd, stdio: ["ignore", "ignore", "pipe", "ipc"] });
      bridge = child;
      let diagnostic = "";
      child.stderr?.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-2048); });
      child.on("message", message => {
        if (child === bridge) void answer(child, cwd, message);
      });
      child.on("error", error => {
        if (child !== bridge) return;
        stop();
        void vscode.window.showErrorMessage(`Could not run ${bridgeCommand}: ${error.message}`);
      });
      child.once("exit", code => {
        if (child !== bridge) return;
        bridge = undefined;
        if (code !== 0) void vscode.window.showErrorMessage(`ACP bridge stopped: ${diagnostic || `exit ${code}`}`);
      });
    }),
    vscode.commands.registerCommand("polytoken.stopAcp", stop),
  );
}
