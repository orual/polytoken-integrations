<script lang="ts">
  import type { ReviewComment, DiscussionAction, TranscriptEntry } from "../src/protocol";
  import Markdown from "./Markdown.svelte";
  import UserAvatar from "./UserAvatar.svelte";

  let { note, githubId, agentAvatar, model, submitting, save, replies = [], discuss, registerDiscussion, replyActions }: {
    note: ReviewComment;
    registerDiscussion: (key: string) => () => void;
    replyActions: import("svelte").Snippet<[Extract<TranscriptEntry, { kind: "user" | "assistant" }>]>;
    githubId?: string;
    agentAvatar: import("svelte").Snippet<[string?]>;
    model?: string;
    replies?: Extract<TranscriptEntry, { kind: "user" | "assistant" }>[];
    discuss?: (action: DiscussionAction) => void;
    submitting?: boolean;
    save: (value: string | null) => void;
  } = $props();

  let draft = $state<string>();
  let editing = $derived(!note.comment || draft !== undefined);
  let marked = $state(false);
  $effect(() => {
    if (note.discussion) return registerDiscussion(note.key);
  });
  let sending = $derived(!!note.discussion?.sending);
  let wasSending = false;
  $effect(() => {
    if (wasSending && !sending && !note.discussion?.error) draft = undefined;
    wasSending = sending;
  });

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
      let remaining = passage.length;
      for (const block of body.querySelectorAll<HTMLElement>("[data-block]")) {
        if (Number(block.dataset.block) < passage.block) continue;
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        while (remaining && walker.nextNode()) {
          const node = walker.currentNode as Text;
          if (skip >= node.length) { skip -= node.length; continue; }
          const length = Math.min(node.length - skip, remaining);
          const range = new Range();
          range.setStart(node, skip);
          range.setEnd(node, skip + length);
          ranges.push(range);
          remaining -= length;
          skip = 0;
        }
        if (!remaining) break;
      }
      const compact = (text: string) => text.replace(/\s/g, "");
      marked = !remaining && ranges.length > 0 && compact(ranges.join("")) === compact(note.source.quote);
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
    if (sending) return;
    if (note.comment) draft = undefined;
    else save(null);
  }

  function submit() {
    if (!draft?.trim() || submitting || sending) return;
    if (note.discussion) return discuss?.({ type: "replyDiscussion", key: note.key, text: draft.trim() });
    save(draft.trim());
    draft = undefined;
  }
</script>

<aside class:diff={!!note.source.diff} class:editing use:mark data-discussion={note.discussion ? note.key : undefined}
  aria-label={note.discussion ? "Discussion" : "Pending review comment"}>
  <div class="content">
    {#if !marked && !note.source.diff}
      <div class="reference">{note.source.passage ? note.source.quote : "Whole response"}</div>
    {/if}
    {#snippet history()}
      <div class="entry">
        <UserAvatar {githubId} />
        <div class="body"><span class="sr-only">You: </span>{note.comment}</div>
      </div>
      {#each replies as reply (reply.id)}
        <div class="entry reply" data-message-id={reply.id}>
          {#if reply.kind === "user"}
            <UserAvatar {githubId} />
            <div class="body"><span class="sr-only">You: </span>{reply.text}</div>
          {:else}
            {@render agentAvatar(reply.model ?? model)}
            <div><span class="sr-only">{reply.model ?? model ?? "Polytoken"}: </span><Markdown text={reply.text} /></div>
          {/if}
          {@render replyActions(reply)}
        </div>
      {/each}
    {/snippet}
    {#if note.discussion?.resolved}
      <details>
        <summary>✓ Resolved · {replies.length} {replies.length === 1 ? "reply" : "replies"}</summary>
        {@render history()}
      </details>
    {:else if !editing || note.discussion}
      {@render history()}
    {/if}
    {#if editing}
      <div class="entry">
        <UserAvatar {githubId} />
        <textarea use:focus bind:value={draft} rows="2" disabled={sending}
          aria-label={note.discussion ? "Reply" : "Review comment"} placeholder={note.discussion ? "Reply…" : "Leave a comment…"}
          onkeydown={event => {
            if (event.isComposing) return;
            if (event.key === "Escape") { event.preventDefault(); cancel(); }
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
          }}></textarea>
      </div>
      {#if note.discussion?.error}<div role="alert">{note.discussion.error}</div>{/if}
      <footer>
        <button disabled={sending} onclick={cancel}>Cancel</button>
        <button class="primary" disabled={!draft?.trim() || submitting || sending} onclick={submit}>
          {note.discussion ? sending ? "Sending…" : "Send reply" : note.comment ? "Save" : "Add to review"}
        </button>
      </footer>
    {:else if note.discussion}
      {@const resolved = note.discussion.resolved}
      <div class="thread-actions">
        {#if !resolved}<button disabled={sending} onclick={() => draft = ""}>Reply</button>{/if}
        <button disabled={sending} onclick={() => {
          discuss?.({ type: "resolveDiscussion", key: note.key, resolved: !resolved });
        }}>{resolved ? "Reopen" : "Resolve"}</button>
      </div>
    {/if}
  </div>
  {#if !editing && !note.discussion}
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
  aside.diff { grid-column: 1 / -1; position: sticky; left: 0; width: min(600px, 100cqw); }
  aside.editing { color: var(--vscode-foreground, #ddd); }
  .content { flex: 1; min-width: 0; }
  .reference { font-size: 11px; opacity: .75; max-height: 5em; overflow: auto; margin-bottom: 4px; }
  .body { white-space: pre-wrap; }
  .entry { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 8px; }
  .reply { position: relative; padding-right: 22px; }
  .reply:has(> :global(.rewind)) { padding-right: 44px; }
  .reply:has(> :global(.rewind)) > :global(.copy) { right: 22px; }
  .reply > :global(button) { top: 0; }
  .reply:hover > :global(button) { opacity: 1; }
  .entry + .entry, .thread-actions { margin-top: 6px; }
  .thread-actions, summary { color: var(--vscode-descriptionForeground, #aaa); font-size: 11px; }
  .thread-actions { display: flex; gap: 10px; padding-left: 24px; }
  summary { cursor: pointer; }
  .thread-actions button { padding: 0; }
  .thread-actions button:hover, summary:hover { color: var(--vscode-foreground, #ddd); text-decoration: underline; }
  [role="alert"] { color: var(--vscode-errorForeground, #f48771); }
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
