import type { StreamPart, StreamPreview } from "../src/protocol";

// A snapshot may commit text before the next paint. Retire both queued and
// visible previews synchronously so a pending frame cannot resurrect them.
export function previewStream(publish: (parts: StreamPreview[]) => void) {
  let frame: number | undefined;
  let parts: StreamPreview[] = [];
  function flush() {
    frame = undefined;
    publish(parts.slice());
  }
  function clear() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (parts.length) {
      parts = [];
      publish([]);
    }
  }
  function append(group: number, part: StreamPart | null) {
    if (!part) return clear();
    const last = parts.at(-1);
    if (last?.group === group && last.kind === part.kind) {
      parts[parts.length - 1] = { ...last, text: last.text + part.text };
    } else parts.push({ ...part, group });
    if (frame === undefined) frame = requestAnimationFrame(flush);
  }
  function retire(group: number) {
    let count = 0;
    while (count < parts.length && parts[count].group < group) count++;
    if (!count) return;
    if (count === parts.length) return clear();
    parts.splice(0, count);
    if (frame !== undefined) cancelAnimationFrame(frame);
    flush();
  }
  return { append, retire, clear };
}
