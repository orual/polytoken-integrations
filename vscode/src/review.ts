import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { commentPreamble, type TranscriptEntry } from "./protocol";
import { basename } from "node:path";
import { formatExcerpt, type Excerpt } from "./selection";
import type { SessionRef } from "./sessions";

export interface Note {
  thread: vscode.CommentThread;
  excerpt: Excerpt;
  comment: string;
  session?: SessionRef;
}

export class ReviewQueue implements vscode.Disposable {
  private readonly notes = new Map<vscode.CommentThread, Note>();
  private readonly submitted = new Map<vscode.CommentThread, { id: string; target: SessionRef }>();
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;
  private readonly subscriptions: vscode.Disposable[];
  private submitting = false;
  private disposed = false;
  private revision = 0;

  constructor(
    private readonly choose: (projectPath?: string) => Promise<SessionRef | undefined>,
    private readonly deliver: (target: SessionRef, content: string) => Promise<boolean>,
    private readonly supportsReplies?: (target: SessionRef) => Promise<boolean>,
  ) {
    this.subscriptions = [
      vscode.commands.registerCommand("polytoken.submitFileReview", (node?: { session?: SessionRef }) => this.submit(node?.session)),
      vscode.commands.registerCommand("polytoken.removeFileNote", (value?: Note | vscode.CommentThread) => {
        if (value) this.remove("thread" in value ? value.thread : value);
      }),
      vscode.commands.registerCommand("polytoken.revealFileNote", (note: Note) => this.reveal(note)),
    ];
  }

  private active?: SessionRef;

  focus(session: SessionRef) {
    this.active = session;
    for (const note of this.notes.values()) {
      if (!note.session) note.session = session;
    }
    this.changes.fire();
  }

  add(thread: vscode.CommentThread, excerpt: Excerpt, comment: string): void {
    if (this.disposed || !comment.trim()) return;
    thread.contextValue = "polytoken.fileNote";
    thread.canReply = false;
    thread.comments = [{ body: comment, author: { name: "You" }, mode: vscode.CommentMode.Preview }];
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
    this.notes.set(thread, { thread, excerpt: { ...excerpt }, comment, session: this.active });
    this.revision++;
    this.changes.fire();
  }

  remove(thread: vscode.CommentThread): void {
    if (this.submitted.delete(thread)) {
      thread.dispose();
      return;
    }
    if (!this.notes.delete(thread)) return;
    thread.dispose();
    this.revision++;
    this.changes.fire();
  }

  syncReplies(session: SessionRef, messages: TranscriptEntry[]) {
    for (const [thread, { id, target }] of this.submitted) {
      if (target.sessionId !== session.sessionId || target.projectPath !== session.projectPath) continue;
      const comments = [thread.comments[0]];
      for (const entry of messages) {
        if (entry.kind !== "assistant" || entry.replyTo?.id !== id) continue;
        comments.push({ body: new vscode.MarkdownString(entry.text),
          author: { name: entry.model || "Polytoken" }, mode: vscode.CommentMode.Preview });
      }
      thread.comments = comments;
    }
  }

  getChildren(session?: SessionRef): Note[] {
    return [...this.notes.values()].filter(note => !session || !note.session ||
      (note.session.sessionId === session.sessionId && note.session.projectPath === session.projectPath));
  }

  getTreeItem(note: Note): vscode.TreeItem {
    const item = new vscode.TreeItem(`${basename(note.excerpt.path)}:${note.excerpt.startLine}`);
    item.description = note.comment;
    item.tooltip = note.excerpt.path;
    item.contextValue = "polytoken.fileNote";
    item.command = { command: "polytoken.revealFileNote", title: "Go to note", arguments: [note] };
    return item;
  }

  private async reveal(note: Note): Promise<void> {
    if (this.notes.get(note.thread) !== note) return;
    await vscode.window.showTextDocument(note.thread.uri, {
      selection: note.thread.range,
      preview: false,
    });
  }

  get status() {
    return { count: this.notes.size, submitting: this.submitting };
  }

  statusFor(session: SessionRef) {
    return { count: this.getChildren(session).length, submitting: this.submitting };
  }

  async submit(destination?: SessionRef): Promise<void> {
    if (this.submitting || this.disposed || !this.notes.size) return;
    const notes = this.getChildren(destination ?? this.active);
    if (!notes.length) return;
    this.submitting = true;
    this.changes.fire();
    const revision = this.revision;
    try {
      const roots = new Set(notes.map(note => note.excerpt.projectPath));
      const target = destination ?? await this.choose(roots.size === 1 ? notes[0].excerpt.projectPath : undefined);
      if (!target || this.disposed) return;
      const linked = this.supportsReplies && await this.supportsReplies(target).catch(() => false);
      const ids = new Map<Note, string>();
      const content = notes.map(note => {
        const project = roots.size > 1 ? `Project: ${note.excerpt.projectPath ?? "(outside workspace)"}\n` : "";
        if (!linked) return project + formatExcerpt(note.excerpt, note.comment);
        const id = `c_${randomBytes(8).toString("hex")}`;
        ids.set(note, id);
        return `Comment ${id}: ${note.comment.trim()}\n\n${project}${formatExcerpt(note.excerpt)}`;
      }).join("\n\n");
      const payload = linked ? commentPreamble + content : content;
      const action = destination ? "Send Notes" : "Submit Review";
      const choice = await vscode.window.showInformationMessage(destination ? "Send these notes to this conversation?" : "Send this review to Polytoken?", {
        modal: true,
        detail: `Project: ${target.projectPath}\nSession: ${target.sessionId}\n\n${payload}`,
      }, action);
      if (choice !== action || this.disposed) return;
      if (revision !== this.revision) {
        void vscode.window.showWarningMessage("Review notes changed. Review them again before submitting.");
        return;
      }
      await this.deliver(target, payload);
      for (const note of notes) {
        if (this.notes.get(note.thread) !== note) continue;
        const id = ids.get(note);
        if (!id) this.remove(note.thread);
        else {
          this.notes.delete(note.thread);
          this.submitted.set(note.thread, { id, target });
          note.thread.contextValue = "polytoken.sentComment";
          note.thread.label = `Polytoken · ${target.sessionId}`;
        }
      }
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not submit review: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.submitting = false;
      if (!this.disposed) this.changes.fire();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const thread of this.notes.keys()) thread.dispose();
    for (const thread of this.submitted.keys()) thread.dispose();
    this.submitted.clear();
    this.notes.clear();
    this.subscriptions.forEach(subscription => subscription.dispose());
    this.changes.dispose();
  }
}
