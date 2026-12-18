import type { Span as HighlightRange } from "../native";
import type { HostMessage } from "../src/protocol";
export type { HighlightRange };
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
  const key = `${language.length}:${language}${source}`;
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

export function receiveHighlightResult(value: Extract<HostMessage, { type: "highlightResult" }>) {
  const entry = pending.get(value.id);
  if (!entry) return;
  pending.delete(value.id);
  const ranges = value.ranges.every((range, i) => range.start >= (value.ranges[i - 1]?.end ?? 0) &&
    range.end > range.start && range.end <= entry.sourceLength) ? value.ranges : [];
  entry.ranges = ranges;
  for (const listener of entry.listeners) listener(ranges);
  entry.listeners.clear();
}

export function segments(source: string, ranges: HighlightRange[], offset = 0): { text: string; kind: string }[] {
  const result: { text: string; kind: string }[] = [];
  const end = offset + source.length;
  let position = offset;
  // Diff rows share a sorted list of non-overlapping UTF-16 ranges.
  // A token can start on an earlier line and still cover this one.
  let first = 0;
  let limit = ranges.length;
  while (first < limit) {
    const mid = Math.floor((first + limit) / 2);
    if (ranges[mid].end <= offset) first = mid + 1;
    else limit = mid;
  }
  for (let i = first; i < ranges.length; i++) {
    const range = ranges[i];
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

const onVisible = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | undefined;

export function visible(node: HTMLElement, callback: () => void) {
  observer ??= new IntersectionObserver((entries, current) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      current.unobserve(entry.target);
      const run = onVisible.get(entry.target);
      onVisible.delete(entry.target);
      run?.();
    }
  }, { rootMargin: "200px" });
  onVisible.set(node, callback);
  observer.observe(node);
  return { destroy() {
    observer?.unobserve(node);
    onVisible.delete(node);
  } };
}
