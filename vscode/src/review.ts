import * as vscode from "vscode";
import { randomBytes, randomUUID } from "node:crypto";
import { commentPreamble, commentReply, reviewPreamble, type DiscussionAction, type ReviewComment,
  type TranscriptEntry, type TranscriptQuote } from "./protocol";
import { diffLabel } from "./diff";
import { basename } from "node:path";
import { quotedExcerpt, quotedText, type Excerpt } from "./selection";
import { displayDiscussion, locate, showOriginal, transcriptLocation, type Anchor, type CommentAnchors, type Discussion } from "./commentAnchors";
import type { SessionRef } from "./sessions";

interface FileNote {
  thread?: vscode.CommentThread;
  uri: vscode.Uri;
  excerpt: Excerpt;
  context?: string;
  changed?: boolean;
  comment: string;
  session?: SessionRef;
}

interface TranscriptNote {
  key: string;
  session: SessionRef;
  source: TranscriptQuote;
  comment: string;
}

export type Note = FileNote | TranscriptNote;

type SavedNote = TranscriptNote | (Omit<FileNote, "thread" | "uri" | "changed"> & { uri: string });

export class ReviewQueue implements vscode.Disposable {
  private readonly notes = new Set<Note>();
  private persist?: (notes: SavedNote[]) => PromiseLike<void>;
  private saving = Promise.resolve();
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
        if (value) return this.remove(value);
      }),
      vscode.commands.registerCommand("polytoken.revealFileNote", (note: Note) => this.reveal(note)),
      vscode.commands.registerCommand("polytoken.replyToComment", ({ thread, text }: vscode.CommentReply) =>
        this.sendReply(this.discussion(thread), text)),
      vscode.commands.registerCommand("polytoken.resolveComment", (thread: vscode.CommentThread) => this.resolve(this.discussion(thread), true)),
      vscode.commands.registerCommand("polytoken.reopenComment", (thread: vscode.CommentThread) => this.resolve(this.discussion(thread), false)),
    ];
    if (anchors) {
      const place = (document: vscode.TextDocument) => {
        for (const note of this.submitted.values()) anchors.place(note, document);
        for (const note of this.notes) {
          if ("excerpt" in note) this.placePending(note, document);
        }
      };
      this.subscriptions.push(vscode.workspace.onDidOpenTextDocument(place),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
          if (contentChanges.length) place(document);
        }));
    }
  }

  private active?: SessionRef;

  async restore(secrets: vscode.SecretStorage, key: string) {
    try {
      const data = await secrets.get(key);
      const saved: SavedNote[] = data ? JSON.parse(data) : [];
      for (const item of saved) {
        if ("source" in item) {
          const passage = item.source.passage;
          if (passage && "text" in passage && typeof passage.text === "string") {
            passage.length = passage.text.length;
            delete passage.text;
          }
          this.notes.add({ ...item, key: item.key ?? randomUUID() });
        } else {
          const note = { ...item, uri: vscode.Uri.parse(item.uri) };
          this.notes.add(note);
          for (const doc of vscode.workspace.textDocuments) this.placePending(note, doc);
        }
      }
      this.persist = notes => notes.length ? secrets.store(key, JSON.stringify(notes)) : secrets.delete(key);
      this.changes.fire();
    } catch {
      // Do not overwrite a review we could not read.
      void vscode.window.showWarningMessage("Could not load pending review notes. New notes will be lost on reload.");
    }
  }

  flush() { return this.saving; }

  private changed() {
    this.revision++;
    if (this.persist) {
      const persist = this.persist;
      const saved: SavedNote[] = Array.from(this.notes, note => "source" in note ? note : {
        session: note.session, excerpt: note.excerpt, context: note.context, comment: note.comment, uri: note.uri.toString(),
      });
      this.saving = this.saving.then(() => persist(saved)).catch(() => {
        void vscode.window.showWarningMessage("Could not save pending review notes. They may be lost on reload.");
      });
    }
    this.changes.fire();
  }

  focus(session: SessionRef) {
    this.active = session;
    let assigned = false;
    for (const note of this.notes) {
      if (!note.session) {
        note.session = session;
        assigned = true;
      }
    }
    if (assigned) this.changed();
    else this.changes.fire();
  }

  private placePending(note: FileNote, doc: vscode.TextDocument) {
    if (!this.anchors || note.uri.toString() !== doc.uri.toString() ||
        !["file", "vscode-remote"].includes(doc.uri.scheme)) return;
    const location = locate(doc, note.excerpt.text, note.context);
    if (!location) {
      if (!note.thread) return;
      note.thread.dispose();
      note.thread = undefined;
      note.changed = undefined;
    } else {
      const previous = note.thread?.range?.start.line;
      if (!note.thread) {
        note.thread = this.anchors.create(doc.uri, location.range);
        this.describe(note.thread, note.comment);
      } else note.thread.range = location.range;
      if (note.changed === location.changed && previous === location.range.start.line) return;
      note.changed = location.changed;
      note.thread.label = note.changed ? "Code changed · Pending review" : undefined;
      note.thread.comments = showOriginal([note.thread.comments[0]], note.excerpt.text, note.changed);
    }
    this.changes.fire();
  }

  private describe(thread: vscode.CommentThread, comment: string) {
    thread.contextValue = "polytoken.fileNote";
    thread.canReply = false;
    thread.comments = [{ body: comment, author: { name: "You" }, mode: vscode.CommentMode.Preview }];
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
  }

  add(thread: vscode.CommentThread, excerpt: Excerpt, comment: string, context?: string, target?: SessionRef): void {
    if (this.disposed || !comment.trim()) return;
    this.describe(thread, comment);
    const prior = this.forThread(thread);
    if (prior) this.notes.delete(prior);
    this.notes.add({ thread, uri: thread.uri, excerpt: { ...excerpt }, context, comment, session: target ?? prior?.session ?? this.active });
    this.changed();
  }

  private forThread(thread: vscode.CommentThread) {
    for (const note of this.notes) if ("excerpt" in note && note.thread === thread) return note;
  }

  addTranscript(session: SessionRef, source: TranscriptQuote, comment: string) {
    if (this.disposed || (!source.diff && !source.quote.trim()) || !comment.trim()) return;
    const note = { session, source, key: randomUUID(), comment: comment.trim() };
    this.notes.add(note);
    this.changed();
  }

  updateComment(session: SessionRef, key: string, comment: string | null) {
    if (this.submitting || this.disposed) return;
    for (const note of this.getChildren(session)) {
      if (!("source" in note) || note.key !== key) continue;
      if (comment === null) return this.remove(note);
      if (typeof comment !== "string" || !comment.trim()) return;
      note.comment = comment.trim();
      this.changed();
      return;
    }
  }

  private discussion(thread: vscode.CommentThread) {
    for (const note of this.submitted.values()) if (note.thread === thread) return note;
  }

  async discuss(session: SessionRef, action: DiscussionAction) {
    const note = this.submitted.get(action.key);
    if (!note?.source || note.target.sessionId !== session.sessionId || note.target.projectPath !== session.projectPath) return;
    if (action.type === "replyDiscussion" && typeof action.text === "string") return this.sendReply(note, action.text);
    if (action.type === "resolveDiscussion" && typeof action.resolved === "boolean") return this.resolve(note, action.resolved);
  }

  private async sendReply(note: Discussion | undefined, text: string) {
    if (!note || note.resolved || note.sending || !text.trim()) return;
    note.sending = true;
    note.error = undefined;
    if (note.source) this.changes.fire();
    else displayDiscussion(note);
    try {
      // The daemon's transcript is authoritative, including queued replies
      // that may be withdrawn before they reach the agent.
      const queued = await this.deliver(note.target, commentReply(note.id, text.trim(), note.linked));
      if (queued && !note.source) void vscode.window.showInformationMessage("Reply queued in Polytoken.");
    } catch (error) {
      if (note.source) {
        note.error = `Could not send reply: ${error}`;
        return;
      }
      const action = await vscode.window.showErrorMessage(`Could not send reply: ${error}`, "Copy reply");
      if (action === "Copy reply") await vscode.env.clipboard.writeText(text);
    } finally {
      note.sending = false;
      if (note.source) this.changes.fire();
      else if (this.submitted.get(note.id) === note) displayDiscussion(note);
    }
  }

  private async resolve(note: Discussion | undefined, resolved: boolean) {
    if (!note || note.sending || !!note.resolved === resolved) return;
    if (note.state !== "temporary") await this.anchors?.setResolved(note.id, resolved);
    if (this.submitted.get(note.id) !== note) return;
    note.resolved = resolved;
    if (note.source) return this.changes.fire();
    displayDiscussion(note);
    if (note.thread) note.thread.collapsibleState = resolved ?
      vscode.CommentThreadCollapsibleState.Collapsed : vscode.CommentThreadCollapsibleState.Expanded;
  }

  async remove(key: vscode.CommentThread | Note) {
    const sent = "comment" in key ? undefined : this.discussion(key);
    if (sent) {
      if (this.anchors && sent.state !== "temporary") await this.anchors.remove(sent);
      this.removed.add(sent.id);
      this.submitted.delete(sent.id);
      sent.thread?.dispose();
      return;
    }
    const note = "comment" in key ? key : this.forThread(key);
    if (!note || !this.notes.delete(note)) return;
    if ("excerpt" in note) note.thread?.dispose();
    this.changed();
  }

  async syncReplies(session: SessionRef, messages: TranscriptEntry[]) {
    if (this.anchors) {
      const key = JSON.stringify([session.projectPath, session.sessionId]);
      const revision = (this.replay.get(key) ?? 0) + 1;
      this.replay.set(key, revision);
      const restored = await this.anchors.restore(session, messages);
      if (this.disposed || this.replay.get(key) !== revision) return;
      const present = new Set(restored.map(note => note.id));
      let changed = false;
      for (const [id, note] of this.submitted) {
        if (note.state === "replayed" && note.target.sessionId === session.sessionId &&
            note.target.projectPath === session.projectPath && !present.has(id)) {
          note.thread?.dispose();
          this.submitted.delete(id);
          if (note.source) changed = true;
        }
      }
      for (const note of restored) {
        if (this.removed.has(note.id)) continue;
        const existing = this.submitted.get(note.id);
        if (existing) existing.state = "replayed";
        else {
          this.submitted.set(note.id, note);
          if (note.source) changed = true;
          else for (const doc of vscode.workspace.textDocuments) this.anchors.place(note, doc);
        }
      }
      if (changed) this.changes.fire();
    }
    const discussions = new Map<string, Discussion>();
    for (const note of this.submitted.values()) {
      if (note.source || note.target.sessionId !== session.sessionId || note.target.projectPath !== session.projectPath) continue;
      discussions.set(note.id, note);
      note.comments = [note.comments[0]];
    }
    if (!discussions.size) return;
    for (const entry of messages) {
      if ((entry.kind !== "assistant" && entry.kind !== "user") || !entry.replyTo) continue;
      const note = discussions.get(entry.replyTo.id);
      if (!note) continue;
      note.comments.push({ body: entry.kind === "user" ? entry.text : new vscode.MarkdownString(entry.text),
        author: { name: entry.kind === "user" ? "You" : entry.model || "Polytoken" }, mode: vscode.CommentMode.Preview });
    }
    for (const note of discussions.values()) {
      if (note.thread) note.thread.comments = showOriginal(note.comments, note.quote, note.changed);
    }
  }

  getChildren(session?: SessionRef): Note[] {
    return [...this.notes.values()].filter(note => !session || !note.session ||
      (note.session.sessionId === session.sessionId && note.session.projectPath === session.projectPath));
  }

  getTreeItem(note: Note): vscode.TreeItem {
    const item = new vscode.TreeItem("source" in note ? (note.source.diff ? diffLabel(note.source.diff) : "Agent response") :
      `${basename(note.excerpt.path)}:${(note.thread?.range?.start.line ?? note.excerpt.startLine - 1) + 1}${note.changed ? " · Code changed" : ""}`);
    item.description = note.comment;
    item.tooltip = "source" in note ? `${note.source.quote}\n\n${note.comment}` :
      `${note.excerpt.path}:${note.excerpt.startLine}\n\nOriginal selection:\n${note.excerpt.text}\n\n${note.comment}`;
    item.contextValue = "polytoken.fileNote";
    item.command = { command: "polytoken.revealFileNote", title: "Go to note", arguments: [note] };
    return item;
  }

  private async reveal(note: Note): Promise<void> {
    if (!this.notes.has(note)) return;
    if ("source" in note) return this.revealSource?.(note.session, note.source);
    if (!note.thread && ["file", "vscode-remote"].includes(note.uri.scheme)) {
      const doc = await vscode.workspace.openTextDocument(note.uri);
      if (!this.notes.has(note)) return;
      if (!note.thread) this.placePending(note, doc);
    }
    if (!note.thread) {
      void vscode.window.showWarningMessage("Could not locate the original selection. The quoted text is still in your review.");
      return;
    }
    await vscode.window.showTextDocument(note.uri, {
      selection: note.thread.range,
      preview: false,
    });
  }

  get status() {
    return { count: this.notes.size, submitting: this.submitting };
  }

  statusFor(session: SessionRef) {
    const notes = this.getChildren(session);
    const comments: ReviewComment[] = notes.flatMap(note => "source" in note ?
      [{ key: note.key, source: note.source, comment: note.comment }] : []);
    for (const note of this.submitted.values()) {
      if (!note.source || note.target.sessionId !== session.sessionId || note.target.projectPath !== session.projectPath) continue;
      comments.push({ key: note.id, source: note.source, comment: String(note.comments[0].body),
        discussion: { resolved: !!note.resolved, sending: note.sending, error: note.error } });
    }
    return { count: notes.length, submitting: this.submitting, comments };
  }

  async submit(destination?: SessionRef, preview?: (payload: string) => Promise<boolean>): Promise<void> {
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
      let payload = linked ? commentPreamble : notes.some(note => "source" in note) ? reviewPreamble : "";
      for (const [i, note] of notes.entries()) {
        if (i) payload += "\n\n";
        const project = roots.size > 1 && "excerpt" in note ? `Project: ${note.excerpt.projectPath ?? "(outside workspace)"}\n` : "";
        const quote = "source" in note ? quotedText(
          note.source.diff ? `Diff preview: ${diffLabel(note.source.diff)}` : "From your earlier response:",
          note.source.quote,
        ) : quotedExcerpt(note.excerpt);
        if (!linked && !("source" in note)) {
          payload += `${project}${quote.text}\n\n${note.comment}`;
          continue;
        }
        const id = `c_${randomBytes(8).toString("hex")}`;
        payload += `Comment ${id}: `;
        const body = note.comment.trim();
        const quoted = project + quote.text;
        const commentStart = payload.length + (linked ? 0 : quoted.length + 2);
        const quoteStart = payload.length + (linked ? body.length + 2 : 0) + project.length + quote.offset;
        payload += linked ? `${body}\n\n${quoted}` : `${quoted}\n\n${body}`;
        const source = "source" in note ? { path: "", transcript: transcriptLocation(note.source) } :
          { path: note.excerpt.path, context: note.context };
        anchors.set(note, { id, ...source, commentStart, commentEnd: commentStart + body.length,
          quoteStart, quoteEnd: quoteStart + ("source" in note ? note.source.quote : note.excerpt.text).length });
      }
      const action = destination ? "Send Notes" : "Submit Review";
      const question = destination ? "Send these notes to this session?" : "Send this review to Polytoken?";
      const approved = preview ? await preview(payload) : await vscode.window.showInformationMessage(question, {
        modal: true,
        detail: `Project: ${target.projectPath}\nSession: ${target.sessionId}\n\n${payload}`,
      }, action) === action;
      if (!approved || this.disposed) return;
      if (revision !== this.revision) {
        void vscode.window.showWarningMessage("Review notes changed. Review them again before submitting.");
        return;
      }
      await this.deliver(target, payload);
      const saved: Anchor[] = [];
      for (const note of notes) {
        if (!this.notes.delete(note)) continue;
        const anchor = anchors.get(note);
        if ("source" in note) {
          if (!anchor) continue;
          if (this.anchors) saved.push(anchor);
          this.submitted.set(anchor.id, { id: anchor.id, target, path: anchor.path, source: note.source,
            quote: note.source.quote, linked, state: this.anchors ? "submitted" : "temporary",
            comments: [{ body: note.comment, author: { name: "You" }, mode: vscode.CommentMode.Preview }] });
          continue;
        }
        if (!anchor) note.thread?.dispose();
        else {
          const persist = !!this.anchors && ["file", "vscode-remote"].includes(note.uri.scheme);
          if (persist) saved.push(anchor);
          const discussion: Discussion = { id: anchor.id, target, path: anchor.path, quote: note.excerpt.text,
            context: note.context, changed: note.changed,
            thread: note.thread, comments: note.thread ? [note.thread.comments[0]] :
              [{ body: note.comment, author: { name: "You" }, mode: vscode.CommentMode.Preview }],
            state: persist ? "submitted" : "temporary" };
          this.submitted.set(anchor.id, discussion);
          displayDiscussion(discussion);
        }
      }
      this.changed();
      if (this.anchors && saved.length) {
        try {
          await this.anchors.save(target, payload, saved);
        } catch (error) {
          for (const anchor of saved) {
            const note = this.submitted.get(anchor.id);
            if (note) note.state = "temporary";
          }
          void vscode.window.showWarningMessage(`Comments sent, but their locations could not be saved: ${error}`);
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
    for (const note of this.notes) if ("excerpt" in note) note.thread?.dispose();
    for (const note of this.submitted.values()) note.thread?.dispose();
    this.submitted.clear();
    this.notes.clear();
    this.subscriptions.forEach(subscription => subscription.dispose());
    this.changes.dispose();
  }
}
