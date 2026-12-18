<script lang="ts">
  import { onMount, tick } from "svelte";
  import type { TranscriptQuote } from "../src/protocol";
  import { diffLabel } from "../src/diff";

  let { transcript, add }: {
    transcript: HTMLElement;
    add: (source: TranscriptQuote, comment: string) => void;
  } = $props();

  let dialog: HTMLDialogElement;
  let editor: HTMLTextAreaElement;
  let selected = $state<{ id: string; quote: string; left: number; top: number }>();
  let target = $state.raw<TranscriptQuote>();
  let draft = $state("");

  function selectionChanged() {
    selected = undefined;
    const selection = window.getSelection();
    if (dialog.open || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const start = range.startContainer;
    const body = (start instanceof Element ? start : start.parentElement)?.closest(".markdown");
    if (!body || !body.contains(range.endContainer)) return;
    const row = body.closest<HTMLElement>("article[data-response]");
    if (!row?.dataset.messageId || row.parentElement !== transcript) return;
    const quote = selection.toString();
    if (!quote.trim()) return;
    const box = range.getBoundingClientRect();
    const viewport = transcript.closest(".transcript")!.getBoundingClientRect();
    if (box.bottom < viewport.top || box.top > viewport.bottom) return;
    const top = box.top - 32 >= viewport.top ? box.top - 32 : Math.min(box.bottom + 4, viewport.bottom - 30);
    selected = { id: row.dataset.messageId, quote, top,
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

  export async function open(source: TranscriptQuote) {
    target = selected?.id === source.id ? { id: source.id, quote: selected.quote } : source;
    selected = undefined;
    draft = "";
    dialog.showModal();
    await tick();
    editor.focus();
  }

  function submit() {
    if (!target || !draft.trim()) return;
    add(target, draft.trim());
    window.getSelection()?.removeAllRanges();
    dialog.close();
  }
</script>

{#if selected}
  {@const selection = selected}
  <button class="selection-action" style:left="{selection.left}px" style:top="{selection.top}px"
    onmousedown={event => event.preventDefault()} onclick={() => open({ id: selection.id, quote: selection.quote })}>
    Comment
  </button>
{/if}

<dialog bind:this={dialog} aria-labelledby="response-note-title" onclose={() => target = undefined}>
  <h2 id="response-note-title">{target?.diff ? diffLabel(target.diff) : "Comment on response"}</h2>
  <blockquote>{target?.quote || "Blank line"}</blockquote>
  <textarea bind:this={editor} bind:value={draft} rows="4" aria-label="Review note"
    placeholder="What should the agent address?" onkeydown={event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        submit();
      }
    }}></textarea>
  <footer>
    <button class="terminal-button" onclick={() => dialog.close()}>Cancel</button>
    <button class="primary" disabled={!draft.trim()} onclick={submit}>Add to review</button>
  </footer>
</dialog>

<style>
  .selection-action, .primary {
    border: 0; border-radius: 4px; padding: 5px 9px; font-size: 12px;
    background: var(--vscode-button-background, #0078d4); color: var(--vscode-button-foreground, white);
  }
  .selection-action { position: fixed; z-index: 4; box-shadow: 0 2px 6px var(--vscode-widget-shadow, #0004); }
  dialog {
    width: min(480px, 94vw); padding: 16px; border-radius: 7px;
    color: var(--vscode-foreground, #ddd); background: var(--vscode-editorWidget-background, #252526);
    border: 1px solid var(--vscode-widget-border, #8885);
  }
  dialog::backdrop { background: #0006; }
  h2 { margin: 0; font-size: 14px; overflow-wrap: anywhere; }
  blockquote {
    max-height: 30vh; overflow: auto; margin: 12px 0; padding-left: 10px;
    border-left: 2px solid var(--vscode-focusBorder, #0078d4); white-space: pre-wrap; overflow-wrap: anywhere;
  }
  textarea { width: 100%; padding: 8px; resize: vertical; background: var(--vscode-input-background, #333); }
  footer { margin-top: 10px; display: flex; justify-content: end; gap: 8px; }
</style>
