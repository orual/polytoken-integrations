import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { native, type SessionRef } from "./sessions";
import { commentPreamble, type TranscriptEntry } from "./protocol";

export interface Anchor {
  id: string;
  path: string;
  commentStart: number;
  commentEnd: number;
  quoteStart: number;
  quoteEnd: number;
}

type Saved = Anchor & { digest: string };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export interface Discussion {
  state: "temporary" | "submitted" | "replayed";
  id: string;
  target: SessionRef;
  path: string;
  quote: string;
  comments: vscode.Comment[];
  thread?: vscode.CommentThread;
}

export function quoteRange(doc: vscode.TextDocument, quote: string) {
  const text = doc.getText();
  const normalized = quote.replace(/\r?\n/g, doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");
  const start = text.indexOf(normalized);
  if (!normalized || start < 0 || text.indexOf(normalized, start + 1) >= 0) return;
  return new vscode.Range(doc.positionAt(start), doc.positionAt(start + normalized.length));
}

export class CommentAnchors {
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly db: string,
    readonly create: (uri: vscode.Uri, range: vscode.Range) => vscode.CommentThread) {}

  save(target: SessionRef, payload: string, anchors: Anchor[]) {
    const hash = digest(payload);
    const rows = anchors.map(anchor => ({ ...anchor, digest: hash }));
    // ReviewQueue serializes submissions, but a removal or daemon replay can
    // arrive before the write for a newly sent batch has committed.
    const write = mkdir(dirname(this.db), { recursive: true, mode: 0o700 }).then(() =>
      native.saveCommentAnchors(this.db, target.projectPath, target.sessionId, JSON.stringify(rows)));
    this.saving = write.catch(() => {});
    return write;
  }

  async remove({ target, id }: Discussion) {
    await this.saving;
    await native.removeCommentAnchor(this.db, target.projectPath, target.sessionId, id);
  }

  async restore(target: SessionRef, messages: TranscriptEntry[]): Promise<Discussion[]> {
    const byDigest = new Map<string, string>();
    for (const row of messages) {
      if (row.kind === "user" && row.text.startsWith(commentPreamble)) byDigest.set(digest(row.text), row.text);
    }
    if (!byDigest.size) return [];
    await this.saving;
    const rows: Saved[] = JSON.parse(await native.loadCommentAnchors(this.db, target.projectPath, target.sessionId));
    const result: Discussion[] = [];
    for (const row of rows) {
      const text = byDigest.get(row.digest);
      if (!text) continue;
      const body = text.slice(row.commentStart, row.commentEnd);
      const quote = text.slice(row.quoteStart, row.quoteEnd);
      if (!body || !quote) continue;
      result.push({ id: row.id, target, path: row.path, quote, state: "replayed",
        comments: [{ body, author: { name: "You" }, mode: vscode.CommentMode.Preview }] });
    }
    return result;
  }

  place(note: Discussion, doc: vscode.TextDocument) {
    if (doc.uri.fsPath !== note.path || !["file", "vscode-remote"].includes(doc.uri.scheme)) return;
    const range = quoteRange(doc, note.quote);
    if (!range) {
      note.thread?.dispose();
      note.thread = undefined;
      return;
    }
    if (note.thread) note.thread.range = range;
    else {
      note.thread = this.create(doc.uri, range);
      note.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
      note.thread.canReply = false;
      note.thread.contextValue = "polytoken.sentComment";
      note.thread.label = `Polytoken · ${note.target.sessionId}`;
      note.thread.comments = note.comments;
    }
  }
}
