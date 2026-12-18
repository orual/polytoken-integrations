import * as vscode from "vscode";
import type { DiffView } from "./diff";

const attributionScheme = "polytoken-before";

interface Preview {
  lines: number[];
  diff: DiffView;
}

// The index contains fingerprints, not a file revision. Undo only complete
// runs of additions that still occur verbatim at a uniquely matched line.
// Keep unrelated edits, including unsaved ones, identical on both sides.
export function attributionBase(text: string, previews: Preview[]) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(eol);
  const replacements = new Map<number, { count: number; before: string[] }>();
  const covered = new Set<number>();
  for (const { lines: matches, diff } of previews) {
    const changes = diff.files[0]?.lines;
    if (!changes || diff.note) continue;
    const anchors = new Map(matches.map(i => [lines[i], i]));
    for (let i = 0; i < changes.length;) {
      if (changes[i].kind !== "added" && changes[i].kind !== "removed") {
        i++;
        continue;
      }
      const before: string[] = [];
      const after: string[] = [];
      while (i < changes.length && (changes[i].kind === "added" || changes[i].kind === "removed")) {
        const line = changes[i++];
        (line.kind === "added" ? after : before).push(line.text);
      }
      const offset = after.findIndex(line => anchors.has(line));
      if (offset < 0) continue;
      const start = anchors.get(after[offset])! - offset;
      if (after.some((line, j) => line !== lines[start + j] || covered.has(start + j))) continue;
      replacements.set(start, { count: after.length, before });
      for (let j = 0; j < after.length; j++) covered.add(start + j);
    }
  }
  if (!covered.size) return;
  const original: string[] = [];
  for (let i = 0; i < lines.length;) {
    const replacement = replacements.get(i);
    if (replacement) {
      for (const line of replacement.before) original.push(line);
      i += replacement.count;
    } else original.push(lines[i++]);
  }
  return { text: original.join(eol), covered };
}

export class AttributionDiff implements vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<vscode.Uri>();
  private readonly registration: vscode.Disposable;
  private readonly scm: vscode.SourceControl;
  private readonly original: vscode.Uri;
  private text: string;

  constructor(readonly document: vscode.TextDocument, readonly label: string, text: string) {
    this.text = text;
    this.original = document.uri.with({ scheme: attributionScheme, query: String(document.version) });
    this.registration = vscode.workspace.registerTextDocumentContentProvider(attributionScheme, {
      onDidChange: this.changes.event,
      provideTextDocumentContent: uri => uri.toString() === this.original.toString() ? this.text : undefined,
    });
    this.scm = vscode.scm.createSourceControl("polytoken", label);
    this.scm.inputBox.visible = false;
    this.scm.quickDiffProvider = {
      provideOriginalResource: uri => uri.toString() === document.uri.toString() ? this.original : undefined,
    };
  }

  update(text: string) {
    if (this.text === text) return;
    this.text = text;
    this.changes.fire(this.original);
  }

  dispose() {
    this.scm.dispose();
    this.registration.dispose();
    this.changes.dispose();
  }
}
