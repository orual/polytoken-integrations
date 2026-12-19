import type { AttributionCandidates, AttributionMatch, AttributionLines, AttributionPreview } from "../../native";
import { native } from "../addon";
import type { DiffView } from "../diff";

export interface Edit extends AttributionMatch, AttributionLines {
  lines: number[];
  diff?: DiffView;
  renamedFrom?: string;
}

const cached = new WeakMap<DiffView, AttributionPreview>();

function nativePreview(diff: DiffView | undefined) {
  if (!diff) return null;
  let preview = cached.get(diff);
  if (!preview) {
    preview = new native.AttributionPreview(diff.files[0].lines);
    cached.set(diff, preview);
  }
  return preview;
}

export async function matchEdits({ edits, matcher }: AttributionCandidates, path: string,
  text: string, previews: (DiffView | undefined)[] = []): Promise<Edit[]> {
  const matches = await matcher.matchLines(text, previews.map(nativePreview));
  const hits: Edit[] = [];
  for (const [i, edit] of edits.entries()) {
    const diff = previews[i];
    const { exact, partial } = matches[i];
    if (!edit.fileOnly && !exact.length && !partial.length) continue;
    hits.push({ ...edit, diff, exact, partial, lines: partial.length ? exact.concat(partial) : exact,
      renamedFrom: edit.path !== path ? edit.path : undefined });
  }
  return hits;
}

export function editStarts(edits: Pick<Edit, "lines">[]) {
  const starts = new Set<number>();
  for (const edit of edits) {
    const lines = new Set(edit.lines);
    for (const line of lines) if (!lines.has(line - 1)) starts.add(line);
  }
  return [...starts].sort((a, b) => a - b);
}
