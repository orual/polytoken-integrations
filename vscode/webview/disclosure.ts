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

// Svelte can reapply `open` when a snapshot replaces a row. Change only the
// default, and yield to manual toggles, search and attribution navigation.
export function disclosure(node: HTMLDetailsElement, initial: boolean) {
  let preferred = initial;
  let overridden = false;
  node.open = initial;
  function changed() {
    if (node.open !== preferred) overridden = true;
  }
  node.addEventListener("toggle", changed);
  return {
    update(next: boolean) {
      if (next === preferred) return;
      changed();
      preferred = next;
      if (!overridden) node.open = next;
    },
    destroy() { node.removeEventListener("toggle", changed); },
  };
}
