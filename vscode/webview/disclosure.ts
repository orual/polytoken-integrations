import type { TranscriptEntry } from "../src/protocol";

// Count agent actions, not streaming tokens, notices or time spent waiting.
export function recentToolsStart(messages: TranscriptEntry[]) {
  let calls = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row.kind === "tool" || (row.kind === "shell" && row.source === "Agent")) {
      if (++calls === 2) return i;
    }
  }
  return 0;
}

interface Disclosure {
  id?: string;
  folds: Map<string, boolean>;
  preferred: boolean;
}

// Only remember deviations from the last value we applied. Automatic folding
// also fires toggle events and must not pin the default for later snapshots.
export function disclosure(node: HTMLDetailsElement, initial: Disclosure) {
  let current = initial;
  let applied: boolean;
  function apply(next: Disclosure) {
    current = next;
    applied = next.id ? next.folds.get(next.id) ?? next.preferred : next.preferred;
    node.open = applied;
  }
  function changed() {
    if (node.open === applied) return;
    applied = node.open;
    if (current.id) current.folds.set(current.id, applied);
  }
  apply(initial);
  node.addEventListener("toggle", changed);
  return {
    update(next: Disclosure) {
      if (!next.id && next.preferred === current.preferred) return;
      changed();
      apply(next);
    },
    destroy() { node.removeEventListener("toggle", changed); },
  };
}
