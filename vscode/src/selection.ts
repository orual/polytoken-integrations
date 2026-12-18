import type { Range, TextDocument } from "vscode";

export interface Excerpt {
  path: string;
  projectPath?: string;
  language: string;
  text: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  dirty: boolean;
}

export function excerpt(document: TextDocument, selection: Range, projectPath?: string): Excerpt {
  const range = selection.isEmpty ? document.lineAt(selection.start).range : selection;
  const text = document.getText(range);
  if (!text) throw new Error("Select some text first.");
  return {
    path: document.uri.fsPath || document.fileName,
    projectPath, language: document.languageId, text, dirty: document.isDirty,
    startLine: range.start.line + 1, startColumn: range.start.character + 1,
    endLine: range.end.line + 1, endColumn: range.end.character + 1,
  };
}

export function quotedExcerpt(part: Excerpt) {
  const range = `${part.startLine}:${part.startColumn}–${part.endLine}:${part.endColumn}`;
  const label = `${part.path}:${range}${part.dirty ? " (unsaved editor contents)" : ""}`;
  return quotedText(label, part.text, part.language);
}

export function quotedText(label: string, text: string, language = "") {
  let fence = "```";
  for (const match of text.matchAll(/`{3,}/g)) {
    if (match[0].length >= fence.length) fence = match[0] + "`";
  }
  const prefix = `${label}\n${fence}${/^[\w.+-]+$/.test(language) ? language : ""}\n`;
  return { text: `${prefix}${text}${text.endsWith("\n") ? "" : "\n"}${fence}`, offset: prefix.length };
}

export function formatExcerpt(part: Excerpt, comment?: string): string {
  return quotedExcerpt(part).text + (comment ? `\n\n${comment}` : "");
}
