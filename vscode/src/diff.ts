export type DiffLine =
  | { kind: "hunk"; text: string }
  | { kind: "added" | "removed" | "context"; text: string; oldLine?: number; newLine?: number };

export interface DiffFile {
  path: string;
  lines: DiffLine[];
}

export interface DiffView {
  files: DiffFile[];
  note?: string;
  tooltip?: string;
}

export interface DiffAnchor {
  file: number;
  index: number;
  path: string;
  kind: "added" | "removed" | "context";
  line?: number;
}

export function diffQuote(view: DiffView, file: number, index: number) {
  if (!Number.isSafeInteger(file) || !Number.isSafeInteger(index)) return;
  const entry = view.files[file];
  const row = entry?.lines[index];
  if (!row || row.kind === "hunk") return;
  const line = row.kind === "removed" ? row.oldLine : row.newLine;
  const diff: DiffAnchor = { file, index, path: entry.path, kind: row.kind };
  if (line !== undefined) diff.line = line;
  return { quote: row.text, diff };
}

export function diffLabel(diff: DiffAnchor) {
  const side = diff.kind === "removed" ? "original" : "updated";
  const location = diff.line === undefined ? diff.kind : `${diff.kind}, ${side} line ${diff.line}`;
  return `${diff.path} (${location})`;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const uint = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

// Keep full writes out of the conversation webview's serialized preview.
const completeWrites = new WeakMap<DiffView, DiffView>();

export function attributionDiff(diff: DiffView) {
  return completeWrites.get(diff) ?? diff;
}

export function previewDiff(value: unknown, name: string, target?: string, content?: string): DiffView | undefined {
  if (!record(value) || typeof value.new_path !== "string" || !Array.isArray(value.lines) ||
      !uint(value.omitted_line_count) ||
      (value.old_path != null && typeof value.old_path !== "string")) return;
  const lines: DiffLine[] = [];
  let oldLine: number | undefined;
  let newLine: number | undefined = name.replace(/^scratch_/, "") === "file_write" && value.old_path == null ? 1 : undefined;
  for (const raw of value.lines) {
    if (!record(raw) || Object.keys(raw).length !== 1) return;
    if (record(raw.hunk)) {
      const h = raw.hunk;
      if (!uint(h.old_start) || !uint(h.old_len) || !uint(h.new_start) || !uint(h.new_len)) return;
      oldLine = h.old_start;
      newLine = h.new_start;
      lines.push({ kind: "hunk", text: `@@ -${oldLine},${h.old_len} +${newLine},${h.new_len} @@` });
    } else if (typeof raw.added === "string") {
      lines.push({ kind: "added", text: raw.added, newLine });
      if (newLine !== undefined) newLine++;
    } else if (typeof raw.removed === "string") {
      lines.push({ kind: "removed", text: raw.removed, oldLine });
      if (oldLine !== undefined) oldLine++;
    } else if (typeof raw.context === "string") {
      lines.push({ kind: "context", text: raw.context, oldLine, newLine });
      if (oldLine !== undefined) oldLine++;
      if (newLine !== undefined) newLine++;
    } else return;
  }
  const notes = [];
  if (name.replace(/^scratch_/, "") === "file_write" && value.old_path != null)
    notes.push("Previous contents are not shown.");
  if (value.omitted_line_count) notes.push(`${value.omitted_line_count} lines omitted.`);
  const diff = {
    files: [{ path: target ?? value.new_path, lines }],
    note: notes.join(" "),
    tooltip: "Preview: lines may be clipped and final newlines are omitted.",
  };
  if (name === "file_write" && content && lines.length && value.omitted_line_count) {
    const written = content.split(/\r?\n/);
    if (written.at(-1) === "") written.pop();
    if (written.length === lines.length + value.omitted_line_count &&
        lines.every((line, i) => line.kind === "added" && line.text === written[i])) {
      const full = previewDiff({ ...value, lines: written.map(added => ({ added })), omitted_line_count: 0 }, name, target);
      if (full) completeWrites.set(diff, full);
    }
  }
  return diff;
}

export function patchDiff(patch: unknown): DiffView | undefined {
  if (typeof patch !== "string") return;
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add File|Update File|Delete File): (.+)$/.exec(line);
    if (header) {
      file = { path: header[2], lines: [] };
      if (header[1] === "Delete File") file.lines.push({ kind: "hunk", text: "File deleted" });
      files.push(file);
    } else if (file && line.startsWith("*** Move to: ")) {
      file.lines.push({ kind: "hunk", text: `Renamed from ${file.path}` });
      file.path = line.slice(13);
    } else if (file && line.startsWith("@@")) {
      file.lines.push({ kind: "hunk", text: line });
    } else if (file && (line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))) {
      const kind = line[0] === "+" ? "added" : line[0] === "-" ? "removed" : "context";
      file.lines.push({ kind, text: line.slice(1) });
    }
  }
  return files.length ? { files, note: "Patch preview (line numbers unavailable)." } : undefined;
}

export function inputDiff(name: string, input: { label: string; value: string }[]): DiffView | undefined {
  const field = (label: string) => input.find(item => item.label === label)?.value;
  const path = field("path");
  if (!path) return;
  const lines: DiffLine[] = [];
  const append = (kind: "added" | "removed", text: string) => {
    const parts = text.split("\n");
    if (parts.at(-1) === "") parts.pop();
    for (const part of parts.slice(0, 10)) lines.push({ kind, text: part });
    return Math.max(0, parts.length - 10);
  };
  let omitted = 0;
  let note: string;
  if (name === "file_write" && field("content") !== undefined) {
    omitted = append("added", field("content")!);
    note = "Written content (previous contents and line numbers unavailable).";
  } else if (name === "file_edit_search_replace" && field("old string") !== undefined && field("new string") !== undefined) {
    omitted = append("removed", field("old string")!) + append("added", field("new string")!);
    note = "Requested replacement (surrounding context and line numbers unavailable).";
  } else return;
  if (omitted) note += ` ${omitted} lines omitted.`;
  return { files: [{ path, lines }], note };
}
