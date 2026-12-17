// Match across inline Markdown, syntax highlighting and ANSI spans without
// inserting markup into Svelte's DOM.
export function findRanges(root: HTMLElement, query: string) {
  const matches: Range[] = [];
  if (!query) return matches;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  for (const row of root.children) {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const nodes: { node: Text; start: number }[] = [];
    let text = "";
    let block: Element | null = null;
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      const parent = node.parentElement!;
      if (!node.length || parent.closest("button, [aria-hidden=true]")) continue;
      const container = parent.closest("p, pre, li, summary, td, th, div");
      if (container !== block) text += "\n";
      block = container;
      nodes.push({ node, start: text.length });
      text += node.data;
    }
    let index = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index!;
      const end = start + match[0].length;
      while (nodes[index + 1]?.start <= start) index++;
      const range = new Range();
      range.setStart(nodes[index].node, start - nodes[index].start);
      while (nodes[index + 1]?.start < end) index++;
      range.setEnd(nodes[index].node, end - nodes[index].start);
      matches.push(range);
    }
  }
  return matches;
}

export function revealMatch(range: Range, viewport: HTMLElement) {
  const parent = range.startContainer.parentElement!;
  for (let node: HTMLElement | null = parent; node && node !== viewport; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement) node.open = true;
  }
  // A match may be inside both a scrolling terminal and the transcript.
  for (let node: HTMLElement | null = parent; node; node = node.parentElement) {
    const box = node.getBoundingClientRect();
    const hit = range.getBoundingClientRect();
    if (node === viewport || hit.top < box.top || hit.bottom > box.bottom) {
      node.scrollTop += hit.top - box.top - node.clientHeight / 2;
    }
    if (hit.left < box.left || hit.right > box.right) {
      node.scrollLeft += hit.left - box.left - node.clientWidth / 2;
    }
    if (node === viewport) break;
  }
}
