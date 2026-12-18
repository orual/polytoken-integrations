import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { native, type SessionRef } from "./sessions";
import { commentPreamble, reviewPreamble, type TranscriptEntry, type TranscriptQuote } from "./protocol";
import { diffQuote } from "./diff";
import type { Excerpt } from "./selection";
import type { CommentAnchor } from "../native";

export type Anchor = Omit<CommentAnchor, "digest">;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export interface Discussion {
  state: "temporary" | "submitted" | "replayed";
  id: string;
  target: SessionRef;
  path: string;
  quote: string;
  context?: string;
  changed?: boolean;
  resolved?: boolean;
  sending?: boolean;
  source?: TranscriptQuote;
  linked?: boolean;
  error?: string;
  comments: vscode.Comment[];
  thread?: vscode.CommentThread;
}

// Store coordinates only. Both the quote and the note come from the sent prompt.
export function transcriptLocation({ id, diff, passage }: TranscriptQuote) {
  return JSON.stringify({ id, diff: diff && { file: diff.file, index: diff.index },
    passage: passage && { block: passage.block, start: passage.start, length: passage.length } });
}

function restoreSource(location: string, quote: string, messages: Map<string, TranscriptEntry>): TranscriptQuote | undefined {
  const { id, diff, passage } = JSON.parse(location);
  const row = messages.get(id);
  if (!diff) return row?.kind === "assistant" ? { id, quote, passage } : undefined;
  if (row?.kind !== "tool" || !row.diff) return;
  const current = diffQuote(row.diff, diff.file, diff.index);
  if (current?.quote === quote) return { id, ...current };
}

// Keep neighbouring source out of the database and the prompt. Lengths let
// us skip hashing most candidate pairs while typing in a large document.
function fingerprint(before?: string, after?: string) {
  if (!before?.trim() && !after?.trim()) return;
  return `${before?.length ?? -1}:${after?.length ?? -1}:${digest(JSON.stringify([before, after]))}`;
}

export function selectionContext(doc: vscode.TextDocument, part: Excerpt) {
  const first = part.startLine - 1;
  const next = part.endColumn === 1 ? part.endLine - 1 : part.endLine;
  const neighbours = fingerprint(first ? doc.lineAt(first - 1).text : undefined,
    next < doc.lineCount ? doc.lineAt(next).text : undefined);
  if (!neighbours) return;
  const whole = part.startColumn === 1 &&
    (part.endColumn === 1 || part.endColumn === doc.lineAt(next - 1).text.length + 1);
  return whole ? `${neighbours}:whole` : neighbours;
}

function contextualRange(doc: vscode.TextDocument, text: string, quote: string, context: string) {
  const neighbours = context.replace(/:whole$/, "");
  const [before, after] = neighbours.split(":", 2).map(Number);
  const lines = text.split(/\r?\n/);
  const span = quote.replace(/\r?\n$/, "").split(/\r?\n/).length;
  let match: number | undefined;
  for (let i = 0; i + span <= lines.length; i++) {
    const left = lines[i - 1], right = lines[i + span];
    if ((left?.length ?? -1) !== before || (right?.length ?? -1) !== after ||
        fingerprint(left, right) !== neighbours) continue;
    if (match !== undefined) return;
    match = i;
  }
  if (match === undefined) return;
  const last = doc.lineAt(match + span - 1);
  return new vscode.Range(doc.lineAt(match).range.start,
    quote.endsWith("\n") ? last.rangeIncludingLineBreak.end : last.range.end);
}

export function locate(doc: vscode.TextDocument, quote: string, context?: string) {
  const text = doc.getText();
  const normalized = quote.replace(/\r?\n/g, doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");
  const range = context && contextualRange(doc, text, normalized, context);
  if (range) {
    const block = doc.getText(range);
    if (block === normalized) return { range, changed: false };
    const offset = block.indexOf(normalized);
    if (offset < 0 || context.endsWith(":whole")) return { range, changed: true };
    if (block.lastIndexOf(normalized) !== offset) return;
    const start = doc.offsetAt(range.start) + offset;
    return { range: new vscode.Range(doc.positionAt(start), doc.positionAt(start + normalized.length)), changed: false };
  }
  const start = text.indexOf(normalized);
  if (!normalized || start < 0 || text.indexOf(normalized, start + 1) >= 0) return;
  return { range: new vscode.Range(doc.positionAt(start), doc.positionAt(start + normalized.length)), changed: false };
}

export function showOriginal(comments: vscode.Comment[], quote: string, changed?: boolean) {
  if (!changed) return comments;
  return [...comments, { body: quote, author: { name: "Original selection · code changed" },
    mode: vscode.CommentMode.Preview }];
}

export function displayDiscussion(note: Discussion) {
  const thread = note.thread;
  if (!thread) return;
  thread.state = note.resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
  thread.contextValue = note.resolved ? "polytoken.resolvedComment" : "polytoken.sentComment";
  thread.canReply = !note.resolved && !note.sending;
  const label = ["Polytoken", note.target.sessionId];
  if (note.changed) label.push("Code changed");
  if (note.resolved) label.push("Resolved");
  if (note.sending) label.push("Sending…");
  thread.label = label.join(" · ");
  thread.comments = showOriginal(note.comments, note.quote, note.changed);
}

export class CommentAnchors {
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly db: string,
    readonly create: (uri: vscode.Uri, range: vscode.Range) => vscode.CommentThread,
    private readonly state: vscode.Memento) {}

  async setResolved(id: string, resolved: boolean) {
    await this.state.update(`resolvedComment.${id}`, resolved || undefined);
  }

  save(target: SessionRef, payload: string, anchors: Anchor[]) {
    const hash = digest(payload);
    const rows = anchors.map(anchor => ({ ...anchor, digest: hash }));
    // ReviewQueue serializes submissions, but a removal or daemon replay can
    // arrive before the write for a newly sent batch has committed.
    const write = mkdir(dirname(this.db), { recursive: true, mode: 0o700 }).then(() =>
      native.saveCommentAnchors(this.db, target.projectPath, target.sessionId, rows));
    this.saving = write.catch(() => {});
    return write;
  }

  async remove({ target, id }: Discussion) {
    await this.saving;
    await native.removeCommentAnchor(this.db, target.projectPath, target.sessionId, id);
    await this.setResolved(id, false);
  }

  async restore(target: SessionRef, messages: TranscriptEntry[]): Promise<Discussion[]> {
    const byDigest = new Map<string, string>();
    for (const row of messages) {
      if (row.kind === "user" && (row.text.startsWith(commentPreamble) || row.text.startsWith(reviewPreamble))) {
        byDigest.set(digest(row.text), row.text);
      }
    }
    if (!byDigest.size) return [];
    await this.saving;
    const rows = await native.loadCommentAnchors(this.db, target.projectPath, target.sessionId);
    const result: Discussion[] = [];
    let byId: Map<string, TranscriptEntry> | undefined;
    for (const row of rows) {
      const text = byDigest.get(row.digest);
      if (!text) continue;
      const body = text.slice(row.commentStart, row.commentEnd);
      const quote = text.slice(row.quoteStart, row.quoteEnd);
      let source: TranscriptQuote | undefined;
      if (row.transcript) {
        if (!byId) {
          byId = new Map();
          for (const message of messages) byId.set(message.id, message);
        }
        try { source = restoreSource(row.transcript, quote, byId); }
        catch {
          console.warn("Polytoken: unreadable transcript comment location");
          continue;
        }
      }
      if (!body || (row.transcript ? !source : !quote)) continue;
      result.push({ id: row.id, target, path: row.path, quote, context: row.context, state: "replayed",
        source, linked: text.startsWith(commentPreamble),
        resolved: this.state.get<boolean>(`resolvedComment.${row.id}`, false),
        comments: [{ body, author: { name: "You" }, mode: vscode.CommentMode.Preview }] });
    }
    return result;
  }

  place(note: Discussion, doc: vscode.TextDocument) {
    if (note.source || doc.uri.fsPath !== note.path || !["file", "vscode-remote"].includes(doc.uri.scheme)) return;
    const location = locate(doc, note.quote, note.context);
    if (!location) {
      note.thread?.dispose();
      note.thread = undefined;
      return;
    }
    const { range, changed } = location;
    if (note.thread) {
      note.thread.range = range;
      if (changed === note.changed) return;
    } else {
      note.thread = this.create(doc.uri, range);
      note.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
    }
    note.changed = changed;
    displayDiscussion(note);
  }
}
