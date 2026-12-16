export type HighlightRange = { start: number; end: number; kind: string };
export type HighlightRequest = { type: "highlight"; id: number; language: string; source: string };

type Entry = {
  ranges?: HighlightRange[];
  listeners: Set<(ranges: HighlightRange[]) => void>;
  id: number;
  size: number;
  sourceLength: number;
};

const maxEntries = 100;
const maxBytes = 2_000_000;
const maxSource = 100_000;
const entries = new Map<string, Entry>();
const pending = new Map<number, Entry>();
let size = 0;
let nextId = 0;
let send: ((message: HighlightRequest) => void) | undefined;

export function configureHighlighting(post: (message: HighlightRequest) => void) {
  send = post;
}

export function requestHighlight(language: string, source: string, listener: (ranges: HighlightRange[]) => void): () => void {
  if (!send || !language || !source || source.length > maxSource) {
    listener([]);
    return () => {};
  }
  const key = JSON.stringify([language, source]);
  let entry = entries.get(key);
  if (entry) {
    entries.delete(key);
    entries.set(key, entry);
  } else {
    entry = { listeners: new Set(), id: ++nextId, size: key.length * 2, sourceLength: source.length };
    entries.set(key, entry);
    pending.set(entry.id, entry);
    size += entry.size;
    while (entries.size > maxEntries || size > maxBytes) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      const removed = entries.get(oldest)!;
      entries.delete(oldest);
      size -= removed.size;
      pending.delete(removed.id);
      for (const callback of removed.listeners) callback([]);
    }
    send({ type: "highlight", id: entry.id, language, source });
  }
  if (entry.ranges) listener(entry.ranges);
  else entry.listeners.add(listener);
  return () => { entry.listeners.delete(listener); };
}

export function receiveHighlightResult(value: unknown): boolean {
  if (!value || typeof value !== "object" || !("type" in value) || value.type !== "highlightResult") return false;
  if (!("id" in value) || typeof value.id !== "number" || !("ranges" in value) || !Array.isArray(value.ranges)) return true;
  const entry = pending.get(value.id);
  if (!entry) return true;
  pending.delete(value.id);
  const ranges: HighlightRange[] = [];
  let end = 0;
  for (const range of value.ranges) {
    if (!range || typeof range !== "object" || !Number.isSafeInteger(range.start) ||
        !Number.isSafeInteger(range.end) || range.start < end || range.end <= range.start || range.end > entry.sourceLength ||
        typeof range.kind !== "string") {
      ranges.length = 0;
      break;
    }
    ranges.push({ start: range.start, end: range.end, kind: range.kind });
    end = range.end;
  }
  entry.ranges = ranges;
  for (const listener of entry.listeners) listener(ranges);
  entry.listeners.clear();
  return true;
}

export function segments(source: string, ranges: HighlightRange[], offset = 0): { text: string; kind: string }[] {
  const result: { text: string; kind: string }[] = [];
  const end = offset + source.length;
  let position = offset;
  for (const range of ranges) {
    if (range.end <= offset) continue;
    if (range.start >= end) break;
    const start = Math.max(position, range.start);
    if (start > position) result.push({ text: source.slice(position - offset, start - offset), kind: "" });
    const stop = Math.min(end, range.end);
    if (stop > start) result.push({ text: source.slice(start - offset, stop - offset), kind: range.kind });
    position = stop;
  }
  if (position < end) result.push({ text: source.slice(position - offset), kind: "" });
  return result;
}

export function visible(node: HTMLElement, callback: () => void) {
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) {
      observer.disconnect();
      callback();
    }
  }, { rootMargin: "200px" });
  observer.observe(node);
  return { destroy: () => observer.disconnect() };
}
