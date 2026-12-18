<script lang="ts">
  import type { PendingComment } from "../src/protocol";
  import UserAvatar from "./UserAvatar.svelte";

  let { note, githubId, submitting, save }: {
    note: PendingComment;
    githubId?: string;
    submitting?: boolean;
    save: (value: string | null) => void;
  } = $props();

  let draft = $state<string>();
  let editing = $derived(!note.comment || draft !== undefined);
  let marked = $state(false);

  // Syntax highlighting replaces text nodes. Rebuild the ranges from the
  // rendered selection, skipping review cards between Markdown blocks.
  function mark(card: HTMLElement) {
    const passage = note.source.passage;
    const body = card.closest(".markdown");
    if (!passage || !body) return;
    const highlight = CSS.highlights.get("review") ?? new Highlight();
    CSS.highlights.set("review", highlight);
    let ranges: Range[] = [];
    function clear() {
      for (const range of ranges) highlight.delete(range);
      ranges = [];
    }
    const refresh = () => {
      clear();
      let skip = passage.start;
      let remaining = passage.text;
      blocks: for (const block of body.querySelectorAll<HTMLElement>("[data-block]")) {
        if (Number(block.dataset.block) < passage.block) continue;
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        while (remaining && walker.nextNode()) {
          const node = walker.currentNode as Text;
          if (skip >= node.length) { skip -= node.length; continue; }
          const text = node.data.slice(skip, skip + remaining.length);
          if (!remaining.startsWith(text)) break blocks;
          const range = new Range();
          range.setStart(node, skip);
          range.setEnd(node, skip + text.length);
          ranges.push(range);
          remaining = remaining.slice(text.length);
          skip = 0;
        }
        if (!remaining) break;
      }
      marked = !remaining && ranges.length > 0;
      if (marked) for (const range of ranges) highlight.add(range);
      else clear();
    };
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(body, { childList: true, subtree: true, characterData: true });
    return { destroy() { observer.disconnect(); clear(); } };
  }

  function focus(editor: HTMLTextAreaElement) {
    editor.focus({ preventScroll: true });
    editor.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function cancel() {
    if (note.comment) draft = undefined;
    else save(null);
  }

  function submit() {
    if (!draft?.trim() || submitting) return;
    save(draft.trim());
    draft = undefined;
  }
</script>

<aside class:diff={!!note.source.diff} class:editing use:mark aria-label="Pending review comment">
  <UserAvatar {githubId} />
  <div class="content">
    {#if !marked && !note.source.diff}
      <div class="reference">{note.source.passage ? note.source.quote : "Whole response"}</div>
    {/if}
    {#if editing}
      <textarea use:focus bind:value={draft} rows="2" aria-label="Review note" placeholder="Leave a comment…"
        onkeydown={event => {
          if (event.isComposing) return;
          if (event.key === "Escape") { event.preventDefault(); cancel(); }
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
        }}></textarea>
      <footer>
        <button onclick={cancel}>Cancel</button>
        <button class="primary" disabled={!draft?.trim() || submitting} onclick={submit}>
          {note.comment ? "Save" : "Add to review"}
        </button>
      </footer>
    {:else}
      <div class="body">{note.comment}</div>
    {/if}
  </div>
  {#if !editing}
    <div class="actions">
      <button title="Edit comment" aria-label="Edit comment" disabled={submitting} onclick={() => draft = note.comment}>
        <svg viewBox="0 0 16 16"><path d="m3 10 8-8 3 3-8 8-4 1zM9 4l3 3"/></svg>
      </button>
      <button title="Remove comment" aria-label="Remove comment" disabled={submitting} onclick={() => save(null)}>
        <svg viewBox="0 0 16 16"><path d="M2 4h12M6 4V2h4v2M4 4l1 10h6l1-10M7 7v4m2-4v4"/></svg>
      </button>
    </div>
  {/if}
</aside>

<style>
  :global(::highlight(review)) { background: #58bdce35; text-decoration: underline #72bcc9; }
  aside {
    --accent: var(--vscode-charts-blue, #6bbbc9);
    display: flex; align-items: flex-start; gap: 9px; min-width: 0;
    margin: 8px 0; padding: 8px 9px; border: 1px solid var(--vscode-panel-border, #8884);
    border-left: 3px solid var(--accent); border-radius: 2px 7px 7px 2px;
    background: color-mix(in srgb, var(--accent) 5%, var(--vscode-editor-background, #1e1e1e));
    color: var(--vscode-foreground, #ddd); font: var(--vscode-font-size, 13px)/1.5 var(--vscode-font-family, system-ui);
    white-space: normal; overflow-wrap: anywhere;
  }
  aside.diff { grid-column: 1 / -1; position: sticky; left: 0; width: min(600px, 100cqw); }
  aside.editing { border-color: color-mix(in srgb, var(--accent) 65%, transparent); }
  .content { flex: 1; min-width: 0; }
  .reference { font-size: 11px; opacity: .75; max-height: 5em; overflow: auto; margin-bottom: 4px; }
  .body { white-space: pre-wrap; }
  textarea {
    display: block; width: 100%; resize: vertical; field-sizing: content; min-height: 3em; max-height: 30vh;
    background: transparent; border: none; padding: 0; color: inherit; outline: none;
  }
  textarea:focus-visible { outline: none; }
  aside:focus-within { border-color: var(--vscode-focusBorder, #6bbbc9); }
  footer, .actions { display: flex; align-items: center; gap: 3px; }
  footer { justify-content: end; margin-top: 6px; flex-wrap: wrap; }
  button { border: none; border-radius: 4px; padding: 4px 8px; background: transparent; color: inherit; font-size: 12px; }
  button:hover { background: var(--vscode-toolbar-hoverBackground, #8883); }
  .actions button { padding: 3px; opacity: .7; }
  svg { display: block; width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-linejoin: round; }
  button.primary { background: var(--vscode-button-background, #0078d4); color: var(--vscode-button-foreground, white); }
  @container (min-width: 820px) { :global(.passage) > aside { margin-top: 0; } }
</style>
