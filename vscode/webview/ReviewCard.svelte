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
    const anchor = card.parentElement!.querySelector<HTMLElement>("[data-block]");
    // Only bridge the first margin note. Later notes stack below it, and
    // a selection spanning several blocks can end below the card itself.
    function align() {
      const end = ranges.at(-1);
      if (!anchor || !end || !anchor.contains(end.endContainer) || !card.matches(":first-of-type") ||
          card.offsetLeft <= anchor.offsetLeft) {
        card.style.removeProperty("--note-offset");
        card.style.removeProperty("--note-bridge");
        return;
      }
      const line = end.getBoundingClientRect();
      const block = anchor.getBoundingClientRect();
      const gap = card.getBoundingClientRect().left - line.right;
      // The text rectangle includes the descenders below the underline.
      card.style.setProperty("--note-offset", `${Math.max(0, line.bottom - block.top - line.height * .12)}px`);
      const visible = line.right <= block.right && line.right >= block.left;
      card.style.setProperty("--note-bridge", `${visible ? Math.max(0, gap) : 0}px`);
    }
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
      align();
    };
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(body, { childList: true, subtree: true, characterData: true });
    const resize = new ResizeObserver(align);
    if (anchor) {
      resize.observe(anchor);
      anchor.addEventListener("scroll", align, true);
    }
    return { destroy() {
      observer.disconnect();
      resize.disconnect();
      anchor?.removeEventListener("scroll", align, true);
      clear();
    } };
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
  :global(::highlight(review)) {
    background-color: color-mix(in srgb, var(--review-ink) 7%, transparent);
    text-decoration: underline var(--review-ink);
  }
  aside {
    display: flex; align-items: flex-start; gap: 9px; min-width: 0;
    position: relative; margin: 8px 0; padding: 6px 0;
    border-top: 1px solid var(--review-rule);
    color: var(--review-ink); font: var(--vscode-font-size, 13px)/1.5 var(--vscode-font-family, system-ui);
    white-space: normal; overflow-wrap: anywhere;
  }
  aside :global(.avatar.user) { color: var(--vscode-descriptionForeground, #aaa); }
  aside.diff { grid-column: 1 / -1; position: sticky; left: 0; width: min(600px, 100cqw); }
  aside.editing { color: var(--vscode-foreground, #ddd); }
  .content { flex: 1; min-width: 0; }
  .reference { font-size: 11px; opacity: .75; max-height: 5em; overflow: auto; margin-bottom: 4px; }
  .body { white-space: pre-wrap; }
  textarea {
    display: block; width: 100%; resize: vertical; field-sizing: content; min-height: 3em; max-height: 30vh;
    background: transparent; border: none; padding: 0; color: inherit; outline: none;
  }
  textarea:focus-visible { outline: none; }
  aside:focus-within { border-color: var(--vscode-contrastActiveBorder, var(--review-ink)); }
  footer, .actions { display: flex; align-items: center; gap: 3px; }
  footer { justify-content: end; margin-top: 6px; flex-wrap: wrap; }
  button { border: none; border-radius: 2px; padding: 4px 8px; background: transparent; color: inherit; font-size: 12px; }
  button:hover { background: var(--vscode-toolbar-hoverBackground, #8883); }
  .actions button { padding: 3px; opacity: .7; }
  svg { display: block; width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-linejoin: round; }
  button.primary { background: color-mix(in srgb, currentColor 10%, transparent); }
  button.primary:hover:enabled { background: color-mix(in srgb, currentColor 17%, transparent); }
  @container (min-width: 820px) {
    :global(.passage) > aside:first-of-type { margin-top: var(--note-offset, 0px); }
    :global(.passage) > aside:first-of-type::before {
      content: ""; position: absolute; top: -1px; right: 100%; width: var(--note-bridge, 0px);
      border-top: 1px solid var(--review-rule); opacity: .45; pointer-events: none;
    }
  }
</style>
