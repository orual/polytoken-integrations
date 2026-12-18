<script lang="ts">
  import { onMount } from "svelte";
  import type { TranscriptQuote } from "../src/protocol";

  let { transcript, startComment }: {
    transcript: HTMLElement;
    startComment: (source: TranscriptQuote) => void;
  } = $props();

  let selected = $state.raw<{ source: TranscriptQuote; left: number; top: number }>();

  function selectionChanged() {
    selected = undefined;
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const start = range.startContainer;
    const block = (start instanceof Element ? start : start.parentElement)?.closest<HTMLElement>("[data-block]");
    const body = block?.closest(".markdown");
    if (!block || !body?.contains(range.endContainer) ||
        [...body.querySelectorAll("aside")].some(note => range.intersectsNode(note))) return;
    const row = body.closest<HTMLElement>("article[data-response]");
    if (!row?.dataset.messageId || row.parentElement !== transcript) return;
    const quote = selection.toString();
    if (!quote.trim()) return;
    const box = range.getBoundingClientRect();
    const viewport = transcript.closest(".transcript")!.getBoundingClientRect();
    if (box.bottom < viewport.top || box.top > viewport.bottom) return;
    const top = box.top - 32 >= viewport.top ? box.top - 32 : Math.min(box.bottom + 4, viewport.bottom - 30);
    const prefix = document.createRange();
    prefix.selectNodeContents(block);
    prefix.setEnd(start, range.startOffset);
    const passage = { block: Number(block.dataset.block), start: prefix.toString().length, length: range.toString().length };
    selected = { source: { id: row.dataset.messageId, quote, passage }, top,
      left: Math.max(viewport.left + 4, Math.min(box.left, viewport.right - 105)) };
  }

  onMount(() => {
    document.addEventListener("selectionchange", selectionChanged);
    document.addEventListener("scroll", selectionChanged, true);
    window.addEventListener("resize", selectionChanged);
    return () => {
      document.removeEventListener("selectionchange", selectionChanged);
      document.removeEventListener("scroll", selectionChanged, true);
      window.removeEventListener("resize", selectionChanged);
    };
  });

  export function open(source: TranscriptQuote) {
    startComment(selected?.source.id === source.id ? selected.source : source);
    selected = undefined;
    window.getSelection()?.removeAllRanges();
  }
</script>

{#if selected}
  {@const selection = selected}
  <button class="selection-action" style:left="{selection.left}px" style:top="{selection.top}px"
    onmousedown={event => event.preventDefault()} onclick={() => open(selection.source)}>
    Comment
  </button>
{/if}

<style>
  .selection-action {
    border: 1px solid var(--review-rule); border-radius: 2px; padding: 5px 9px; font-size: 12px;
    background: var(--session-surface); color: var(--vscode-foreground, #ddd);
  }
  .selection-action { position: fixed; z-index: 4; box-shadow: 0 2px 6px var(--vscode-widget-shadow, #0004); }
</style>
