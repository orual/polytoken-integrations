<script lang="ts">
  import { tick, untrack } from "svelte";
  import { findRanges, revealMatch } from "./transcriptFind";

  let { viewport, away, pause, bottom, expandHistory, promptInHistory, visible = $bindable(false) }: {
    expandHistory: () => void;
    promptInHistory: (page: number, direction: number) => HTMLElement | undefined;
    viewport: HTMLElement;
    visible: boolean;
    away: boolean;
    pause: () => void;
    bottom: () => void;
  } = $props();

  let input = $state<HTMLInputElement>();
  let query = $state("");
  let matches = $state.raw<Range[]>([]);
  let current = $state(0);
  let previousFocus: HTMLElement | null;

  function select(index: number, scroll = true) {
    if (!matches.length) {
      CSS.highlights.delete("current-hit");
      return;
    }
    current = (index + matches.length) % matches.length;
    const range = matches[current];
    CSS.highlights.set("current-hit", new Highlight(range));
    if (scroll) {
      pause();
      revealMatch(range, viewport);
    }
  }

  $effect(() => {
    if (!visible) return;
    const text = query;
    const root = viewport.querySelector<HTMLElement>(".messages");
    if (!root) return;
    function refresh(scroll: boolean) {
      matches = findRanges(root!, text);
      const marks = new Highlight();
      for (const match of matches) marks.add(match);
      CSS.highlights.set("hits", marks);
      select(scroll ? 0 : Math.min(current, matches.length - 1), scroll);
    }
    let timer: number;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(() => refresh(false), 120);
    });
    if (text) observer.observe(root, { childList: true, characterData: true, subtree: true });
    untrack(() => refresh(true));
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      CSS.highlights.delete("hits");
      CSS.highlights.delete("current-hit");
    };
  });

  function close() {
    visible = false;
    previousFocus?.focus({ preventScroll: true });
  }

  function jump(direction: number) {
    const top = viewport.getBoundingClientRect().top;
    const prompts = [...viewport.querySelectorAll<HTMLElement>(".messages > :is(.user, [data-page])")];
    if (direction < 0) prompts.reverse();
    for (const prompt of prompts) {
      if (direction * (prompt.getBoundingClientRect().top - top) <= 6) continue;
      const target = prompt.dataset.page === undefined ? prompt : promptInHistory(Number(prompt.dataset.page), direction);
      if (!target) break;
      pause();
      target.scrollIntoView({ block: "start" });
      return;
    }
    if (direction > 0) bottom();
  }

  function keydown(event: KeyboardEvent) {
    if (viewport.closest("[inert]") || viewport.querySelector("dialog[open]") || event.isComposing || event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      expandHistory();
      if (!visible) previousFocus = document.activeElement as HTMLElement | null;
      const selection = window.getSelection();
      if (selection?.anchorNode && viewport.contains(selection.anchorNode) && !selection.isCollapsed) {
        query = selection.toString().split("\n")[0];
      }
      visible = true;
      void tick().then(() => {
        input?.focus();
        input?.select();
      });
    } else if (visible && event.key === "Escape") close();
    else if (visible && event.target === input && event.key === "Enter") select(current + (event.shiftKey ? -1 : 1));
    else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")) jump(event.key === "ArrowUp" ? -1 : 1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<svelte:window onkeydowncapture={keydown} />

{#if visible}
  <div class="find" role="search">
    <input bind:this={input} bind:value={query} aria-label="Find in conversation" placeholder="Find in conversation" />
    <span aria-live="polite">{query ? matches.length ? `${current + 1}/${matches.length}` : "No results" : ""}</span>
    <button title="Previous match (Shift+Enter)" disabled={!matches.length} onclick={() => select(current - 1)}>↑</button>
    <button title="Next match (Enter)" disabled={!matches.length} onclick={() => select(current + 1)}>↓</button>
    <button title="Close (Escape)" onclick={close}>×</button>
  </div>
{/if}
{#if away}
  <button class="bottom" title="Scroll to bottom" aria-label="Scroll to bottom" onclick={bottom}>↓</button>
{/if}

<style>
  :global(::highlight(hits)) { background-color: var(--vscode-editor-findMatchHighlightBackground, #eaad3055); }
  :global(::highlight(current-hit)) { background-color: var(--vscode-editor-findMatchBackground, #e58e27aa); }
  .find, .bottom { position: absolute; z-index: 3; background: var(--vscode-editorWidget-background, #303038); border: 1px solid var(--vscode-widget-border, #8886); box-shadow: 0 2px 8px var(--vscode-widget-shadow, #0004); }
  .find { top: 4px; right: 16px; display: flex; align-items: center; gap: 3px; padding: 4px; max-width: calc(100% - 24px); border-radius: 5px; }
  input { font: inherit; color: var(--vscode-input-foreground, inherit); background: var(--vscode-input-background, #8882); border: 0; padding: 4px; min-width: 0; outline-color: var(--vscode-focusBorder); }
  span { white-space: nowrap; font-size: 11px; }
  button { color: inherit; background: transparent; border: 0; border-radius: 4px; font-size: 16px; padding: 0; min-width: 22px; height: 22px; }
  button:hover:enabled { background: var(--vscode-toolbar-hoverBackground, #8884); }
  .bottom { bottom: 10px; left: 50%; transform: translateX(-50%); width: 28px; height: 28px; border-radius: 50%; }
</style>
