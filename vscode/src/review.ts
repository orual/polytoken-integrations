import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { commentPreamble, type TranscriptEntry, type TranscriptQuote } from "./protocol";
import { diffLabel } from "./diff";
import { basename } from "node:path";
import { quotedExcerpt, quotedText, type Excerpt } from "./selection";
import type { Anchor, CommentAnchors, Discussion } from "./commentAnchors";
import type { SessionRef } from "./sessions";

interface FileNote {
  thread: vscode.CommentThread;
  excerpt: Excerpt;
  comment: string;
  session?: SessionRef;
}

interface TranscriptNote {
  session: SessionRef;
  source: TranscriptQuote;
  comment: string;
}

export type Note = FileNote | TranscriptNote;

function noteKey(note: Note) {
  return "thread" in note ? note.thread : note;
}

export class ReviewQueue implements vscode.Disposable {
  private readonly notes = new Map<vscode.CommentThread | TranscriptNote, Note>();
  private readonly submitted = new Map<string, Discussion>();
  private readonly replay = new Map<string, number>();
  private readonly removed = new Set<string>();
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
    private readonly anchors?: CommentAnchors,
    private readonly revealSource?: (session: SessionRef, source: TranscriptQuote) => Promise<void>,
  ) {
    this.subscriptions = [
      vscode.commands.registerCommand("polytoken.submitFileReview", (node?: { session?: SessionRef }) => this.submit(node?.session)),
      vscode.commands.registerCommand("polytoken.removeFileNote", (value?: Note | vscode.CommentThread) => {
        if (value) return this.remove("thread" in value ? value.thread : value);
      }),
      vscode.commands.registerCommand("polytoken.revealFileNote", (note: Note) => this.reveal(note)),
    ];
    if (anchors) {
      const place = (document: vscode.TextDocument) => {
        for (const note of this.submitted.values()) anchors.place(note, document);
      };
      this.subscriptions.push(vscode.workspace.onDidOpenTextDocument(place),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
          if (contentChanges.length) place(document);
        }));
    }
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

  addTranscript(session: SessionRef, source: TranscriptQuote, comment: string) {
    if (this.disposed || (!source.diff && !source.quote.trim()) || !comment.trim()) return;
    const note = { session, source, comment: comment.trim() };
    this.notes.set(note, note);
    this.revision++;
    this.changes.fire();
  }

  async remove(key: vscode.CommentThread | TranscriptNote) {
    const sent = [...this.submitted.values()].find(item => item.thread === key);
    if (sent) {
      if (this.anchors && sent.state !== "temporary") await this.anchors.remove(sent);
      this.removed.add(sent.id);
      this.submitted.delete(sent.id);
      sent.thread?.dispose();
      return;
    }
    if (!this.notes.delete(key)) return;
    if ("dispose" in key) key.dispose();
    this.revision++;
    this.changes.fire();
  }

  async syncReplies(session: SessionRef, messages: TranscriptEntry[]) {
    if (this.anchors) {
      const key = JSON.stringify([session.projectPath, session.sessionId]);
      const revision = (this.replay.get(key) ?? 0) + 1;
      this.replay.set(key, revision);
      const restored = await this.anchors.restore(session, messages);
      if (this.disposed || this.replay.get(key) !== revision) return;
      const present = new Set(restored.map(note => note.id));
      for (const [id, note] of this.submitted) {
        if (note.state === "replayed" && note.target.sessionId === session.sessionId &&
            note.target.projectPath === session.projectPath && !present.has(id)) {
          note.thread?.dispose();
          this.submitted.delete(id);
        }
      }
      for (const note of restored) {
        if (this.removed.has(note.id)) continue;
        const existing = this.submitted.get(note.id);
        if (existing) existing.state = "replayed";
        else {
          this.submitted.set(note.id, note);
          for (const doc of vscode.workspace.textDocuments) this.anchors.place(note, doc);
        }
      }
    }
    for (const note of this.submitted.values()) {
      const { id, target } = note;
      if (target.sessionId !== session.sessionId || target.projectPath !== session.projectPath) continue;
      const comments = [note.comments[0]];
      for (const entry of messages) {
        if (entry.kind !== "assistant" || entry.replyTo?.id !== id) continue;
        comments.push({ body: new vscode.MarkdownString(entry.text),
          author: { name: entry.model || "Polytoken" }, mode: vscode.CommentMode.Preview });
      }
      note.comments = comments;
      if (note.thread) note.thread.comments = comments;
    }
  }

  getChildren(session?: SessionRef): Note[] {
    return [...this.notes.values()].filter(note => !session || !note.session ||
      (note.session.sessionId === session.sessionId && note.session.projectPath === session.projectPath));
  }

  getTreeItem(note: Note): vscode.TreeItem {
    const item = new vscode.TreeItem("source" in note ? (note.source.diff ? diffLabel(note.source.diff) : "Agent response") :
      `${basename(note.excerpt.path)}:${note.excerpt.startLine}`);
    item.description = note.comment;
    item.tooltip = "source" in note ? `${note.source.quote}\n\n${note.comment}` : note.excerpt.path;
    item.contextValue = "polytoken.fileNote";
    item.command = { command: "polytoken.revealFileNote", title: "Go to note", arguments: [note] };
    return item;
  }

  private async reveal(note: Note): Promise<void> {
    if (this.notes.get(noteKey(note)) !== note) return;
    if ("source" in note) return this.revealSource?.(note.session, note.source);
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
    // A transcript quote belongs to its original conversation, even when the
    // command palette is invoked before a panel has taken focus.
    const scope = destination ?? this.active ?? [...this.notes.values()].find(note => "source" in note)?.session;
    const notes = this.getChildren(scope);
    if (!notes.length) return;
    this.submitting = true;
    this.changes.fire();
    const revision = this.revision;
    try {
      const roots = new Set(notes.map(note => "excerpt" in note ? note.excerpt.projectPath : note.session.projectPath));
      const target = destination ?? (notes.some(note => "source" in note) ? scope :
        await this.choose(roots.size === 1 ? [...roots][0] : undefined));
      if (!target || this.disposed) return;
      const linked = this.supportsReplies && await this.supportsReplies(target).catch(() => false);
      const anchors = new Map<Note, Anchor>();
      let payload = linked ? commentPreamble : "";
      for (const [i, note] of notes.entries()) {
        if (i) payload += "\n\n";
        const project = roots.size > 1 && "excerpt" in note ? `Project: ${note.excerpt.projectPath ?? "(outside workspace)"}\n` : "";
        const quote = "source" in note ? quotedText(
          note.source.diff ? `Diff preview: ${diffLabel(note.source.diff)}` : "From your earlier response:",
          note.source.quote,
        ) : quotedExcerpt(note.excerpt);
        if (!linked) {
          payload += `${project}${quote.text}\n\n${note.comment}`;
          continue;
        }
        const id = `c_${randomBytes(8).toString("hex")}`;
        payload += `Comment ${id}: `;
        const commentStart = payload.length;
        payload += note.comment.trim();
        const commentEnd = payload.length;
        payload += `\n\n${project}`;
        const quoteStart = payload.length + quote.offset;
        payload += quote.text;
        if ("excerpt" in note) anchors.set(note, { id, path: note.excerpt.path, commentStart, commentEnd,
          quoteStart, quoteEnd: quoteStart + note.excerpt.text.length });
      }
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
      const saved: Anchor[] = [];
      for (const note of notes) {
        if (this.notes.get(noteKey(note)) !== note) continue;
        if ("source" in note) {
          this.notes.delete(note);
          continue;
        }
        const anchor = anchors.get(note);
        if (!anchor) void this.remove(note.thread);
        else {
          this.notes.delete(note.thread);
          const persist = !!this.anchors && ["file", "vscode-remote"].includes(note.thread.uri.scheme);
          if (persist) saved.push(anchor);
          this.submitted.set(anchor.id, { id: anchor.id, target, path: anchor.path, quote: note.excerpt.text,
            thread: note.thread, comments: [...note.thread.comments], state: persist ? "submitted" : "temporary" });
          note.thread.contextValue = "polytoken.sentComment";
          note.thread.label = `Polytoken · ${target.sessionId}`;
        }
      }
      if (this.anchors && saved.length) {
        try {
          await this.anchors.save(target, payload, saved);
        } catch (error) {
          for (const anchor of saved) {
            const note = this.submitted.get(anchor.id);
            if (note) note.state = "temporary";
          }
          void vscode.window.showWarningMessage(`Comments sent, but editor locations could not be saved: ${error}`);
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
    for (const note of this.notes.values()) if ("thread" in note) note.thread.dispose();
    for (const note of this.submitted.values()) note.thread?.dispose();
    this.submitted.clear();
    this.notes.clear();
    this.subscriptions.forEach(subscription => subscription.dispose());
    this.changes.dispose();
  }
}
