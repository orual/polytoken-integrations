import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Draft } from "./draft";
import { acpCommands } from "./acpCommands";
import { Attribution } from "./attribution";
import { CommentAnchors } from "./commentAnchors";
import { chooseProject, native, openTui, resumeSession, Sessions, type SessionRef } from "./sessions";
import { participant } from "./chat";
import { setupCommand } from "./setup";
import { Conversation } from "./conversation";
import type { Session } from "../native";
import type { SessionId } from "./identity";
import { WorkspaceFocus } from "./focus";
import { Plans } from "./documents";
import { ReviewQueue } from "./review";
import { SessionTree } from "./sessions/tree";
import { excerpt, formatExcerpt } from "./selection";

let pendingReview: ReviewQueue | undefined;

export function deactivate() {
  return pendingReview?.flush();
}

export async function activate(context: vscode.ExtensionContext) {
  const sessions = new Sessions();
  const refresh = () => sessions.refresh();
  const panels = new Map<string, { panel: vscode.WebviewPanel; conversation: Conversation }>();
  const anchors: CommentAnchors = new CommentAnchors(join(context.globalStorageUri.fsPath, "attribution.sqlite"),
    (uri, range) => plans.createThread(uri, range), context.globalState);
  const review: ReviewQueue = new ReviewQueue(path => sessions.destination(path),
    (target, content) => panels.get(target.sessionId)?.conversation.sendFeedback(content) ?? deliver(target, content),
    async target => await panels.get(target.sessionId)?.conversation.supportsCommentReplies() ?? false, anchors,
    async (session, source) => (await open(session))?.revealSource(source));
  const plans = new Plans(review);
  if (context.storageUri) {
    const workspace = createHash("sha256").update(context.storageUri.toString()).digest("hex");
    await review.restore(context.secrets, `pendingReview.v1.${workspace}`);
    pendingReview = review;
  }
  const tree = new SessionTree(sessions, review);
  const focus = new WorkspaceFocus(() => tree.visible);
  const attribution = new Attribution(context.globalStorageUri.fsPath, open,
    (document, range, target) => plans.annotate({ document, range, target }),
    id => panels.get(id)?.conversation);
  attribution.watchHistory(sessions);
  const viewType = "polytoken.session";
  const storage = join((context.storageUri ?? context.globalStorageUri).fsPath, "drafts");
  let shuttingDown = false;

  function display(projectPath: string, session: Session | SessionId, restored?: vscode.WebviewPanel, savedDraft?: Draft) {
    const sessionId = typeof session === "string" ? session : session.id;
    const existing = panels.get(sessionId);
    if (existing) {
      restored?.dispose();
      existing.panel.reveal();
      if (typeof session !== "string") session.detach();
      return existing.conversation;
    }
    const panel = restored ?? vscode.window.createWebviewPanel(
      viewType, `Polytoken · ${sessionId}`, vscode.ViewColumn.Active,
    );
    const draft = savedDraft ?? new Draft(storage, projectPath, sessionId);
    const conversation = new Conversation(context.extensionUri, panel, projectPath, session, refresh, focus, plans, review, tree, draft, attribution);
    tree.activity.track(sessionId, panel);
    panels.set(sessionId, { panel, conversation });
    const trackFocus = () => {
      if (!panel.active) return;
      const ref = { projectPath, sessionId };
      sessions.focused(ref);
      tree.focus(ref);
    };
    trackFocus();
    panel.onDidChangeViewState(trackFocus);
    panel.onDidDispose(() => {
      panels.delete(sessionId);
      attribution.forget(projectPath, sessionId);
      if (![...panels.values()].some(other => other.panel.active)) focus.clear();
      conversation.dispose();
      if (!shuttingDown) {
        void draft.clear().catch(error => console.warn("Polytoken: could not clear draft", error));
      }
    });
    refresh();
    return conversation;
  }

  async function open(arg?: SessionRef, restored?: vscode.WebviewPanel, recoveryKey?: string): Promise<Conversation | undefined> {
    const ref = await sessions.pick(arg);
    if (!ref) {
      restored?.dispose();
      return;
    }
    const existing = panels.get(ref.sessionId);
    if (existing) {
      restored?.dispose();
      existing.panel.reveal();
      return existing.conversation;
    }
    let draft = new Draft(storage, ref.projectPath, ref.sessionId, recoveryKey);
    if (recoveryKey) {
      try {
        await draft.restore();
      } catch {
        draft = new Draft(storage, ref.projectPath, ref.sessionId);
        void vscode.window.showWarningMessage("Polytoken could not restore draft attachments. Check your draft before sending.");
      }
    }
    // Restoration must neither depend on a live daemon nor run project startup hooks.
    const session = restored ? ref.sessionId : await resumeSession(ref.projectPath, ref.sessionId);
    return display(ref.projectPath, session, restored, draft);
  }

  async function deliver(target: SessionRef, content: string): Promise<boolean> {
    const conversation = await open(target);
    if (!conversation) throw new Error("No destination session selected.");
    return conversation.sendFeedback(content);
  }

  async function selectionAction(action: "send" | "attach") {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) throw new Error("Select text in an editor first.");
    const project = vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.fsPath;
    const selected = excerpt(editor.document, editor.selection, project);
    const target = await sessions.destination(project);
    if (!target) return;
    if (action === "attach") {
      const conversation = await open(target);
      await conversation?.attach(selected);
      return;
    }
    const feedback = await vscode.window.showInputBox({
      title: `Send selection to Polytoken · ${target.sessionId}`,
      prompt: `${selected.path}:${selected.startLine}–${selected.endLine}${selected.dirty ? " (unsaved)" : ""} · Enter to send`,
      placeHolder: "What should the agent do with this selection?",
      validateInput: value => value.trim() ? undefined : "Enter feedback or instructions.",
    });
    if (!feedback?.trim()) return;
    const queued = await deliver(target, `Editor feedback\n\n${formatExcerpt(selected, feedback.trim())}`);
    void vscode.window.showInformationMessage(`Selection ${queued ? "queued for" : "sent to"} ${target.sessionId}.`);
  }

  context.subscriptions.push(
    sessions,
    attribution,
    review,
    plans,
    setupCommand(refresh),
    acpCommands(),
    vscode.commands.registerCommand("polytoken.installCommentPlugin", async () => {
      const folder = await chooseProject();
      if (!folder) return;
      const project = folder.uri.fsPath;
      const version = context.extension.packageJSON.version;
      const { install, unsignedSha256 } = require("./install.cjs");
      const source = await vscode.window.showQuickPick([
        { label: `Download unsigned preview from GitHub Release vscode-v${version}`, local: false, unsigned: true },
        { label: "Choose an unsigned preview on the workspace host…", local: true, unsigned: true },
        { label: "Choose a signed package on the workspace host…", local: true, unsigned: false },
      ], { title: `Install Polytoken comment plugin · ${folder.name}` });
      if (!source) return;
      const file = source.local ? (await vscode.window.showOpenDialog({
        title: "Select comment plugin", defaultUri: folder.uri, canSelectMany: false,
        filters: { "Polytoken plugin": ["pt-plugin"] },
      }))?.[0] : undefined;
      if (source.local && !file) return;
      const checksum = source.unsigned ? unsignedSha256 ?? await vscode.window.showInputBox({
        title: "Unsigned comment plugin", prompt: "Paste the SHA-256 for comment.pt-plugin from a trusted copy of SHA256SUMS.",
        validateInput: value => /^[0-9a-f]{64}$/.test(value) ? undefined : "Enter 64 lowercase hexadecimal characters.",
      }) : undefined;
      if (source.unsigned && !checksum) return;
      const choice = await vscode.window.showWarningMessage(source.unsigned ?
        "Install the unsigned comment plugin preview?" : "Install the signed comment plugin?", {
        modal: true, detail: `${project}\n\n` + (source.unsigned ?
          "A checksum verifies the file, not the publisher. Loading it requires enabling unsigned local plugins in your user config (which applies to all projects on this host). Approve only the comment plugin with zero host capabilities." :
          "Polytoken will verify the signature using your existing publisher trust settings.") +
          "\n\nYour existing trust settings and approvals will stay unchanged.",
      }, "Install", "Replace Existing");
      if (!choice) return;
      try {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
          title: "Verifying and installing the Polytoken comment plugin…" },
        async () => install(version, project, file?.fsPath, choice === "Replace Existing", checksum, await native.cliPath() ?? "polytoken"));
      } catch (error) {
        const help = "Setup instructions";
        if (await vscode.window.showErrorMessage(`Comment plugin: ${error}`, help) === help) {
          await vscode.env.openExternal(vscode.Uri.parse("https://github.com/orual/polytoken-integrations/tree/main/plugins/comment"));
        }
        return;
      }
      void vscode.window.showInformationMessage("Comment plugin installed. Start a session or run /daemon-reload, approve the plugin, and add plugin__comment__reply to your facet.");
    }),
    vscode.commands.registerCommand("polytoken.sendSelection", () => selectionAction("send")),
    vscode.commands.registerCommand("polytoken.addContext", () => selectionAction("attach")),
    vscode.commands.registerCommand("polytoken.removeAttachment", (item?: { sessionId: string; attachmentId: number }) => {
      if (!item || !Number.isSafeInteger(item.attachmentId)) return;
      return panels.get(item.sessionId)?.conversation.removeFile(item.attachmentId);
    }),
    vscode.commands.registerCommand("polytoken.commentSelection", () => plans.annotate()),
    vscode.commands.registerCommand("polytoken.submitReview", (uri?: vscode.Uri) => plans.submit(uri)),
    vscode.commands.registerCommand("polytoken.annotate", () => plans.annotate()),
    vscode.commands.registerCommand("polytoken.addNote", (reply: vscode.CommentReply) => plans.add(reply)),
    vscode.commands.registerCommand("polytoken.removeNote", (thread: vscode.CommentThread) => plans.remove(thread)),
    focus,
    vscode.commands.registerCommand("polytoken.focusWorkspace", () => focus.suggest()),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    tree,
    vscode.commands.registerCommand("polytoken.refresh", refresh),
    vscode.commands.registerCommand("polytoken.toggleSessionScope", () => sessions.toggleScope()),
    vscode.commands.registerCommand("polytoken.newSession", async () => {
      const folder = await chooseProject();
      if (!folder) return;
      if (!await native.cliPath()) return vscode.commands.executeCommand("polytoken.setup");
      const path = folder.uri.fsPath;
      try {
        await display(path, await native.createSession(path));
      } catch (error) {
        const setup = "Open Setup";
        if (await vscode.window.showErrorMessage(`Polytoken: ${error}`, setup) === setup) {
          await vscode.commands.executeCommand("polytoken.setup");
        }
      }
    }),
    vscode.commands.registerCommand("polytoken.openSession", async (arg?: SessionRef) => { await open(arg); }),
    vscode.commands.registerCommand("polytoken.searchSessions", async () => {
      const result = await sessions.search();
      if (!result) return;
      const conversation = await open(result.hit.session);
      if (result.hit.source !== "title") conversation?.revealMessage(result.hit, result.query);
    }),
    vscode.commands.registerCommand("polytoken.starSession", (arg?: SessionRef) => sessions.edit("star", arg)),
    vscode.commands.registerCommand("polytoken.unstarSession", (arg?: SessionRef) => sessions.edit("unstar", arg)),
    vscode.commands.registerCommand("polytoken.renameSession", (arg?: SessionRef) => sessions.edit("rename", arg)),
    vscode.commands.registerCommand("polytoken.exportSession", (arg?: SessionRef) => sessions.exportHtml(arg)),
    vscode.commands.registerCommand("polytoken.stopSession", async (arg?: SessionRef) => {
      try {
        await sessions.stop(arg, id => panels.get(id)?.panel.dispose());
      } finally {
        refresh();
      }
    }),
    vscode.commands.registerCommand("polytoken.openTui", async (arg?: SessionRef) => {
      const ref = await sessions.pick(arg);
      if (ref) await openTui(ref);
    }),
    vscode.window.registerWebviewPanelSerializer(viewType, {
      async deserializeWebviewPanel(panel, state) {
        try {
          if (!state || typeof state !== "object" ||
              !("projectPath" in state) || typeof state.projectPath !== "string" ||
              !("sessionId" in state) || typeof state.sessionId !== "string") {
            throw new Error("Select the session in the Polytoken sidebar.");
          }
          const key = "recoveryKey" in state && typeof state.recoveryKey === "string" ? state.recoveryKey : undefined;
          await open({ projectPath: state.projectPath, sessionId: state.sessionId as SessionId }, panel, key);
        } catch (error) {
          panel.dispose();
          void vscode.window.showErrorMessage(`Polytoken: ${error}`);
        }
      },
    }),
    { dispose: () => {
      shuttingDown = true;
      for (const { panel } of panels.values()) panel.dispose();
    } },
  );
  context.subscriptions.push(participant(refresh));
}
