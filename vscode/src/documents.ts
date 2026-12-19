import * as vscode from "vscode";
import { selectionContext } from "./commentAnchors";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolLocation } from "./protocol";
import { excerpt } from "./selection";
import type { ReviewQueue } from "./review";
import type { SessionRef } from "./sessions";

interface Review {
  sessionId: string;
  original: string;
  document: vscode.TextDocument;
  submit: (text: string, feedback: string) => Promise<string>;
  submitting: boolean;
}

export class Plans implements vscode.Disposable {
  private readonly documents = new Map<string, Review>();
  private readonly comments = vscode.comments.createCommentController("polytoken.review", "Polytoken reviews");
  private readonly notes = new Map<vscode.CommentThread, string>();
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeNotes = this.changes.event;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(private readonly queue: Pick<ReviewQueue, "add">) {
    const configureComments = () => {
      const config = vscode.workspace.getConfiguration("polytoken");
      this.comments.commentingRangeProvider = {
        provideCommentingRanges: doc => {
          const plan = this.documents.has(doc.uri.toString());
          const enabled = plan ? config.get<boolean>("multilinePlanComments") :
            config.get<boolean>("fileComments") && ["file", "untitled", "vscode-remote"].includes(doc.uri.scheme);
          return enabled ? [new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length)] : [];
        },
      };
    };
    configureComments();
    const update = () => {
      const editor = vscode.window.activeTextEditor;
      void vscode.commands.executeCommand("setContext", "polytoken.reviewingPlan",
        !!editor && this.documents.has(editor.document.uri.toString()));
    };
    this.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration("polytoken")) configureComments();
      }),
      vscode.window.onDidChangeActiveTextEditor(update),
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (this.documents.has(document.uri.toString())) this.changes.fire();
      }),
      vscode.languages.registerCodeLensProvider({ language: "markdown" }, {
        onDidChangeCodeLenses: this.changes.event,
        provideCodeLenses: doc => {
          const review = this.documents.get(doc.uri.toString());
          if (!review) return [];
          const count = this.threads(review).length;
          const label = count ? `Submit review (${count} ${count === 1 ? "note" : "notes"})` : "Submit review";
          const top = new vscode.Range(0, 0, 0, 0);
          return [
            new vscode.CodeLens(top, { title: "Add note", command: "polytoken.annotate" }),
            new vscode.CodeLens(top, {
              title: review.submitting ? "Submitting…" : label, command: "polytoken.submitReview", arguments: [doc.uri],
            }),
          ];
        },
      }),
      this.changes.event(update),
    );
  }

  createThread(uri: vscode.Uri, range: vscode.Range) {
    return this.comments.createCommentThread(uri, range, []);
  }

  async annotate(source?: { document: vscode.TextDocument; range: vscode.Range; target: SessionRef }) {
    const document = source?.document ?? vscode.window.activeTextEditor?.document;
    const selection = source?.range ?? vscode.window.activeTextEditor?.selection;
    if (!document || !selection) return;
    const capture = excerpt(document, selection, vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath);
    const context = selectionContext(document, capture);
    const text = await vscode.window.showInputBox({
      placeHolder: `Review note for line ${selection.start.line + 1} · Enter to add`,
    });
    if (!text?.trim() || document.isClosed) return;
    const thread = this.createThread(document.uri, selection);
    if (this.documents.has(document.uri.toString())) this.add({ thread, text });
    else this.queue.add(thread, capture, text, context, source?.target);
  }

  add({ thread, text }: vscode.CommentReply) {
    const document = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === thread.uri.toString());
    if (!document || !thread.range || !text.trim()) return;
    if (!this.documents.has(thread.uri.toString())) {
      const project = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
      const part = excerpt(document, thread.range, project);
      return this.queue.add(thread, part, text, selectionContext(document, part));
    }
    const range = thread.range.isEmpty ? document.lineAt(thread.range.start).range : thread.range;
    const quote = document.getText(range).split(/\r?\n/).map(line => `> ${line}`).join("\n");
    const location = `${range.start.line + 1}:${range.start.character + 1}`;
    thread.contextValue = "polytoken.planNote";
    thread.canReply = false;
    thread.comments = [{ body: text, author: { name: "You" }, mode: vscode.CommentMode.Preview }];
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
    this.notes.set(thread, `Plan ${location}\n${quote}\n${text.trim()}`);
    this.changes.fire();
  }

  remove(thread: vscode.CommentThread) {
    if (this.notes.delete(thread)) {
      thread.dispose();
      this.changes.fire();
    }
  }

  private threads(review: Review) {
    return [...this.notes.keys()].filter(thread => thread.uri.toString() === review.document.uri.toString());
  }

  private find(sessionId: string, text: string) {
    return [...this.documents.values()].find(r => r.sessionId === sessionId && r.original === text);
  }

  edited(sessionId: string, text: string) {
    const review = this.find(sessionId, text);
    return !!review && review.document.getText() !== review.original;
  }

  feedback(sessionId: string, text: string): string {
    const review = this.find(sessionId, text);
    if (!review) return "";
    const parts = this.threads(review).map(thread => this.notes.get(thread));
    const draft = review.document.getText();
    if (draft !== review.original) parts.unshift(`My revised plan:\n\n${draft}`);
    return parts.join("\n\n");
  }

  async prepare(sessionId: string, original: string, feedback: string) {
    const review = this.find(sessionId, original);
    if (!review) return;
    const { document } = review;
    const included = this.feedback(sessionId, original);
    if (included && !feedback.endsWith(included)) throw new Error("Plan changed. Review it again before submitting.");
    if (document.isDirty && !document.isUntitled && !await document.save()) throw new Error("Could not save the plan.");
    if (this.feedback(sessionId, original) !== included) throw new Error("Plan changed during save. Check your edits and submit again.");
  }

  submitted(sessionId: string, original: string) {
    const review = this.find(sessionId, original);
    if (!review) return;
    for (const thread of this.threads(review)) this.remove(thread);
  }

  async submit(uri = vscode.window.activeTextEditor?.document.uri) {
    const review = uri && this.documents.get(uri.toString());
    if (!review || review.submitting) return;
    review.submitting = true;
    this.changes.fire();
    try {
      const { sessionId, original } = review;
      const notes = this.feedback(sessionId, original);
      let feedback = notes;
      if (notes) {
        const choice = await vscode.window.showInformationMessage("Send this review to Polytoken?",
          { modal: true, detail: notes }, "Submit Review");
        if (choice !== "Submit Review") return;
      } else {
        const comment = await vscode.window.showInputBox({
          title: "Submit plan review",
          prompt: "What should the agent change? Press Enter to send.",
          validateInput: value => !value.trim() ? "Enter a comment first." : undefined,
        });
        if (!comment) return;
        feedback = comment.trim();
      }
      if (notes !== this.feedback(sessionId, original)) throw new Error("Plan changed. Review it again before submitting.");
      await this.prepare(sessionId, original, feedback);
      const result = await review.submit(original, feedback);
      this.submitted(sessionId, original);
      void vscode.window.showInformationMessage(result);
    } finally {
      review.submitting = false;
      this.changes.fire();
    }
  }

  async show(sessionId: string, text: string, path: string | undefined, directory: string | undefined,
    submit: Review["submit"]) {
    let document: vscode.TextDocument;
    const existing = this.find(sessionId, text);
    if (existing && !existing.document.isClosed) {
      document = existing.document;
    } else if (path && directory && isAbsolute(path) && isAbsolute(directory) &&
               /^plan(?:-\d+)?\.md$/.test(basename(path)) && dirname(path) === directory &&
               await realpath(path).catch(() => undefined) === resolve(await realpath(directory).catch(() => directory), basename(path))) {
      document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    } else {
      document = await vscode.workspace.openTextDocument({ language: "markdown", content: text });
    }
    const key = document.uri.toString();
    const previous = this.documents.get(key);
    if (previous?.submitting) throw new Error("A review is already being submitted.");
    if (previous && previous.original !== text) {
      if (document.isDirty || this.threads(previous).length) {
        throw new Error("This plan has a newer revision. Finish or remove the earlier review notes first.");
      }
    }
    this.documents.set(key, { sessionId, original: text, document, submit, submitting: false });
    const visible = vscode.window.visibleTextEditors.find(editor => editor.document === document);
    await vscode.window.showTextDocument(document, { viewColumn: visible?.viewColumn ?? vscode.ViewColumn.Beside, preview: false });
    this.changes.fire();
  }

  dispose() {
    this.subscriptions.forEach(subscription => subscription.dispose());
    this.comments.dispose();
    this.changes.dispose();
    this.notes.clear();
    this.documents.clear();
  }
}

// Resolve on the extension host, including symlinks, before deciding which
// directory the user has already opened. Never treat a file path as a URI.
export async function openLocation(project: string, location: ToolLocation) {
  const file = await realpath(resolve(project, location.path));
  if (!(await stat(file)).isFile()) throw new Error("This path is not a file.");
  let uri: vscode.Uri | undefined;
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const root = await realpath(folder.uri.fsPath).catch(() => undefined);
    if (!root) continue;
    const path = relative(root, file);
    if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) continue;
    uri = vscode.Uri.joinPath(folder.uri, path);
    break;
  }
  if (!uri) {
    const choice = await vscode.window.showWarningMessage("Open a file outside this workspace?",
      { modal: true, detail: file }, "Open File");
    if (choice !== "Open File") return;
    uri = vscode.Uri.file(file);
  }
  const line = location.line;
  const selection = line && Number.isSafeInteger(line) && line > 0
    ? new vscode.Range(line - 1, 0, line - 1, 0) : undefined;
  await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, selection });
}
