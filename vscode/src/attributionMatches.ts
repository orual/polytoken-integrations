import type { DiffLine, DiffView } from "./diff";

export interface Candidate {
  lines: number[];
  diff?: DiffView;
  partial?: number[];
}

function similar(a: string, b: string) {
  const length = Math.max(a.length, b.length);
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(a.length, b.length) && a[prefix] === b[prefix]) prefix++;
  while (suffix + prefix < Math.min(a.length, b.length) && a.at(-1 - suffix) === b.at(-1 - suffix)) suffix++;
  return prefix + suffix >= Math.max(10, length * .7);
}

// Ignore indentation changes. For other changes, require an unchanged, unique
// neighbour and substantial matching text. Exact hits always win.
export function matchPartial(text: string, edits: Candidate[]) {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const positions = new Map<string, number>();
  lines.forEach((line, i) => positions.set(line, positions.has(line) ? -1 : i));
  const owners = new Map<number, Candidate | null>();
  for (const edit of edits) for (const line of edit.lines) owners.set(line, null);
  for (const edit of edits) {
    const changes = edit.diff?.files[0]?.lines;
    if (!changes) continue;
    let block: DiffLine[] = [];
    function match() {
      for (const [i, change] of block.entries()) {
        if (change.kind !== "added") continue;
        const original = change.text.trim();
        if (!/[\p{L}\p{N}]/u.test(original)) continue;
        let target = positions.get(original);
        if (target === undefined) {
          for (const step of [-1, 1]) {
            const neighbour = block[i + step]?.text.trim();
            if (!neighbour || !/[\p{L}\p{N}]/u.test(neighbour)) continue;
            const anchor = positions.get(neighbour);
            if (anchor === undefined || anchor < 0) continue;
            const proposed = anchor - step;
            if (target !== undefined && proposed !== target) { target = undefined; break; }
            target = proposed;
          }
        }
        if (target === undefined || target < 0 || !lines[target] || positions.get(lines[target]) !== target) continue;
        if (original !== lines[target] && !similar(original, lines[target])) continue;
        owners.set(target, owners.has(target) ? null : edit);
      }
      block = [];
    }
    for (const line of changes) {
      if (line.kind === "hunk") match();
      else if (line.kind !== "removed") block.push(line);
    }
    match();
  }
  for (const [line, edit] of owners) {
    if (!edit) continue;
    (edit.partial ??= []).push(line);
    edit.lines.push(line);
  }
}

export function editStarts(edits: Candidate[]) {
  const starts = new Set<number>();
  for (const edit of edits) {
    const lines = new Set(edit.lines);
    for (const line of lines) if (!lines.has(line - 1)) starts.add(line);
  }
  return [...starts].sort((a, b) => a - b);
}
