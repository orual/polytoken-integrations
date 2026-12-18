import * as vscode from "vscode";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { installCli } from "./installCli";
import { native } from "./sessions";

export function setupCommand(refresh: () => void) {
  let terminal: vscode.Terminal | undefined;
  let busy = false;
  const command = vscode.commands.registerCommand("polytoken.setup", async () => {
    if (terminal) return terminal.show();
    if (busy || !vscode.workspace.isTrusted) return;
    busy = true;
    try {
      let cli = await native.cliPath();
      if (!cli) {
        const destination = join(homedir(), ".local", "bin", "polytoken");
        const choice = await vscode.window.showInformationMessage(`Install Polytoken on ${hostname()}?`, {
          modal: true,
          detail: `Download the latest CLI from https://dl.polytoken.dev to ${destination}, verify its SHA-256, and open the configurator in a terminal on this host. No shell profiles will be changed.`,
        }, "Install and Set Up");
        if (!choice) return;
        await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification, title: "Installing Polytoken…", cancellable: true,
        }, async (_, token) => {
          const controller = new AbortController();
          const listener = token.onCancellationRequested(() => controller.abort());
          try {
            await installCli(destination, AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]));
          } finally {
            listener.dispose();
          }
        });
        cli = destination;
        refresh();
      }
      terminal = vscode.window.createTerminal({
        name: "Polytoken Setup", shellPath: cli, shellArgs: ["config", "ui"],
        cwd: homedir(), location: vscode.TerminalLocation.Editor,
      });
      terminal.show();
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      const help = "Installation instructions";
      if (await vscode.window.showErrorMessage(`Polytoken setup: ${error}`, help) === help) {
        await vscode.env.openExternal(vscode.Uri.parse("https://docs.polytoken.dev/installation/"));
      }
    } finally {
      busy = false;
    }
  });
  return vscode.Disposable.from(command, vscode.window.onDidCloseTerminal(closed => {
    if (closed !== terminal) return;
    terminal = undefined;
    refresh();
  }));
}
