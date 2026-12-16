<script lang="ts">
  import { tick } from "svelte";
  import UserAvatar from "./UserAvatar.svelte";

  import type { Setting as SettingName, Settings } from "../src/commands";
  type Suggestion = { value: string; label: string; description?: string };

  let {
    draft = $bindable(""), disabled, send, commands, settings, githubId, inline
  }: {
    githubId?: string;
    inline: boolean;
    draft: string;
    disabled: boolean;
    send: () => void;
    commands: { name: string; description: string }[];
    settings: Settings;
  } = $props();

  const id = $props.id();
  let textarea: HTMLTextAreaElement;
  let caret = $state(0);
  let focused = $state(false);
  let dismissed = $state(false);
  let selected = $state(0);

  let completion = $derived.by(() => {
    if (!focused || disabled || dismissed || textarea?.selectionStart !== textarea?.selectionEnd) return null;
    const before = draft.slice(0, caret);
    const command = /^\/([^\s/]*)$/.exec(before);
    if (command) {
      const query = command[1].toLowerCase();
      return {
        start: 0,
        items: commands.filter(item => item.name.toLowerCase().includes(query))
          .map(item => ({ value: `/${item.name}`, label: `/${item.name}`, description: item.description }))
      };
    }
    const argument = /^\/(models?|facet|reasoning|permissions?|goal)[ \t]+([^\n]*)$/.exec(before);
    if (!argument) return null;
    const name = argument[1].replace(/s$/, "");
    const options = name === "goal" ? ["set", "pause", "resume", "clear"].map(value => ({ value, label: value }))
      : settings[name as SettingName]?.options ?? [];
    const query = argument[2].toLowerCase();
    return {
      start: before.length - argument[2].length,
      items: options.filter(option =>
        option.value.toLowerCase().includes(query) || option.label.toLowerCase().includes(query))
    };
  });
  let items: Suggestion[] = $derived(completion?.items ?? []);
  let open = $derived(items.length > 0);
  $effect(() => {
    if (open) document.getElementById(`${id}-suggestions`)?.scrollIntoView({ block: "nearest" });
  });
  let active = $derived(Math.min(selected, items.length - 1));
  let token = $derived(draft.slice(completion?.start ?? 0));
  let exact = $derived(items.some(item => item.value === token));

  function updateCaret() {
    caret = textarea.selectionStart;
    dismissed = false;
    selected = 0;
  }

  async function choose(item: Suggestion) {
    if (!completion) return;
    const start = completion.start;
    const remaining = draft.slice(caret);
    const suffix = start === 0
      ? remaining.replace(/^[^\s]*/, "")
      : remaining.replace(/^[^\n]*/, "");
    const insert = item.value + (start === 0 && !suffix.startsWith(" ") ? " " : "");
    draft = draft.slice(0, start) + insert + suffix;
    caret = start + insert.length;
    dismissed = start !== 0;
    await tick();
    textarea.focus();
    textarea.setSelectionRange(caret, caret);
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismissed = true;
    } else if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      selected = (active + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      void tick().then(() => document.getElementById(`${id}-option-${selected}`)?.scrollIntoView({ block: "nearest" }));
    } else if (open && (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && (!exact || selected !== 0)))) {
      event.preventDefault();
      void choose(items[active]);
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  }
</script>

<div class="composer">
  <label class:sr-only={!inline} for="{id}-prompt">
    {#if inline}<UserAvatar {githubId} />{/if}
    <span class="sr-only">Message Polytoken</span>
  </label>
  <textarea id="{id}-prompt" bind:this={textarea} bind:value={draft}
    oninput={updateCaret} onselect={updateCaret} onclick={updateCaret} onkeyup={event => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) updateCaret();
    }} onfocus={() => { focused = true; updateCaret(); }} onblur={() => { focused = false; }}
    onkeydown={onKeydown} rows="1" {disabled}
    aria-autocomplete="list" aria-controls={open ? `${id}-suggestions` : undefined}
    aria-activedescendant={open ? `${id}-option-${active}` : undefined}></textarea>
  {#if open}
    <div id="{id}-suggestions" class="suggestions" role="listbox" aria-label="Slash command suggestions">
      {#each items as item, index}
        <div id="{id}-option-{index}" role="option" tabindex="-1" aria-selected={index === active}
          class:active={index === active} onpointerdown={event => event.preventDefault()}
          onclick={() => choose(item)} onkeydown={event => {
            if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void choose(item); }
          }}>
          <span>{item.label}</span>
          {#if item.description}<span class="description">{item.description}</span>{/if}
        </div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .suggestions {
    max-height: min(240px, 40vh);
    overflow-y: auto;
    border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, #555));
    border-radius: 5px;
    background: var(--vscode-editorSuggestWidget-background, var(--vscode-editorWidget-background, #252526));
    color: var(--vscode-editorSuggestWidget-foreground, var(--vscode-foreground));
  }
  .suggestions [role="option"] { display: flex; gap: 10px; padding: 5px 8px; cursor: pointer; }
  .suggestions [role="option"].active, .suggestions [role="option"]:hover {
    background: var(--vscode-list-activeSelectionBackground, #094771);
    color: var(--vscode-list-activeSelectionForeground, white);
  }
  .description { margin-left: auto; opacity: .8; overflow-wrap: anywhere; }
</style>
