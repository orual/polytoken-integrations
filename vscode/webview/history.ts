import type { TranscriptEntry } from "../src/protocol";

// Page boundaries count from the start so appending output never moves an
// existing row into a different page. Loaded rows keep their live DOM state.
export const pageSize = 32;
export const estimatedRowHeight = 60;
export const pageStart = (index: number) => index - index % pageSize;
export const recentStart = (length: number) => Math.max(0, pageStart(length - 2 * pageSize));

type Row = { id: string; index: number; message?: TranscriptEntry };

export function historyRows(messages: TranscriptEntry[], tail: number, loaded: ReadonlySet<number>): Row[] {
  const rows: Row[] = [];
  const limit = Math.min(tail, recentStart(messages.length));
  for (let index = 0; index < messages.length;) {
    if (index + pageSize <= limit && !loaded.has(index)) {
      rows.push({ id: `gap:${index}`, index });
      index += pageSize;
      continue;
    }
    const end = Math.min(index + pageSize, messages.length);
    while (index < end) {
      const message = messages[index];
      rows.push({ id: message.id, index, message });
      index++;
    }
  }
  return rows;
}

export function promptBeyond(messages: TranscriptEntry[], page: number, direction: number,
  inline: (row: TranscriptEntry) => boolean | undefined) {
  const start = direction < 0 ? page + pageSize - 1 : page;
  for (let index = start; index >= 0 && index < messages.length; index += direction) {
    if (messages[index].kind === "user" && !inline(messages[index])) return index;
  }
}
